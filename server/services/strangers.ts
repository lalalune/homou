import { TZDate } from '@date-fns/tz'
import { startOfDay } from 'date-fns'
import { and, desc, eq, exists, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { ConditionGroup, Contact, ContactView } from '../../shared/types.ts'
import type { LeftOut, LeftOutView } from '../../shared/views.ts'
import { activities, companies, contacts, db, mailboxes, messages, notifications } from '../db/index.ts'
import { changed, currentActor, runAs, type CrmEvent } from '../lib/bus.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { normalizeEmail, normalizePhone } from '../lib/phone.ts'
import { getAccount, getSetting, setSetting } from '../lib/settings.ts'
import { REAL_EMAIL } from '../providers/email-compose.ts'
import { accountIds, currentAccount, MAIN } from '../providers/google-auth.ts'
import { domainOf, isFreeMail, type Codes } from '../providers/mail-kind.ts'
import { takeBack } from './activity.ts'
import { createContact, eraseContacts, findContact, updateContact, type ContactInput } from './contacts.ts'
import { acting, alone, team } from './members.ts'
import { deleteContacts } from './trash.ts'

/** People who are not in the CRM and get in touch, or whom the owner wrote to somewhere else. And the email that was left out, because no person wrote it. */

const DAY = 86_400_000
const listOf = (key: string) => getSetting<string[]>(key) ?? []

// ---- New here ----

/** The company an address belongs to, when it is in the CRM already. */
function companyFor(email: string): string | undefined {
  const domain = domainOf(email), fits = (d: string | undefined) => !!d?.includes('.') && (domain === d || domain.endsWith(`.${d}`))
  if (isFreeMail(email)) return
  const host = (url: string | null) => url?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0]
  const known = db.select({ id: companies.id, website: companies.website, email: companies.email }).from(companies).where(or(isNotNull(companies.website), isNotNull(companies.email))).all()
    .find(c => fits(host(c.website)) || (c.email && !isFreeMail(c.email) && fits(domainOf(c.email))))
  if (known) return known.id
  // Where the people with the same domain are, if they agree.
  const theirs = db.selectDistinct({ id: contacts.companyId }).from(contacts).where(and(isNotNull(contacts.companyId), sql`substr(${contacts.email}, ${-domain.length - 1}) = ${`@${domain}`}`)).limit(2).all()
  return theirs.length === 1 ? theirs[0].id! : undefined
}
/** Adds someone nobody added by hand. `byThem`: they got in touch, which is news. The type keeps what greets new leads away from them. */
export function addStranger({ direct, ...input }: Pick<ContactInput, 'name' | 'firstName' | 'email' | 'phone'> & { source: 'Email' | 'Text message' | 'Call'; /** The teammate whose own number or mailbox they used. */ direct?: string | null }, byThem: boolean): ContactView {
  return runAs({ ...currentActor(), actor: byThem ? 'contact' : 'sync' }, () => createContact({ ...input, type: 'other', companyId: input.email ? companyFor(input.email) : undefined }, direct))
}
const addedItself = exists(db.select({ one: sql`1` }).from(activities).where(and(eq(activities.contactId, contacts.id), eq(activities.type, 'contact_created'), or(inArray(activities.actor, ['contact', 'sync']), eq(contacts.source, 'Call')))))
/** Still waiting for the owner to say who this is. */
export const isStranger = ({ id, type }: Pick<Contact, 'id' | 'type'>) => type === 'other' && !listOf('known_strangers').includes(id) && !!db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.id, id), addedItself)).get()
/** An automation for new people only starts for a stranger when it asks for them, by type or by source. */
export const meantFor = (e: CrmEvent, filters?: ConditionGroup) => e.type !== 'contact.created' || e.actor !== 'contact' || findContact(e.contactId)?.type !== 'other' || !!filters?.conditions.some(c => c.field === 'contact.type' || c.field === 'contact.source')

/** The owner said who this is. As a lead, or somebody to keep the way they are. */
export function keepStranger(contactId: string, as: 'lead' | 'other') {
  if (as === 'lead') return updateContact(contactId, { type: 'lead' })
  setSetting('known_strangers', [...new Set([...listOf('known_strangers'), contactId])])
  changed('conversations')
}

// ---- Not a contact ----

/** Long enough for Undo. Until then they are only out of sight. */
const LEAVING = 'leaving', UNDO = Number(process.env.CRM_UNDO_MS ?? 10_000)
const leaving = () => getSetting<Record<string, number>>(LEAVING) ?? {}
export const leavingIds = () => Object.keys(leaving())
/** Somebody who works here is no stranger, whatever address or phone they write from. */
const isTeammate = (address: string) => !alone() && team().some(p => normalizeEmail(p.email) === address || normalizePhone(p.phone) === address)
/** Addresses and numbers of people the owner does not want here, and of teammates. They stay out, unless somebody adds them by hand. */
export const staysOut = (address: string | null | undefined) => !!address && (listOf('stays_out').includes(address) || isTeammate(address))
export function notAContact(contactId: string) {
  const contact = findContact(contactId)
  if (!contact) throw notFound('Contact')
  if (!isStranger(contact)) throw new AppError(`${contact.name} is one of your contacts. Delete the contact instead.`, { status: 409 })
  setSetting(LEAVING, { ...leaving(), [contactId]: Date.now() + UNDO })
  changed('conversations')
}
export function keepAfterAll(contactId: string) {
  const { [contactId]: was, ...others } = leaving()
  if (!was || !findContact(contactId)) throw new AppError('Too late, they are gone')
  setSetting(LEAVING, others)
  changed('conversations')
}
/** Removes those nobody took back. Their email stays in Gmail, and the last one can still be brought in again from the list of what was left out. */
export async function letStrangersGo(now = Date.now()) {
  const due = Object.entries(leaving()).filter(([, at]) => at <= now).map(([id]) => id)
  if (!due.length) return
  // Someone who became a lead in the meantime stays.
  const gone = due.map(findContact).filter(c => c != null).filter(isStranger)
  setSetting('stays_out', [...new Set([...listOf('stays_out'), ...gone.flatMap(c => [c.email, c.phone, ...c.additionalEmails, ...c.additionalPhones]).filter(a => a != null)])])
  for (const c of gone) remove(c.id, 'not_contact')
  setSetting(LEAVING, Object.fromEntries(Object.entries(leaving()).filter(([id]) => !due.includes(id))))
  changed('conversations')
}
/** Takes someone out who should never have come in, and puts what they wrote on the list. */
function remove(contactId: string, why: LeftOut['why']) {
  const contact = findContact(contactId)
  if (!contact) return
  const mail = db.select().from(messages).where(and(eq(messages.contactId, contactId), eq(messages.provider, 'gmail'))).orderBy(desc(messages.createdAt)).all()
  for (const m of why === 'not_contact' ? mail.filter(m => m.direction === 'in').slice(0, 1) : mail) {
    const mailbox = m.mailboxId ?? MAIN, sent = m.direction === 'out'
    leaveOut({ mailbox, gmailId: m.providerId!.split('/').at(-1)!, threadId: m.threadId ?? '', rfcId: m.rfcMessageId ?? undefined, from: (sent ? m.toAddress : m.fromAddress) ?? '', name: contact.name.includes('@') ? '' : contact.name, subject: m.subject ?? '', at: m.createdAt, why, sent })
  }
  const link = `/conversations/${db.get<{ id: string }>(sql`select id from conversations where contact_id = ${contactId}`)?.id}`
  takeBack('messages', link)
  db.delete(notifications).where(eq(notifications.link, link)).run()
  // The owner may have been wrong about somebody. What a warm-up tool wrote was never a person.
  if (why === 'not_contact') deleteContacts([contactId]); else eraseContacts([contactId])
  changed('notifications')
}

// ---- What was left out ----

/** `sent`: it went out from a mailbox, so it is not on the list the owner sees. `held`: it only looks like warm-up mail so far. */
type Entry = Omit<LeftOut, 'id'> & { gmailId: string; threadId: string; rfcId?: string; codes?: string[]; sent?: boolean; held?: boolean }
const WEEK = 7 * DAY, MOST = 400
const keyOf = (mailbox: string) => `google_left:${mailbox}`
const entriesOf = (mailbox: string) => (getSetting<Entry[]>(keyOf(mailbox)) ?? []).filter(e => e.at > Date.now() - WEEK)
const allEntries = () => accountIds().flatMap(entriesOf)
/** The mailboxes somebody may send from. What a colleague gets in their own is nobody else's business, and an admin's neither. */
const mine = () => { const me = acting(); if (!me) return allEntries(); const ours = new Set(db.select({ id: mailboxes.id }).from(mailboxes).where(or(isNull(mailboxes.memberId), eq(mailboxes.memberId, me.id), mailboxes.othersSend)).all().map(m => m.id)); return allEntries().filter(e => ours.has(e.mailbox)) }
export function leaveOut(e: Entry) {
  if (e.at < Date.now() - WEEK) return
  setSetting(keyOf(e.mailbox), [...entriesOf(e.mailbox).filter(x => x.gmailId !== e.gmailId), e].slice(-MOST))
  changed('left-out')
}
export function forgetLeftOut(mailbox: string, gmailId: string) {
  const all = getSetting<Entry[]>(keyOf(mailbox)) ?? [], left = all.filter(e => e.gmailId !== gmailId)
  if (left.length < all.length) { setSetting(keyOf(mailbox), left); changed('left-out') }
}
/** Everything that was left out in the last week, newest first. The same email in two mailboxes is one. */
export function leftOut(): LeftOutView {
  const seen = new Set<string>(), today = startOfDay(new TZDate(Date.now(), getAccount().timezone)).getTime()
  const list = mine().filter(e => !e.sent).sort((a, b) => b.at - a.at).filter(e => !e.rfcId || (!seen.has(e.rfcId) && seen.add(e.rfcId)))
  return { today: list.filter(e => e.at >= today).length, list: list.map(({ mailbox, gmailId, from, name, subject, at, why, detail }) => ({ id: `${mailbox}/${gmailId}`, mailbox, from, name, subject, at, why, detail })) }
}
/** The owner says that a person wrote this one. Everything from that address comes in from now on, whatever it looks like. Returns the emails that were left out, and the name on the one that was picked. */
export function isAPerson(id: string): { name: string; mails: { mailbox: string; gmailId: string }[] } {
  const one = mine().find(e => `${e.mailbox}/${e.gmailId}` === id)
  if (!one) throw new AppError('That email is not on the list any more')
  setSetting('stays_out', listOf('stays_out').filter(a => a !== one.from))
  setSetting('is_person', [...new Set([...listOf('is_person'), one.from])])
  return { name: one.name, mails: mine().filter(e => e.from === one.from).sort((a, b) => a.at - b.at) }
}
export const saidPerson = (address: string) => listOf('is_person').includes(address)

// ---- Warm-up mail ----

/** Codes the CRM found by itself, with the mailboxes it told to skip them. One that the owner takes out of a mailbox is not put back. */
const FOUND = 'google_warmup_codes'
const found = () => getSetting<Record<string, string[]>>(FOUND) ?? {}
const skips = (mailbox: string) => db.select({ words: mailboxes.skipWords }).from(mailboxes).where(eq(mailboxes.id, mailbox)).get()?.words ?? []
const same = (code: string) => (word: string) => word.toLowerCase() === code.toLowerCase()
export const isWarmupCode = (word: string) => !!found()[word.toLowerCase()]
/** The owner took it out of the current mailbox, so emails with it are welcome there. */
export const isWelcome = (code: string) => !!found()[code.toLowerCase()]?.includes(currentAccount()) && !skips(currentAccount()).some(same(code))
/** Colleagues share a domain and may share an order number too, so they count as one. */
const whoIs = (address: string) => (isFreeMail(address) ? address : domainOf(address))
const has = (code: string) => sql`(instr(lower(coalesce(${messages.subject}, '')), ${code.toLowerCase()}) > 0 or instr(lower(${messages.body}), ${code.toLowerCase()}) > 0)`
/** What came in from strangers with this code in it. */
const letIn = (code: string) => db.select({ contactId: messages.contactId, address: sql<string | null>`iif(${messages.direction} = 'in', ${messages.fromAddress}, ${messages.toAddress})` }).from(messages).innerJoin(contacts, eq(contacts.id, messages.contactId))
  .where(and(REAL_EMAIL, eq(contacts.type, 'other'), addedItself, has(code))).all()
const strangersWith = (code: string) => new Set([...allEntries().filter(e => e.codes?.some(same(code))).map(e => e.from), ...letIn(code).map(m => m.address ?? '')].map(whoIs)).size
const BY_US = and(eq(messages.direction, 'out'), inArray(messages.source, ['me', 'campaign', 'workflow', 'agent']))
/** The business wrote it itself, so it is a product or an order and no code of a tool. */
const isOurs = (code: string) => !!db.select({ id: messages.id }).from(messages).where(and(BY_US, has(code))).limit(1).get()
/**
 * The same code from several strangers is how a warm-up tool marks its mail. The current mailbox skips it from then on, and the people
 * it brought in go again. A code that could be an order number needs more of them.
 */
export async function learnCodes({ sure, maybe }: Codes) {
  const id = currentAccount()
  for (const code of [...sure, ...maybe]) {
    const known = found()[code.toLowerCase()], words = skips(id)
    if (words.some(same(code)) || known?.includes(id)) continue
    if (!known && (strangersWith(code) < (sure.includes(code) ? 2 : 3) || isOurs(code))) continue
    setSetting(FOUND, { ...found(), [code.toLowerCase()]: [...known ?? [], id] })
    db.update(mailboxes).set({ skipWords: [...words, code] }).where(eq(mailboxes.id, id)).run()
    for (const mailbox of accountIds()) {
      const all = entriesOf(mailbox)
      if (all.some(e => e.held && e.codes?.some(same(code)))) setSetting(keyOf(mailbox), all.map(e => (e.codes?.some(same(code)) ? { ...e, held: undefined } : e)))
    }
    for (const contactId of new Set(letIn(code).map(m => m.contactId))) if (!db.select({ id: messages.id }).from(messages).where(and(eq(messages.contactId, contactId), BY_US)).limit(1).get()) remove(contactId, 'warmup')
    changed('mailboxes', 'left-out')
  }
}
/** The email before this one, when it is part of a conversation a warm-up tool has with itself, or from someone it wrote as before. */
export const warmupTalk = (threadId: string, address: string) => entriesOf(currentAccount()).findLast(e => e.why === 'warmup' && (e.threadId === threadId || e.from === address))
/** Looked like warm-up mail, but in a whole day nobody else used its code. Then a person wrote it after all, and so is the rest from there. */
export function wronglyHeld(): string[] {
  const held = entriesOf(currentAccount()).filter(e => e.held && !e.sent), late = held.filter(e => e.at < Date.now() - DAY && (e.codes ?? []).every(code => strangersWith(code) < 2)).map(e => e.from)
  return held.filter(e => late.includes(e.from)).map(e => e.gmailId)
}
