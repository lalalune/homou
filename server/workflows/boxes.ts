import { and, asc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm'
import { boxesOf, sendsAs, type MailboxView, type WorkflowPerson } from '../../shared/campaigns.ts'
import type { Workflow } from '../../shared/types.ts'
import { db, workflowPeople, workflowRuns } from '../db/index.ts'
import { changed } from '../lib/bus.ts'
import { AppError } from '../lib/errors.ts'
import { getAccount } from '../lib/settings.ts'
import { REAL_EMAIL } from '../providers/email-compose.ts'
import { findContact } from '../services/contacts.ts'
import { listMailboxes, mailboxOf } from '../services/mailboxes.ts'
import { isHere, memberOf } from '../services/members.ts'
import { freeAt, stopped } from '../services/protection.ts'
import { minutesADay } from './plan.ts'
import { findPerson, getWorkflow, GOING, setPerson } from './runs.ts'

/** From which mailbox a person gets the emails of an automation. It is decided here and nowhere else. */

/** A mailbox as one automation sees it. */
export type Sender = {
  id: string; email: string
  /** It was picked, or has one of the tags. With none of either that is the main one. One that was taken out finishes the people it wrote to and gets nobody new. */
  chosen: boolean
  /** Why it cannot send, to follow after "which". Null when it can. */
  why: string | null
  /** Automation emails it may still send today. */
  left: number
  /** Part of today's emails that are out. */
  used: number
  freeAt: number
  /** Emails a day, `day` days from now. */
  room: (day: number) => number
}
/** Mailboxes were picked for it, one by one or by tag. A tag that no mailbox has any more is still a pick: then nothing goes out, and not from the main one either. */
export const picksBoxes = ({ settings: { email } }: Pick<Workflow, 'settings'>) => !!(email?.mailboxes?.length || email?.mailboxTags?.length || sendsAs(email))
/** Whose mailbox somebody gets when it sends as a person of the team. `why`: that person has none, or there is nobody, so it is the usual one. */
export type TheirBox = { id: string | undefined; memberId: string | null; why?: string } | { skip: string }
/** Null: it does not send as a person. Whoever is paused or left counts as nobody, whoever is away still sends. */
export function theirBox(w: Pick<Workflow, 'settings'>, contactId: string, all: MailboxView[] = listMailboxes()): TheirBox | null {
  const as = sendsAs(w.settings.email)
  if (!as) return null
  const of = (id: string | null | undefined): { id: string; memberId: string } | { why: string } => { const p = memberOf(id); if (!p || !isHere(p)) return { why: p ? `${p.name} is not here right now` : 'nobody has them' }; const box = mailboxOf(p.id); return box ? { id: box.id, memberId: p.id } : { why: `${p.name} has no mailbox` } }
  const first = of(as.kind === 'member' ? as.id : findContact(contactId)?.assignedId)
  if ('id' in first) return first
  if (as.otherwise === 'skip') return { skip: first.why }
  const other = typeof as.otherwise === 'object' ? of(as.otherwise.id) : null
  return other && 'id' in other ? { ...other, why: first.why } : { id: knownTo(contactId, all), memberId: null, why: first.why }
}
/** Every mailbox, and what this automation may do with it. In practice there is always one. */
export function listSenders(w: Pick<Workflow, 'settings' | 'practice'>, all: MailboxView[] = listMailboxes()): Map<string, Sender> {
  const { sending, email } = w.settings, picked = boxesOf(email, all), day = sending ? minutesADay(sending) : 24 * 60
  if (w.practice) {
    const chosen = all.filter(m => picked.includes(m.id))
    return new Map((chosen.length ? chosen : [{ id: 'main', email: getAccount().ownerEmail || 'practice' }]).map(m => [m.id, { id: m.id, email: m.email, chosen: true, why: null, left: Infinity, used: 0, freeAt: 0, room: () => 1000 }]))
  }
  return new Map(all.map((m): [string, Sender] => {
    const gap = Math.max(m.gapMin + m.gapExtra / 2, sending ? (sending.gapMin ?? m.gapMin) + (sending.gapRandom ?? m.gapExtra) / 2 : 0), fits = day > 0 ? Math.floor(day / gap) + 1 : 0
    return [m.id, {
      id: m.id, email: m.email, chosen: picksBoxes(w) ? picked.includes(m.id) : m.main, why: stopped(m), left: Math.max(0, m.limitToday - m.sentToday), used: m.limitToday ? m.sentToday / m.limitToday : 1, freeAt: freeAt(m, sending),
      room: day => Math.min(fits, m.rampUp ? Math.min(m.dailyLimit, m.limitToday + m.rampStep * (day - 1)) : m.dailyLimit),
    }]
  }))
}

// ---- Who takes the next person ----

/**
 * Hands out mailboxes one person after another. With shares the next one goes to whoever is furthest behind, so 50/30/20 is 5, 3 and 2 in every
 * ten, and exact at every hundred. Only people who got an email or are still on their way count, so whoever drops out before leaves no hole.
 * Without shares everybody gets the same.
 */
export function dealer(w: Workflow, among: string[]) {
  const { shares, sharesSince = 0 } = w.settings.email ?? {}, share = (id: string) => (shares ? shares[id] ?? 0 : 1), all = among.filter(id => share(id) > 0), whole = all.reduce((n, id) => n + share(id), 0)
  const have = new Map(db.all<{ id: string; n: number }>(sql`select p.mailbox_id id, count(*) n from workflow_people p left join workflow_runs r on r.id = p.run_id
    where p.workflow_id = ${w.id} and p.mailbox_at >= ${sharesSince} and (p.first_email_at is not null or r.status in ('active', 'waiting')) group by 1`).map(r => [r.id, r.n]))
  const has = (id: string) => have.get(id) ?? 0
  return (): string | undefined => {
    const next = all.reduce((n, id) => n + has(id), 0) + 1, behind = (id: string) => share(id) * next - whole * has(id)
    const [to] = all.toSorted((a, b) => behind(b) - behind(a) || share(b) - share(a))
    if (to) have.set(to, has(to) + 1)
    return to
  }
}
const give = (personId: string, mailboxId: string) => setPerson(personId, { mailboxId, mailboxAt: Date.now() })
/**
 * When someone gets in line for their first email. With set shares it is decided then, whether that mailbox is full or not. With no mailbox picked they
 * hear from the one they know, or else from the main one. Otherwise whoever is free takes them.
 */
export function dealTo(w: Workflow, person: WorkflowPerson) {
  // In practice any mailbox will do, unless it is about whose it is.
  if (person.mailboxId || (w.practice && !sendsAs(w.settings.email))) return
  const all = listMailboxes(), picked = boxesOf(w.settings.email, all), theirs = theirBox(w, person.contactId, all)
  const to = theirs ? ('id' in theirs ? theirs.id : undefined) : !picksBoxes(w) ? knownTo(person.contactId, all) : w.settings.email?.shares ? dealer(w, picked)() : undefined
  if (to && (!w.practice || listSenders(w, all).has(to))) give(person.id, to)
}
/** The mailbox someone last wrote to, or else last heard from. Whoever is new hears from the main one. */
function knownTo(contactId: string, all: MailboxView[]) {
  const known = db.all<{ id: string }>(sql`select coalesce(mailbox_id, 'main') id from messages where contact_id = ${contactId} and ${REAL_EMAIL} and status <> 'failed' order by direction = 'in' desc, created_at desc limit 50`).find(m => all.some(x => x.id === m.id))
  return known?.id ?? all.find(m => m.main)?.id
}
/** With none picked an email goes out from the one they know or the main one, but not while the owner has that one switched off for automations. */
export function switchedOff(contactId: string, picked?: string): string | null {
  const all = listMailboxes(), id = picked ?? knownTo(contactId, all), m = all.find(x => x.id === id)
  return m?.paused ? `${m.email}, which ${stopped(m)}` : null
}
/** Mailboxes or shares changed: whoever has not heard from theirs yet gets one anew, counted from now. Everyone else keeps theirs. */
export function dealAgain(w: Workflow) {
  const mine = and(eq(workflowPeople.workflowId, w.id), isNull(workflowPeople.firstEmailAt))
  db.update(workflowPeople).set({ mailboxId: null, mailboxAt: null }).where(mine).run()
  if (sendsAs(w.settings.email)) return askAnew(mine)
  if (!w.settings.email?.shares) return
  const next = dealer(w, boxesOf(w.settings.email, listMailboxes()))
  for (const { id } of db.select({ id: workflowPeople.id }).from(workflowPeople).innerJoin(workflowRuns, eq(workflowRuns.id, workflowPeople.runId)).where(and(mine, eq(workflowRuns.status, 'waiting'), sql`${workflowRuns.turnAt} is not null`)).orderBy(asc(workflowRuns.turnAt), asc(workflowRuns.createdAt), sql`${workflowRuns}.rowid`).all()) { const to = next(); if (to) give(id, to) }
}
/** Whoever stands in line gets there once more, and the step says whose mailbox it is now, or that there is nobody it could come from. */
function askAnew(which: SQL | undefined) {
  db.update(workflowRuns).set({ turnAt: null, resumeAt: Date.now(), waitFor: { type: 'time' } }).where(and(eq(workflowRuns.status, 'waiting'), sql`${workflowRuns.turnAt} is not null`, inArray(workflowRuns.id, db.select({ id: workflowPeople.runId }).from(workflowPeople).where(which)))).run()
}
/** Somebody else has them now. Whoever got an email already keeps hearing from the same mailbox, everybody else hears from the new person. */
export function newPerson(contactId: string) {
  const all = db.select({ id: workflowPeople.id, workflowId: workflowPeople.workflowId }).from(workflowPeople).where(and(eq(workflowPeople.contactId, contactId), isNull(workflowPeople.firstEmailAt), isNotNull(workflowPeople.mailboxId))).all()
  for (const p of all) if (sendsAs(getWorkflow(p.workflowId).settings.email)?.kind === 'assigned') { setPerson(p.id, { mailboxId: null, mailboxAt: null }); askAnew(eq(workflowPeople.id, p.id)) }
}

/**
 * For an email that goes out right away. `id` is left out when any mailbox will do, and sendMessage picks the one they know. `wait`: theirs cannot
 * send, or none of them can. `skip`: there is nobody it could come from.
 */
export function boxFor(w: Workflow, contactId: string, sample: boolean): { id?: string } | { wait: string } | { skip: string } {
  const person = findPerson(w.id, contactId), all = listMailboxes()
  // Nothing of theirs ever leaves, or nothing is connected and it is practice anyway.
  if (sample || w.practice || !all.length) return {}
  const senders = listSenders(w, all), chosen = [...boxesOf(w.settings.email, all)], theirs = person?.mailboxId ? senders.get(person.mailboxId) : undefined
  const blocked = (s: Sender | undefined) => `${s ? `${s.email}, which ${s.why}` : 'a mailbox that was removed'}`
  if (person?.mailboxId && (person.firstEmailAt || (!sendsAs(w.settings.email) && theirs?.chosen && !theirs.why))) return !theirs || theirs.why ? { wait: blocked(theirs) } : { id: theirs.id }
  const as = theirBox(w, contactId, all)
  if (as) {
    if ('skip' in as) return as
    // Never quietly from somebody else: when theirs is signed out it waits for that one.
    const s = as.id ? senders.get(as.id) : undefined
    if (!s || s.why) return { wait: blocked(s) }
    if (person) give(person.id, s.id)
    return { id: s.id }
  }
  if (!picksBoxes(w)) { const off = switchedOff(contactId); return off ? { wait: off } : {} }
  if (!chosen.length) return { wait: 'a mailbox with one of its tags' }
  if (chosen.length === 1) { const only = senders.get(chosen[0]); return !only || only.why ? { wait: blocked(only) } : { id: only.id } }
  // A mailbox with a share keeps its people, also while it cannot send.
  const able = chosen.filter(id => !senders.get(id)?.why && senders.has(id)), to = dealer(w, w.settings.email?.shares ? chosen : able)()
  if (!to) return { wait: 'a mailbox that can send' }
  if (person) give(person.id, to)
  const s = senders.get(to)
  return !s || s.why ? { wait: blocked(s) } : { id: to }
}

/** Everyone who still gets something and has this mailbox goes on from another one, also those it already wrote to. Says how many that were. */
export function letGo(workflowId: string, mailboxId: string): number {
  const w = getWorkflow(workflowId), all = listMailboxes(), senders = listSenders(w, all), as = sendsAs(w.settings.email), can = (id: string | undefined) => !!id && id !== mailboxId && senders.has(id) && !senders.get(id)!.why
  // As a person nobody hears from a colleague they never heard of: from whoever has them now, or else from the main one.
  const main = all.find(m => m.main)?.id, able = as ? [main].filter(can) as string[] : [...senders.values()].filter(s => s.chosen && can(s.id)).map(s => s.id), now = (contactId: string) => { const box = as && theirBox(w, contactId, all); return box && 'id' in box && can(box.id) ? box.id : undefined }
  if (!able.length) throw new AppError('None of its other mailboxes can send right now. Pick or connect another one first.')
  const people = db.select({ id: workflowPeople.id, contactId: workflowPeople.contactId }).from(workflowPeople).leftJoin(workflowRuns, eq(workflowRuns.id, workflowPeople.runId))
    .where(and(eq(workflowPeople.workflowId, workflowId), eq(workflowPeople.mailboxId, mailboxId), isNull(workflowPeople.leftOut), or(isNull(workflowPeople.runId), inArray(workflowRuns.status, [...GOING])))).orderBy(asc(workflowPeople.createdAt), sql`${workflowPeople}.rowid`).all()
  const next = dealer(w, able)
  // Every mailbox that is left may have no share at all. Then they take turns.
  db.transaction(() => people.forEach(({ id, contactId }, i) => give(id, now(contactId) ?? next() ?? able[i % able.length])))
  // Whoever gets everything right away was only held up by that mailbox.
  db.update(workflowRuns).set({ resumeAt: Date.now() }).where(and(eq(workflowRuns.workflowId, workflowId), eq(workflowRuns.status, 'waiting'), sql`json_extract(${workflowRuns.vars}, '$.state.box') is not null`)).run()
  changed('workflows', 'workflow-runs')
  return people.length
}
