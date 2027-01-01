import { and, desc, eq, sql } from 'drizzle-orm'
import { needText } from '../../shared/needs.ts'
import type { SendAs, Speaker, SpeakerAnswer } from '../../shared/team.ts'
import { aiRuns, contacts, db, mailboxes, messages, numbers } from '../db/index.ts'
import { currentActor } from '../lib/bus.ts'
import { AppError } from '../lib/errors.ts'
import { formatPhone } from '../lib/phone.ts'
import { REAL_EMAIL } from '../providers/email-compose.ts'
import { MAIN } from '../providers/google-auth.ts'
import { senderOf } from '../providers/google.ts'
import { everyday, mailSender, myNumbers } from '../providers/index.ts'
import { testProvider } from '../providers/test.ts'
import { knownBox, mailboxOf } from './mailboxes.ts'
import { alone, isAdmin, isHere, memberOf, type Person } from './members.ts'
import { numberFor, numberOf, textsPass, usualNumber } from './phone-numbers.ts'

export type SpeakerQuestion = {
  contactId: string | null
  channel: 'sms' | 'email' | 'voice'
  /** What an automation or an agent was told. With it, also with `usual`, it is never whoever clicked or said yes. */
  as?: SendAs
  /** A mailbox or a number that was chosen. Several numbers take turns. */
  picked?: string | string[]
  threadId?: string
}

/** Whoever writes this themselves: by hand, or by asking AI for it. Null: an automation or an agent, and everybody while you work alone. */
export function writing(): Person | null {
  const { actor, by, runId } = currentActor()
  if (alone() || (actor !== 'me' && actor !== 'agent')) return null
  if (actor === 'me') return memberOf(by)
  const run = runId ? db.select({ agentId: aiRuns.agentId, memberId: aiRuns.memberId }).from(aiRuns).where(eq(aiRuns.id, runId)).get() : undefined
  return run?.agentId ? null : memberOf(run?.memberId ?? by)
}

// ---- Email ----

type Box = { id: string; memberId: string | null; othersSend: boolean }
const boxes = (): Box[] => db.select({ id: mailboxes.id, memberId: mailboxes.memberId, othersSend: mailboxes.othersSend }).from(mailboxes).orderBy(mailboxes.createdAt, mailboxes.email).all()
/** The team's is for all of them. Somebody's own only for the others when it says so, and for admins. */
const mayUse = (p: Person, box: Box) => !box.memberId || box.memberId === p.id || box.othersSend || isAdmin(p)
const connected = (id: string) => mailSender(id).connected()
/** The mailbox their last email came in to, in this thread or at all. */
const wroteTo = (contactId: string, threadId?: string) => db.select({ id: sql<string>`coalesce(${messages.mailboxId}, ${MAIN})` }).from(messages)
  .where(and(eq(messages.contactId, contactId), REAL_EMAIL, eq(messages.direction, 'in'), threadId ? eq(messages.threadId, threadId) : undefined)).orderBy(desc(messages.createdAt)).limit(1).get()?.id
/** An automation writes from many mailboxes. Whoever answers one of them must not hear back from another. Someone new gets it from the one for everyday email. */
function usualBox(contactId: string, threadId?: string) {
  const last = (inThread?: string) => db.select({ id: sql<string>`coalesce(${messages.mailboxId}, ${MAIN})` }).from(messages).where(and(eq(messages.contactId, contactId), REAL_EMAIL, inThread ? eq(messages.threadId, inThread) : undefined))
    .orderBy(sql`${messages.direction} = 'in' desc`, desc(messages.createdAt)).limit(1).get()?.id
  const id = (threadId && last(threadId)) || last()
  return id && connected(id) ? id : everyday()
}
function boxOf(p: Person, all: Box[]) {
  const main = mailboxOf(p.id)?.id
  return main && connected(main) ? main : all.find(b => b.memberId === p.id && connected(b.id))?.id
}
function mailboxOfWriter(p: Person, { contactId, picked, threadId }: SpeakerQuestion): { id: string; theirs?: string } | null {
  const all = boxes(), at = (id: string | undefined) => all.find(b => b.id === id)
  if (picked) {
    const box = at([picked].flat()[0])
    if (box && !mayUse(p, box)) throw new AppError(`Only ${memberOf(box.memberId)?.name || 'somebody else'} sends from that mailbox. Choose another one.`, { status: 403, code: 'no_right' })
    return { id: [picked].flat()[0] }
  }
  const fits = (id: string | undefined, may: (b: Box) => boolean) => { const box = at(id); return box && may(box) && connected(box.id) ? box.id : undefined }
  const id = (contactId && threadId && fits(knownBox(contactId, threadId), b => mayUse(p, b))) || (contactId && fits(knownBox(contactId), b => !b.memberId || b.memberId === p.id)) || boxOf(p, all) || fits(everyday(), b => mayUse(p, b))
  const theirs = contactId ? wroteTo(contactId, threadId) ?? wroteTo(contactId) : undefined
  return id ? { id, ...(theirs && theirs !== id && at(theirs) && { theirs }) } : null
}

// ---- Texts and calls ----

type By = 'sms' | 'voice'
const whose = (number: string) => db.select({ id: numbers.memberId }).from(numbers).where(eq(numbers.number, number)).get()?.id ?? null
/** Whether something can go out from it. */
function works(number: string, by: By): boolean { try { numberFor(null, by, [number]); return by === 'voice' || textsPass(number) } catch (err) { if (err instanceof AppError) return false; throw err } }
const numbersOf = (p: Person) => { const main = numberOf(p.id); return db.select({ n: numbers.number }).from(numbers).where(eq(numbers.memberId, p.id)).orderBy(numbers.number).all().map(r => r.n).sort((a, b) => Number(b === main) - Number(a === main)) }
/** Your number they last texted or called, or else the one they last got a text or a call from. */
const reached = (contactId: string) => db.get<{ n: string } | undefined>(sql`select n from (
  select iif(direction = 'in', to_address, from_address) n, direction, created_at at from messages where contact_id = ${contactId} and channel = 'sms' and provider = 'twilio' and status not in ('failed', 'scheduled')
  union all select iif(direction = 'in', to_number, from_number), direction, started_at from calls where contact_id = ${contactId}) where n is not null order by direction = 'in' desc, at desc limit 1`)?.n
function numberOfWriter(p: Person, { contactId, picked }: SpeakerQuestion, by: By): { number: string; note: string | null; theirs?: string } | null {
  if (picked) {
    for (const n of [picked].flat()) { const owner = whose(n); if (owner && owner !== p.id && !isAdmin(p)) throw new AppError(`${formatPhone(n)} is ${memberOf(owner)?.name || 'somebody else'}'s number. Choose another one.`, { status: 403, code: 'no_right' }) }
    return { number: numberFor(contactId, by, [picked].flat()), note: null }
  }
  const { number, problem, note } = usualNumber(contactId, by, p)
  if (!number) return null
  const theirs = contactId ? reached(contactId) : undefined
  return { number, note: note ?? problem, ...(theirs && theirs !== number && myNumbers().some(n => n.number === theirs) && { theirs }) }
}

// ---- Who speaks ----

const voice = (memberId: string | null, box: string | null = null) => { const { name, signature } = senderOf(box, memberId); return { memberId, name, signature } }
/** Nothing of this kind is connected at all. Then it is practice, or nobody can write. */
const nothingThere = (channel: SpeakerQuestion['channel']) => (channel === 'email' ? !connected(everyday()) && !boxes().some(b => connected(b.id)) : !myNumbers().length)

/** The way it went before there was a team. Somebody's own mailbox or number still speaks for them. */
function usual({ contactId, channel, picked, threadId }: SpeakerQuestion): SpeakerAnswer {
  if (channel === 'email') {
    // One that was picked is never swapped for another, also when it is not connected any more.
    const id = picked ? [picked].flat()[0] : usualBox(contactId ?? '', threadId)
    return picked || connected(id) ? { ...voice(boxes().find(b => b.id === id)?.memberId ?? null, id), mailboxId: id, note: null } : { nothing: needText('email') }
  }
  if (nothingThere(channel)) return { nothing: needText(channel === 'sms' ? 'texts' : 'calls') }
  const { number, problem } = picked ? { number: numberFor(contactId, channel, [picked].flat()), problem: null } : usualNumber(contactId, channel)
  return number ? { ...voice(whose(number)), number, note: problem } : { nothing: needText(channel === 'sms' ? 'texts' : 'calls') }
}
/**
 * That teammate, with what is theirs, or with what was chosen for them before, such as when a question waited for its yes. Null: nothing of theirs to send from, or they are paused
 * and could not read the answer. The same as for the emails of an automation (workflows/boxes.ts), or one customer would hear from two people. Trouble with a
 * mailbox is no reason to take another one, it waits.
 */
function asPerson(p: Person | null, { contactId, channel, picked }: SpeakerQuestion): Speaker | null {
  if (!p || !isHere(p)) return null
  if (picked?.length) return channel === 'email' ? { ...voice(p.id, [picked].flat()[0]), mailboxId: [picked].flat()[0], note: null } : nothingThere(channel) ? { ...voice(p.id), note: null } : { ...voice(p.id), number: numberFor(contactId, channel, [picked].flat()), note: null }
  if (nothingThere(channel)) return { ...voice(p.id), note: null }
  if (channel === 'email') { const id = boxOf(p, boxes()); return id ? { ...voice(p.id, id), mailboxId: id, note: null } : null }
  const number = numbersOf(p).find(n => works(n, channel))
  return number ? { ...voice(p.id), number, note: null } : null
}
/**
 * Who a message goes out from: the person, their mailbox or number, the name and the signature. The one place that decides it, so that all of them always belong
 * together. The order is in docs/api.md, "Who a message goes out from". While you work alone nobody owns anything, and it is the way it always was.
 */
export function speakerFor(q: SpeakerQuestion): SpeakerAnswer {
  const me = q.as ? null : writing(), what = q.channel === 'email' ? 'mailbox' : 'number'
  if (me) {
    if (nothingThere(q.channel)) return testProvider.connected() ? { ...voice(me.id), note: null } : { nothing: needText(q.channel === 'email' ? 'email' : q.channel === 'sms' ? 'texts' : 'calls') }
    if (q.channel === 'email') { const box = mailboxOfWriter(me, q); return box ? { ...voice(me.id, box.id), mailboxId: box.id, note: null, theirs: box.theirs } : { nothing: 'You have no mailbox yet.' } }
    const found = numberOfWriter(me, q, q.channel)
    return found ? { ...voice(me.id), ...found } : { nothing: 'You have no number yet.' }
  }
  if (!q.as || q.as.kind === 'usual' || alone()) return usual(q)
  const { as } = q, person = memberOf(as.kind === 'member' ? as.id : q.contactId && db.select({ id: contacts.assignedId }).from(contacts).where(eq(contacts.id, q.contactId)).get()?.id), said = asPerson(person, q)
  if (said) return said
  const why = !person ? 'Nobody is assigned' : !isHere(person) ? `${person.name} is not here right now` : q.channel !== 'email' && numbersOf(person).length ? `${person.name}'s number cannot ${q.channel === 'sms' ? 'text' : 'call'} right now` : `${person.name} has no ${what}`
  if (as.otherwise === 'skip') return { skip: `${why}, so this was skipped` }
  const other = typeof as.otherwise === 'object' ? asPerson(memberOf(as.otherwise.id), { ...q, picked: undefined }) : null
  if (other) return { ...other, note: `${why}, so this goes out as ${memberOf(other.memberId)?.name}` }
  const rest = usual({ ...q, picked: undefined })
  return 'note' in rest ? { ...rest, note: rest.note ?? `${why}, so this goes out the usual way` } : rest
}
