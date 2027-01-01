/** Lower case without accents, so "jose" finds José. Plain letters skip the slow part: lists fold every row while you type. */
export const fold = (text: string) => (/[^\0-\x7f]/.test(text) ? text.normalize('NFD').replace(/\p{M}/gu, '') : text).toLowerCase()
/** Whether every typed word is in there, in any order. */
export const hasWords = (text: string, typed: string) => { const known = fold(text); return fold(typed).trim().split(/\s+/).every(w => known.includes(w)) }
/** The order people put names in: 2 before 10, and capitals and accents make no difference. */
export const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true }).compare
export function readNumber(v: string) {
  const n = v.replace(/[^\d.,-]/g, '')
  if (!/\d/.test(n) || /\d\D*\p{L}\D*\d/u.test(v)) return null
  const value = Number(/^[^,]*,\d{1,2}$/.test(n) ? n.replaceAll('.', '').replace(',', '.') : n.replaceAll(',', '')) * (/\d\s?k\b/i.test(v) ? 1000 : 1)
  return Number.isFinite(value) ? value : null
}
