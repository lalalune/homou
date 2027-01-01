import { TZDate } from '@date-fns/tz'
import { format } from 'date-fns'
import { sql } from 'drizzle-orm'
import { SENT_BY, type MailboxView } from '../../shared/campaigns.ts'
import { db } from '../db/index.ts'
import { getAccount } from '../lib/settings.ts'
import { listSenders } from '../workflows/boxes.ts'
import { aheadOf, roomNext } from '../workflows/outlook.ts'
import { dayOf, opening, startOfDay } from '../workflows/plan.ts'
import { getWorkflow } from '../workflows/runs.ts'
import { sentToday } from '../workflows/sender.ts'
import { listMailboxes } from './mailboxes.ts'
import { stopped } from './protection.ts'

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`, sum = (list: number[]) => list.reduce((a, b) => a + b, 0)
/** The most that still goes out today, and on the next day anything does, over all lists. */
function ahead(all: MailboxView[], able: MailboxView[], now: number) {
  const { timezone } = getAccount()
  const plans = db.all<{ id: string }>(sql`select id from workflows where status = 'published' and not practice and json_type(settings, '$.sending') = 'object'`).map(({ id }) => {
    const w = getWorkflow(id), s = w.settings.sending!, mine = [...listSenders(w, all).values()].filter(m => m.chosen && !m.why), boxes = mine.flatMap(m => able.find(x => x.id === m.id) ?? [])
    const due = (end: number) => aheadOf(id, end - 1).get(id) ?? { fresh: 0, next: 0 }
    const tomorrow = startOfDay(now, s.timezone, 1), had = sentToday(w, now), open = opening(s, now), first = due(tomorrow)
    const today = open == null || open >= tomorrow ? 0 : Math.max(0, Math.min(s.dailyLimit - had.all, sum(mine.map(m => m.left)), Math.min(first.fresh, Math.max(0, (s.newPerDay ?? Infinity) - had.first)) + first.next))
    const from = opening(s, tomorrow), then = from == null ? null : due(startOfDay(from, s.timezone, 1))
    // Whoever gets theirs today is not there tomorrow. With so many new people a day there are always more.
    const next = then ? Math.max(0, roomNext(w, mine, { fresh: then.fresh, next: then.next - (s.newPerDay == null ? today : 0) })) : 0
    return { boxes, today, next, from: from ?? 0 }
  })
  // Lists that share a mailbox share what it may send.
  const most = (which: typeof plans, room: (m: MailboxView) => number) => sum([...new Set(which.flatMap(p => p.boxes))].map(room))
  const later = plans.filter(p => p.next), from = Math.min(...later.map(p => p.from)), then = later.filter(p => dayOf(p.from, timezone) === dayOf(from, timezone))
  return {
    today: Math.min(sum(plans.map(p => p.today)), most(plans.filter(p => p.today), m => Math.max(0, m.limitToday - m.sentToday))), from,
    next: then.length ? Math.min(sum(then.map(p => p.next)), most(then, m => (m.rampUp ? Math.min(m.dailyLimit, m.limitToday + (m.sentToday ? m.rampStep : 0)) : m.dailyLimit))) : 0,
  }
}
/** What holds emails to lists back today, in a sentence or two for the top of the mailbox list. */
export function sendingToday(now = Date.now()): string {
  const all = listMailboxes(), able = all.filter(m => !stopped(m)), { timezone } = getAccount()
  if (!able.length) return all.length ? 'No mailbox can send to a list right now.' : ''
  const time = (ms: number) => format(new TZDate(ms, timezone), 'h:mm a'), dayName = (ms: number) => (dayOf(ms, timezone) === dayOf(now, timezone) ? 'today' : dayOf(ms, timezone) === dayOf(startOfDay(now, timezone, 1), timezone) ? 'tomorrow' : `on ${format(new TZDate(ms, timezone), 'EEEE')}`)
  const full = able.filter(m => m.sentToday >= m.limitToday), rests = able.filter(m => !full.includes(m) && (m.restUntil ?? 0) > now)
  if (!full.length && !rests.length) return `Up to ${plural(sum(able.map(m => m.limitToday)), 'email')} today from ${plural(able.length, 'mailbox', 'mailboxes')}, one at a time and minutes apart.`
  const { today, next, from } = ahead(all, able, now), go = (n: number) => `Up to ${n.toLocaleString('en-US')} more ${n === 1 ? 'goes' : 'go'} out`, later = next ? `${dayName(from)} from ${time(from)}` : ''
  return [
    full.length === 1 && able.length === 1 ? `${full[0].email} is full for today.` : full.length === able.length ? `All ${full.length} mailboxes are full for today.` : full.length ? `${full.length} of ${able.length} mailboxes ${full.length === 1 ? 'is' : 'are'} full for today.` : '',
    ...rests.map(m => `${m.email} rests until ${time(m.restUntil!)}${dayName(m.restUntil!) === 'today' ? '' : ` ${dayName(m.restUntil!)}`}, because ${SENT_BY[m.provider]} says it sent too much.`).slice(0, 2),
    !full.length ? '' : today && next ? `${go(today)} today, and up to ${next.toLocaleString('en-US')} ${later}.` : today ? `${go(today)} today.` : next ? `${go(next)} ${later}.` : '',
  ].filter(Boolean).join(' ')
}
