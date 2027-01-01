import { TZDate } from '@date-fns/tz'
import { and, asc, eq, inArray, lte, ne, not, notInArray, sql } from 'drizzle-orm'
import type { ManyView } from '../../shared/views.ts'
import type { Message } from '../../shared/types.ts'
import { contacts, db, forgotten, messages, withDeleted } from '../db/index.ts'
import { asCrm, changed, currentActor, runAs } from '../lib/bus.ts'
import { onDuty } from '../lib/duty.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { heldMessages } from '../lib/hold.ts'
import { inParts } from '../lib/parts.ts'
import { getSetting, setSetting } from '../lib/settings.ts'
import { opensAt, zonesOf } from '../lib/their-time.ts'
import { every } from '../lib/ticker.ts'
import { goesLater } from '../providers/google.ts'
import { checkFirst, sending, triedAt } from '../providers/twilio.ts'
import { forgetActivity, notify } from './activity.ts'
import { acting, isAdmin, nameOf } from './members.ts'
import { FIRST_ID } from '../../shared/team.ts'
import { cancelScheduled, deliver, goneWith, isMany, MANY, notReached, ON_ITS_WAY, tokenOf } from './messages.ts'

/**
 * Texts and emails to many people at once. All of them are written down first and then let out one a second, so closing the CRM in
 * the middle neither loses nor repeats any. What cannot go out right now waits: at night where they are, without internet, over the day's limit.
 */

const KEY = 'to_many', SECOND = 1_000, MINUTE = 60_000, DAY = 86_400_000
/** `filling`: not all of them are written down yet, so none may go out. */
type Batch = { at: number; /** The teammate who sends it. Null: the first person. */ by?: string | null; state?: 'filling' | 'paused'; why?: string; /** From then on that is over. */ until?: number; /** Why nothing got through at the last try. */ stuck?: string; /** Tried without an answer, and when. Twilio is asked about those before they go out again. */ tried?: Record<string, number> }
const batches = () => getSetting<Record<string, Batch>>(KEY) ?? {}
function setBatch(id: string, batch: Batch | null) { const { [id]: _, ...rest } = batches(); setSetting(KEY, batch ? { ...rest, [id]: batch } : rest); changed('messages') }

/** With `by` only once there is a team. */
const from = (by: string | null | undefined) => (by ? { by } : {})
export const beginMany = (id: string) => setBatch(id, { at: Date.now(), ...from(currentActor().by), state: 'filling' })
export const endMany = (id: string, any: boolean) => setBatch(id, any ? { at: Date.now(), ...from(batches()[id]?.by) } : null)
/** Whoever sends it hears how it goes. Alone, or when they left, whoever looks after the team. */
const sender = (id: string) => { const by = batches()[id]?.by; return { to: by ? [by] : undefined } }
/** Whether such a list is not through yet, so that whoever is on it still gets theirs in turn. */
export const isGoingOut = (id: string | null) => !!id && id in batches()
/** Also those of somebody who was deleted since. Theirs is written down just the same, and goes when all of them do. */
export const writtenMany = (id: string) => withDeleted(() => db.select({ id: messages.id }).from(messages).where(and(eq(messages.runId, id), MANY)).all()).map(m => m.id)
const waiting = (id: string) => db.select({ id: messages.id }).from(messages).where(and(eq(messages.runId, id), MANY, eq(messages.status, 'scheduled'))).all().map(m => m.id)

/** Every tick is 5 seconds. */
const A_TICK = 5
/** Texts and emails each rest by themselves: without a phone the emails still go out. */
const restUntil = { sms: 0, email: 0 }
/** Lets the next ones out. */
export async function deliverMany(now = Date.now()) {
  // Unless the clock was changed meanwhile.
  const rests = (c: string) => { const until = restUntil[c as 'sms']; return now < until && until - now <= MINUTE }, resting = Object.keys(restUntil).filter(rests) as ('sms' | 'email')[]
  const stopped = Object.entries(batches()).filter(([, b]) => b.state).map(([id]) => id)
  const due = db.select({ id: messages.id, runId: messages.runId, tokenId: messages.tokenId, source: messages.source, channel: messages.channel, scheduledAt: messages.scheduledAt, to: messages.toAddress, timezone: contacts.timezone }).from(messages).innerJoin(contacts, eq(contacts.id, messages.contactId))
    .where(and(eq(messages.status, 'scheduled'), MANY, lte(messages.scheduledAt, now), stopped.length ? notInArray(messages.runId, stopped) : undefined, resting.length ? notInArray(messages.channel, resting) : undefined, not(heldMessages() ?? sql`0`))).orderBy(asc(messages.scheduledAt), sql`${messages}.rowid`).limit(500).all()
  const old = new Set(due.filter(m => now - m.scheduledAt! > 3 * DAY).map(m => m.runId!)), touched = new Set<string>()
  for (const id of old) {
    const left = waiting(id).length
    setBatch(id, { ...batches()[id] ?? { at: now }, state: 'paused', why: 'The CRM was closed for days' })
    notify(`${left.toLocaleString('en-US')} messages to many people are waiting for you`, { body: 'The CRM was closed for days while they were going out. Look at them under Contacts, then go on or stop them.', link: '/contacts', ...sender(id) })
  }
  let out = 0
  for (const m of due) {
    // Somebody can be deleted while the ones before them go out.
    if (old.has(m.runId!) || rests(m.channel) || goneWith(m.id)) continue
    const at = m.channel === 'sms' ? opensAt(zonesOf(m.timezone, m.to), now) : now
    if (at > now) { db.update(messages).set({ scheduledAt: at }).where(and(eq(messages.id, m.id), eq(messages.status, 'scheduled'))).run(); changed('messages'); continue }
    if (out++ >= A_TICK) break
    const { [m.id]: before, ...tried } = batches()[m.runId!]?.tried ?? {}
    if (before) { checkFirst(m.id, before); setBatch(m.runId!, { ...batches()[m.runId!], tried }) }
    const sent = await runAs({ actor: m.source, by: batches()[m.runId!]?.by ?? null, runId: m.runId!, token: tokenOf(m), depth: 0 }, () => deliver(m.id))
    // No internet, or no way through at all: the next one would end the same.
    const batch = batches()[m.runId!] ?? { at: now }
    if (sent.status === 'scheduled') { const at = triedAt(m.id); setBatch(m.runId!, { ...batch, stuck: sent.error ?? undefined, ...(at && { tried: { ...batch.tried, [m.id]: at } }) }); restUntil[m.channel as 'sms'] = now + MINUTE; continue }
    if (batch.stuck) setBatch(m.runId!, { ...batch, stuck: undefined })
    touched.add(m.runId!)
  }
  // The last ones may have been deleted before it was their turn. Then it is over for the others.
  for (const [id, b] of Object.entries(batches())) if (!b.state && !waiting(id).length && withDeleted(() => waiting(id)).length) touched.add(id)
  for (const id of touched) if (!waiting(id).length) finished(id)
}
function finished(id: string) {
  // Whoever was deleted before it was their turn did not get it. Whoever was deleted after that did.
  const all = withDeleted(() => db.select({ status: messages.status, channel: messages.channel, simulated: messages.simulated, n: sql<number>`count(*)` }).from(messages).where(and(eq(messages.runId, id), MANY, ne(messages.status, 'scheduled'))).groupBy(messages.status, messages.channel, messages.simulated).all())
  const whose = sender(id)
  if (!all.length) return setBatch(id, null)
  const failed = all.filter(r => r.status === 'failed').reduce((n, r) => n + r.n, 0), good = all.reduce((n, r) => n + r.n, 0) - failed, what = all[0].channel === 'sms' ? 'text' : 'email', people = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'person' : 'people'}`
  const later = failed ? db.select({ error: messages.error }).from(messages).where(and(eq(messages.runId, id), MANY, eq(messages.status, 'failed'))).all().filter(m => goesLater(m.error)).length : 0
  setBatch(id, null)
  notify(all[0].simulated ? `Practice: your ${what} would have gone to ${people(good)}` : `Your ${what} went out to ${people(good)}`, { body: [failed > later && `${people(failed - later)} did not get it. Their conversation says why.`, later > 0 && `${people(later)} will still get it by itself once the mailbox works again, so do not send it again.`].filter(Boolean).join(' ') || undefined, link: '/conversations', ...whose })
}

const sentBy = (id: string) => batches()[id]?.by ?? FIRST_ID
/** Everybody has their own ones, and admins all of them. With thousands of texts on the way nobody else may end them by mistake. */
const mayTouch = (id: string) => { const me = acting(); return !me || isAdmin(me) || sentBy(id) === me.id }
/** The ones that are still going out, newest first. */
export function listMany(): ManyView[] {
  const known = batches()
  // Their own ones are counted whole, also when somebody on it is a colleague's by now.
  return asCrm(() => db.all<{ id: string; channel: 'sms' | 'email'; total: number; left: number; failed: number; next: number; last: number; practice: number; text: string }>(sql`select run_id id, max(channel) channel, count(*) total, count(*) filter (where status = 'scheduled') "left", count(*) filter (where status = 'failed') failed, min(case when status = 'scheduled' then scheduled_at end) next, max(case when status = 'scheduled' then scheduled_at end) last,
    max(provider = 'practice') practice, max(coalesce(subject, body)) text from messages where run_id in (select run_id from messages where status = 'scheduled' and run_id like 'many:%') group by run_id order by max(rowid) desc`))
    .filter(b => known[b.id]?.state !== 'filling' && mayTouch(b.id)).map(({ practice, ...b }) => {
      const { state, why, until = Infinity, stuck } = known[b.id] ?? {}, paused = state === 'paused'
      return { ...b, memberId: sentBy(b.id), practice: !!practice, paused, stuck: !paused && !!stuck, why: (!paused && stuck) || (until > Date.now() && why) || null, doneAt: Math.max(b.last, Date.now() + b.left * SECOND) }
    })
}
export async function changeMany(id: string, what: 'pause' | 'go' | 'stop'): Promise<{ stopped: number }> {
  const left = waiting(id)
  if (!left.length) throw notFound('This send')
  if (!mayTouch(id)) throw new AppError(`${nameOf(sentBy(id))} is sending this. Ask them or an admin.`, { status: 403, code: 'no_right' })
  if (what === 'pause') setBatch(id, { ...batches()[id] ?? { at: Date.now() }, state: 'paused', why: undefined })
  if (what === 'go') { restUntil.sms = restUntil.email = 0; db.update(messages).set({ scheduledAt: sql`max(${messages.scheduledAt}, ${Date.now()})` }).where(and(eq(messages.runId, id), MANY, eq(messages.status, 'scheduled'))).run(); setBatch(id, { at: batches()[id]?.at ?? Date.now(), ...from(batches()[id]?.by) }) }
  if (what !== 'stop') return { stopped: 0 }
  // Paused first, so none slips out while the others are taken back.
  setBatch(id, { ...batches()[id] ?? { at: Date.now() }, state: 'paused' })
  // Also for whoever was deleted, or they would get it after all once they are back.
  const seen = new Set(left), stopped = (await inParts(withDeleted(() => waiting(id)), 200, part => withDeleted(() => part.filter(one => { try { cancelScheduled(one); return seen.has(one) } catch { return false } }).length))).reduce((n, x) => n + x, 0)
  setBatch(id, null)
  return { stopped }
}

/** Phone companies turned it away because of how many there were, and not because of this one. When to try again. */
const LATER: Record<number, () => number> = {
  30001: () => Date.now() + 10 * MINUTE, 30022: () => Date.now() + 10 * MINUTE,
  // T-Mobile counts by the day, and the day begins at midnight Pacific time.
  30023: () => { const d = new TZDate(Date.now(), 'America/Los_Angeles'); return new TZDate(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 5, 'America/Los_Angeles').getTime() },
}
/** Puts such a text back in line. It was never delivered, so this is no second one. Says whether it did. */
export function tryLater(m: Message, sid: string, code: number): boolean {
  const at = LATER[code]?.()
  if (!at || !isMany(m)) return false
  const { timezone } = db.select({ timezone: contacts.timezone }).from(contacts).where(eq(contacts.id, m.contactId)).get()!
  db.transaction(tx => {
    tx.insert(forgotten).values({ sid }).onConflictDoNothing().run()
    tx.update(messages).set({ status: 'scheduled', providerId: null, error: null, scheduledAt: opensAt(zonesOf(timezone, m.toAddress), at) }).where(eq(messages.id, m.id)).run()
    notReached(m.conversationId)
  })
  forgetActivity(['sms_sent'], 'messageId', m.id)
  const known = batches()[m.runId!]
  if (code === 30023 && (known?.until ?? 0) < Date.now()) { setBatch(m.runId!, { ...known ?? { at: Date.now() }, why: 'T-Mobile takes no more texts from you today. Those it turned away go out tomorrow', until: at }); notify('T-Mobile takes no more texts from you today', { body: 'It only takes so many a day from one business. Those it turned away go out tomorrow by themselves.', link: '/contacts', ...sender(m.runId!) }) }
  changed('messages', 'conversations')
  return true
}

export function startMany() {
  // Closed while they were still being written down: none has gone out, and half a list is no list.
  onDuty(() => {
    // Handed to Twilio when the CRM closed. Whether it took them is looked up before they go out again.
    for (const m of db.select({ id: messages.id, runId: messages.runId, at: messages.createdAt }).from(messages).where(ON_ITS_WAY).all()) if (!sending.has(m.id)) {
      const batch = batches()[m.runId!] ?? { at: Date.now() }
      setBatch(m.runId!, { ...batch, tried: { ...batch.tried, [m.id]: m.at } })
      db.update(messages).set({ status: 'scheduled', error: null }).where(eq(messages.id, m.id)).run()
    }
    for (const [id, b] of Object.entries(batches())) if (b.state === 'filling') {
      const half = withDeleted(() => waiting(id)), whose = sender(id)
      for (let at = 0; at < half.length; at += 500) db.delete(messages).where(inArray(messages.id, half.slice(at, at + 500))).run()
      setBatch(id, null)
      notify('Your message to many people was not sent', { body: 'The CRM closed before all of them were ready, so nobody got it. Send it again.', link: '/contacts', ...whose })
    }
  })
  every(5_000, 'messages to many', () => deliverMany(), { quiet: true })
}
