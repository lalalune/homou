import { format, formatDistanceToNowStrict, isThisYear, isToday, isTomorrow, isYesterday } from 'date-fns'
import { phoneText } from '@shared/phone'
import { readNumber } from '@shared/words'

/** What amounts are in unless said otherwise. Comes with the account. */
export const own = { currency: 'USD' }
export const money = (cents: number, currency = own.currency) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency, maximumFractionDigits: cents % 100 ? 2 : 0 })
export const moneyShort = (cents: number, currency = own.currency) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1 })
/** "$1,200.50", "1.200,50 €" and "2.5k". Null when it is not one number, like "N/A" or "3 to 5". */
export { readNumber }
/** The same for an amount. Nobody writes three decimals there, so "1.200" is twelve hundred. */
export const readMoney = (v: string) => readNumber(/^\D*\d{1,3}(\.\d{3})+\D*$/.test(v) ? v.replaceAll('.', '') : v)
/** "(415) 555-0123". A number from elsewhere keeps its country code, or it would be read back as an American one. */
export { phoneText }
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`
export const usesText = ({ workflowCount, listCount }: { workflowCount?: number; listCount?: number }) => [workflowCount && `${plural(workflowCount, 'automation uses', 'automations use')} it and will stop matching.`, listCount && `${plural(listCount, 'smart list uses', 'smart lists use')} it and will show the wrong people.`].filter(Boolean).join(' ')
export const initials = (name: string) => name.split(/\s+/).filter(w => /\p{L}|\d/u.test(w)).slice(0, 2).map(w => w.match(/\p{L}|\d/u)![0]).join('').toUpperCase() || '?'
export const fileSize = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`)
export const duration = (sec: number) => (sec >= 3600 ? `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}` : String(Math.floor(sec / 60))) + `:${String(Math.floor(sec % 60)).padStart(2, '0')}`

/** "Today", "Yesterday", "Tomorrow", "Mar 4", "Mar 4, 2024" */
export function dayLabel(ms: number) {
  if (isToday(ms)) return 'Today'
  if (isYesterday(ms)) return 'Yesterday'
  if (isTomorrow(ms)) return 'Tomorrow'
  return format(ms, isThisYear(ms) ? 'MMM d' : 'MMM d, yyyy')
}
export const timeLabel = (ms: number) => format(ms, 'h:mm a')
export const dateTime = (ms: number) => `${dayLabel(ms)}, ${timeLabel(ms)}`
/** For lists: a time today, a day this year. */
export const shortWhen = (ms: number) => (isToday(ms) ? timeLabel(ms) : dayLabel(ms))
/** How long somebody has waited: "3 hours", "2 days". */
export function waited(since: number) {
  const min = Math.max(1, Math.round((Date.now() - since) / 60_000))
  return min < 60 ? `${min} min` : min < 36 * 60 ? plural(Math.round(min / 60), 'hour') : plural(Math.round(min / 1440), 'day')
}
export const ago = (ms: number) => (Math.abs(Date.now() - ms) < 60_000 ? 'just now' : formatDistanceToNowStrict(ms, { addSuffix: true }))
