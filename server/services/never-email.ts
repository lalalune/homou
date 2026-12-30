import { createHash } from 'node:crypto'
import { asc, desc, eq, sql } from 'drizzle-orm'
import type { Blocked } from '../../shared/campaigns.ts'
import { activities, blocklist, db, messages, sqlite } from '../db/index.ts'
import { changed } from '../lib/bus.ts'
import { AppError } from '../lib/errors.ts'

/** Addresses and whole domains that nothing automatic writes to, neither an automation nor an agent. Whoever is in the middle of one is passed over at their next email. */
export const domainOf = (email: string | null | undefined) => email?.split('@')[1]?.toLowerCase() ?? ''
export const BLOCKED: Record<Blocked['reason'], string> = {
  manual: 'On your never-email list',
  unsubscribed: 'Unsubscribed before',
  bounced: 'An email to them bounced before',
  competitor_conflict: 'Blocked due to a competitor conflict',
}
export const digestOf = (value: string) => createHash('sha256').update(value.trim().toLowerCase(), 'utf8').digest('hex')
/** What the list may call this address: itself, its domain, or the domain above that. */
export const namesFor = (email: string) => {
  const clean = email.trim().toLowerCase()
  const parts = domainOf(clean).split('.')
  return [clean, ...parts.map((_, i) => parts.slice(i).join('.')).filter(d => d.includes('.'))]
}
const askEntry = () => db.select({ reason: blocklist.reason, sticky: blocklist.sticky })
  .from(blocklist)
  .where(sql`${blocklist.value} in (select value from json_each(${sql.placeholder('names')})) or (${blocklist.digest} is not null and ${blocklist.digest} in (select value from json_each(${sql.placeholder('digests')})))`)
  .orderBy(sql`${blocklist.sticky} desc, ${blocklist.reason} = 'unsubscribed' desc`)
  .limit(1)
  .prepare()
/** Asked for everyone in a file, so it is only put together once. Not before it is needed: nearly everything loads this file, also right after an update. */
let entryFor: ReturnType<typeof askEntry> | undefined
export function blockedEntry(address: string): { reason: Blocked['reason']; sticky: boolean } | null {
  const names = namesFor(address)
  const digests = [...new Set(names.map(digestOf))]
  const row = (entryFor ??= askEntry()).get({ names: JSON.stringify(names), digests: JSON.stringify(digests) })
  return row ? { reason: row.reason, sticky: !!row.sticky } : null
}
export const blockedAs = (email: string): Blocked['reason'] | null => blockedEntry(email)?.reason ?? null
export const isStickyBlocked = (address: string): Blocked['reason'] | null => {
  if (!sqlite.prepare('select 1 from blocklist where sticky = 1 limit 1').get()) return null
  const hit = blockedEntry(address)
  return hit?.sticky ? hit.reason : null
}
const JUST = 86_400_000
export function neverEmail(contactId: string, address: string): Blocked['reason'] | null {
  const hit = blockedEntry(address), since = Date.now() - JUST
  if (!hit) return null
  if (hit.sticky || hit.reason === 'unsubscribed' || hit.reason === 'competitor_conflict') return hit.reason
  return db.get(sql`select 1 from ${messages} where ${messages.contactId} = ${contactId} and ${messages.channel} = 'email' and ${messages.direction} = 'in' and lower(${messages.fromAddress}) = ${address.toLowerCase()} and ${messages.createdAt} > ${since}
    union all select 1 from ${activities} where ${activities.contactId} = ${contactId} and ${activities.actor} = 'contact' and ${activities.type} in ('appointment_booked', 'appointment_moved') and ${activities.createdAt} > ${since} limit 1`) ? null : hit.reason
}

export const listBlocked = (): Blocked[] => db.select().from(blocklist).orderBy(desc(blocklist.createdAt), asc(blocklist.value)).all()
const blockable = (value: string) => value.trim().toLowerCase().replace(/^(https?:\/\/(www\.)?|www\.|@)|\/.*$/g, '')
const SHA256_HEX = /^[a-f0-9]{64}$/i
export function block(values: string[], reason: Blocked['reason'] = 'manual', opts: { sticky?: boolean; digests?: string[] } = {}) {
  const good = [...new Set(values.map(blockable))].filter(v => /^([^\s@]+@)?[\p{L}\d-]+(\.[\p{L}\d-]+)+$/u.test(v))
  const hashes = [...new Set((opts.digests ?? []).map(d => d.trim().toLowerCase()))].filter(d => SHA256_HEX.test(d))
  if (!good.length && !hashes.length) throw new AppError('Give an email address, a domain such as example.com, or a SHA-256 digest')
  const sticky = opts.sticky ? 1 : 0
  db.transaction(() => {
    for (const value of good) {
      const digest = digestOf(value)
      db.insert(blocklist).values({ value, reason, digest, sticky }).onConflictDoUpdate({
        target: blocklist.value,
        set: {
          reason: sql`case when excluded.reason = 'unsubscribed' or excluded.sticky = 1 then excluded.reason else ${blocklist.reason} end`,
          digest: sql`coalesce(${blocklist.digest}, excluded.digest)`,
          sticky: sql`max(${blocklist.sticky}, excluded.sticky)`,
        },
      }).run()
    }
    for (const digest of hashes) {
      const value = `sha256:${digest}`
      db.insert(blocklist).values({ value, reason, digest, sticky }).onConflictDoUpdate({
        target: blocklist.value,
        set: {
          reason: sql`case when excluded.reason = 'unsubscribed' or excluded.sticky = 1 then excluded.reason else ${blocklist.reason} end`,
          sticky: sql`max(${blocklist.sticky}, excluded.sticky)`,
        },
      }).run()
    }
  })
  changed('workflows', 'blocklist')
}
export function unblock(id: string) {
  const row = db.select().from(blocklist).where(eq(blocklist.id, id)).get()
  if (row?.sticky) throw new AppError('This permanent entry cannot be removed from the never-email list', { status: 403, code: 'sticky_blocked' })
  db.delete(blocklist).where(eq(blocklist.id, id)).run()
  changed('workflows', 'blocklist')
}
