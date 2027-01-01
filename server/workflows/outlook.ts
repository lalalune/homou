import { sql } from 'drizzle-orm'
import { boxesOf, sendsAs, SENT_BY, type MailboxView } from '../../shared/campaigns.ts'
import type { Workflow, WorkflowGraph } from '../../shared/types.ts'
import type { HoldUp } from '../../shared/views.ts'
import { emailsAList } from '../../shared/workflows.ts'
import { db } from '../db/index.ts'
import { getAccount } from '../lib/settings.ts'
import { listMailboxes } from '../services/mailboxes.ts'
import { listSenders, type Sender } from './boxes.ts'
import { after, locate } from './graph.ts'
import { dayOf, minutesADay, opening, sendingDays, startOfDay } from './plan.ts'
import { getVersion } from './runs.ts'
import { sentToday } from './sender.ts'
import { sayWhen } from './time.ts'

/** When the next email of a list goes out, and what is in the way when that is not soon. */

export const people = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'person' : 'people'}`
/** Who still gets an email: people nobody wrote to yet, and those whose next one is coming. `at`: the first of them. `boxes`: how many have which mailbox, and how many of those could go right now. */
export type Ahead = { fresh: number; freshAt: number; next: number; nextAt: number; boxes: Map<string, { n: number; ready: number }> }
/** The email comes right after this step. */
const beforeEmail = (graph: WorkflowGraph, stepId: string) => { const step = locate(graph, stepId)?.step, next = after(graph, stepId); return !!step && !step.branches?.length && !!next && locate(graph, next)?.step.type === 'send_email' }
/** For every list, or for one, by automation. `until`: only what is due by then. */
export function aheadOf(one?: string, until = Number.MAX_SAFE_INTEGER): Map<string, Ahead> {
  const out = new Map<string, Ahead>(), at = (id: string) => out.get(id) ?? out.set(id, { fresh: 0, freshAt: Infinity, next: 0, nextAt: Infinity, boxes: new Map() }).get(id)!, mine = one ? sql`and p.workflow_id = ${one}` : sql``
  for (const g of db.all<{ id: string; n: number; at: number }>(sql`select p.workflow_id id, count(*) n, min(coalesce(p.start_at, 0)) at from workflow_people p where p.run_id is null and p.left_out is null and p.paused_at is null and coalesce(p.start_at, 0) <= ${until} ${mine} group by 1`)) Object.assign(at(g.id), { fresh: g.n, freshAt: g.at })
  const due = sql`max(coalesce(r.turn_at, r.resume_at, 0), coalesce(p.away_until, 0))`
  for (const g of db.all<{ id: string; versionId: string; stepId: string; inLine: number; fresh: number; box: string | null; n: number; ready: number; at: number }>(sql`select p.workflow_id id, r.version_id versionId, r.step_id stepId, r.turn_at is not null inLine, (p.last_email_at is null or p.last_email_at < r.created_at) fresh, p.mailbox_id box, count(*) n, sum(${due} <= ${Date.now()}) ready, min(${due}) at
    from workflow_people p join workflow_runs r on r.id = p.run_id join workflows w on w.id = p.workflow_id where r.status in ('active', 'waiting') and p.paused_at is null and json_type(w.settings, '$.sending') = 'object' and ${due} <= ${until} ${mine} group by 1, 2, 3, 4, 5, 6`)) {
    if (!g.inLine && !beforeEmail(getVersion(g.versionId)!.graph, g.stepId)) continue
    const a = at(g.id)
    if (g.fresh) { a.fresh += g.n; a.freshAt = Math.min(a.freshAt, g.at) } else { a.next += g.n; a.nextAt = Math.min(a.nextAt, g.at) }
    if (g.box) { const b = a.boxes.get(g.box); a.boxes.set(g.box, { n: (b?.n ?? 0) + g.n, ready: (b?.ready ?? 0) + g.ready }) }
  }
  return out
}
/** What may go out on the day after today, when so many are ready for it. */
export const roomNext = (w: Workflow, able: Sender[], a: Pick<Ahead, 'fresh' | 'next'>) => { const s = w.settings.sending!; return Math.min(s.dailyLimit, able.reduce((n, m) => n + m.room(2), 0), Math.min(a.fresh, s.newPerDay ?? Infinity) + a.next) }

type Outlook = { nextSendAt: number | null; holdUp: HoldUp | null }
/** `paused` and `total`: how many are held, and how many there are at all. */
export function outlook(w: Workflow, a: Ahead | undefined, { paused, total }: { paused: number; total: number }, boxes: () => MailboxView[] = listMailboxes, now = Date.now()): Outlook {
  const s = w.settings.sending
  if (w.status !== 'published' || !s || !emailsAList(w)) return { nextSendAt: null, holdUp: null }
  const say = (text: string | null, nextSendAt: number | null = null, more: Omit<HoldUp, 'text'> = {}): Outlook => ({ nextSendAt, holdUp: text ? { text, ...more } : null })
  if (!a || !(a.fresh || a.next)) return paused ? say(`Everyone who is left is paused, ${people(paused)}`) : total ? say(null) : say('Nobody is in it yet', null, { action: 'add_people' })
  const soonest = Math.max(now, Math.min(a.freshAt, a.nextAt))
  if (w.practice) return say(null, soonest)
  const all = boxes(), senders = listSenders(w, all), picked = [...senders.values()].filter(m => m.chosen), able = picked.filter(m => !m.why)
  // Whoever has a mailbox waits for that one, even when others could send.
  const waits = [...a.boxes].flatMap(([id, { n }]) => { const box = senders.get(id); return box && !box.why ? [] : [{ n, id, box }] }), shares = !!w.settings.email?.shares
  if (!able.length && !waits.length) {
    const [box] = picked
    return !box ? say(!all.length ? 'No mailbox is connected' : boxesOf(w.settings.email, all).length ? 'Its mailboxes were removed' : sendsAs(w.settings.email) ? 'Nobody it sends as has a mailbox' : 'No mailbox is picked', null, { action: 'settings' }) : picked.length === 1 ? say(`${box.email} ${box.why}`, null, { mailboxId: box.id, ...(all.find(m => m.id === box.id)?.fix === 'sign_in' && { action: 'sign_in' }) }) : say('None of its mailboxes can send right now', null, { action: 'settings' })
  }
  const tomorrow = startOfDay(now, s.timezone, 1), mailTomorrow = startOfDay(now, getAccount().timezone, 1), today = sentToday(w, now), full = able.filter(m => !m.left), allFull = able.length > 0 && full.length === able.length
  const over = today.all >= s.dailyLimit, enough = !over && a.fresh > 0 && s.newPerDay != null && today.first >= s.newPerDay
  const at = Math.max(soonest, over || allFull ? Math.max(over ? tomorrow : 0, allFull ? mailTomorrow : 0) : Math.max(enough ? Math.min(Math.max(tomorrow, a.freshAt), a.nextAt) : 0, Math.min(...able.filter(m => m.left).map(m => m.freeAt), Number.MAX_SAFE_INTEGER / 2)))
  const open = opening(s, able.length ? at : soonest)
  if (open == null) return say(s.endDate ? `Its last day was ${new Date(`${s.endDate}T12:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}` : minutesADay(s) <= 0 && s.windows.some(x => x.days.length) ? 'Its sending hours end before they begin' : 'No sending days are picked', null, { action: 'settings' })
  if (waits.length) {
    const n = waits.reduce((n, x) => n + x.n, 0), [{ id, box }] = waits, one = waits.length === 1, signIn = one && all.find(m => m.id === id)?.fix === 'sign_in'
    return say(`${people(n)} ${n === 1 ? 'waits' : 'wait'} for ${!one ? 'mailboxes that cannot send' : box ? `${box.email}, which ${box.why}` : 'a mailbox that was removed'}`, able.length ? open : null, { ...(one && { mailboxId: id }), action: signIn ? 'sign_in' : able.some(m => m.id !== id) ? 'share_out' : 'settings' })
  }
  if (s.startDate && s.startDate > dayOf(now, s.timezone)) return say(`Starts ${sayWhen(open)}`, open, { calm: true })
  if (over) return say(`Today's ${s.dailyLimit === 1 ? 'email is' : `${s.dailyLimit.toLocaleString('en-US')} emails are`} out. Carries on ${sayWhen(open)}`, open, { calm: true })
  const more = () => { const n = roomNext(w, able, aheadOf(w.id, startOfDay(open, s.timezone, 1)).get(w.id) ?? a); return n ? `${n.toLocaleString('en-US')} more ${n === 1 ? 'goes' : 'go'} out ${sayWhen(open)}` : `Carries on ${sayWhen(open)}` }
  if (allFull) return say(`${able.length === 1 ? `${able[0].email} has sent all it may today` : `All ${able.length} mailboxes are full for today`}. ${more()}`, open, { calm: true, ...(able.length === 1 && { mailboxId: able[0].id }) })
  // With set shares the people of a full mailbox wait for it, while the others go on.
  const held = shares ? full.map(m => ({ m, n: a.boxes.get(m.id)?.ready ?? 0 })).filter(x => x.n) : []
  if (held.length) { const n = held.reduce((n, x) => n + x.n, 0), [{ m }] = held; return say(`${people(n)} ${n === 1 ? 'waits' : 'wait'} for ${held.length > 1 ? `${held.length} of ${able.length} mailboxes, which are full for today` : `${m.email}, which has sent all it may today`}`, open, { ...(held.length === 1 && { mailboxId: m.id }), action: 'share_out' }) }
  if (enough && at >= tomorrow) return say(`Today's ${people(s.newPerDay!)} got their first email. Carries on ${sayWhen(open)}`, open, { calm: true })
  const rests = all.filter(m => able.some(x => x.id === m.id && x.left) && (m.restUntil ?? 0) > now), [by, other] = new Set(rests.map(m => SENT_BY[m.provider]))
  if (rests.length && rests.length === able.filter(m => m.left).length) return say(`${other ? 'Its mailboxes sent' : `${by[0].toUpperCase()}${by.slice(1)} says ${rests.length === 1 ? `${rests[0].email} sent` : 'its mailboxes sent'}`} too much. Tries again ${sayWhen(open)}`, open)
  // Only when something is ready to go. Waiting for the days between two emails is not a hold-up.
  if (opening(s, now) !== now && soonest <= now && sendingDays(s).length) return say(`Outside its sending hours. Carries on ${sayWhen(open)}`, open, { calm: true })
  return say(null, open)
}
