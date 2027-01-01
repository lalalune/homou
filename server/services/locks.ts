import { TZDate } from '@date-fns/tz'
import { format } from 'date-fns'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { FIRST_ID } from '../../shared/team.ts'
import type { ContactLockView } from '../../shared/types.ts'
import { contactLocks, contacts, db, seesAll } from '../db/index.ts'
import { asCrm, changed, currentActor } from '../lib/bus.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { getAccount } from '../lib/settings.ts'
import { link } from '../sync/state.ts'
import { acting, alone, isAdmin, memberOf } from './members.ts'

export const DEFAULT_LOCK_TTL_MS = 15 * 60_000
export const MIN_LOCK_TTL_MS = 1_000
export const MAX_LOCK_TTL_MS = 86_400_000
export const CONTACT_LOCK_ERROR = 'Failed due to contact lock'
export const UNTIL_UNLOCKED = 'until the contact is unlocked'

type ContactLock = typeof contactLocks.$inferSelect
type Ttl = { ttlMs?: number; ttlSeconds?: number }

const ttlOf = ({ ttlMs, ttlSeconds }: Ttl) => Math.max(MIN_LOCK_TTL_MS, Math.min(MAX_LOCK_TTL_MS, Math.trunc(ttlMs ?? (ttlSeconds !== undefined ? ttlSeconds * 1000 : DEFAULT_LOCK_TTL_MS))))

const aheadOfThisClock = () => link()?.offset ?? 0
const sharedNow = () => Date.now() + aheadOfThisClock()

const asking = () => { const { by, token } = currentActor(), person = by ?? FIRST_ID; return token ? `${person}:${token.id}` : person }
const personOf = (ownerId: string) => ownerId.split(':')[0]
const isTheirs = (ownerId: string) => [ownerId, personOf(ownerId)].includes(asking())
const mayUnlock = (ownerId: string) => { const me = acting(); return isTheirs(ownerId) || (!currentActor().token && (alone() || (!!me && isAdmin(me)))) }

function ownerName(ownerId: string): string {
  const { by, token } = currentActor(), id = personOf(ownerId), isYou = !token && (alone() || id === by), name = memberOf(id)?.name || 'the owner'
  return ownerId === id ? (isYou ? 'you' : name) : isYou ? 'an app of yours' : `an app of ${name}'s`
}
const toView = (row: ContactLock): ContactLockView => ({ ...row, ownerId: personOf(row.ownerId), ownerName: ownerName(row.ownerId), canUnlock: mayUnlock(row.ownerId), expiresAt: row.expiresAt - aheadOfThisClock() })

export function sayLocked({ ownerName, expiresAt }: ContactLockView): string {
  const zone = acting()?.timezone ?? getAccount().timezone, until = new TZDate(expiresAt, zone)
  return `locked by ${ownerName} until ${format(until, 'PP') === format(new TZDate(Date.now(), zone), 'PP') ? 'today' : 'tomorrow'}, ${format(until, 'h:mm a')}`
}
const contactIn = (targetKey: string) => (targetKey.startsWith('contact:') ? targetKey.slice('contact:'.length) : null)
const heldBy = (lock: ContactLockView, message = `${contactIn(lock.targetKey) === null ? 'This' : 'This contact'} is ${sayLocked(lock)}`) => new AppError(message, { status: 409, code: 'lease_held', data: { targetKey: lock.targetKey, ownerId: lock.ownerId, ownerName: lock.ownerName, fencingToken: lock.fencingToken, expiresAt: lock.expiresAt } })

function keyOf(raw: string) {
  const targetKey = raw.trim(), contactId = contactIn(targetKey)
  if (!targetKey) throw new AppError('Lock target is required')
  if (contactId !== null && (!asCrm(() => db.select({ id: contacts.id }).from(contacts).where(eq(contacts.id, contactId)).get()) || !seesAll([contactId]))) throw notFound('Contact')
  return targetKey
}
const activeLock = (targetKey: string) => db.select().from(contactLocks).where(and(eq(contactLocks.targetKey, targetKey), gt(contactLocks.expiresAt, sharedNow()))).get()
function assertNewest(lock: ContactLock, fencingToken: number | undefined) {
  if (fencingToken !== undefined && lock.fencingToken !== fencingToken) throw new AppError('Lock fencing token is out of date', { status: 409, code: 'stale_lock', data: { fencingToken: lock.fencingToken } })
}

export function listLocks(q: { targetKey?: string; ownerId?: string } = {}): ContactLockView[] {
  const rows = db.select().from(contactLocks).where(and(gt(contactLocks.expiresAt, sharedNow()), q.targetKey ? eq(contactLocks.targetKey, q.targetKey) : undefined)).orderBy(asc(contactLocks.targetKey)).all()
  return rows.filter(row => { const contactId = contactIn(row.targetKey); return (!q.ownerId || personOf(row.ownerId) === q.ownerId) && (contactId === null || seesAll([contactId])) }).map(toView)
}
export const getActiveLock = (contactId: string): ContactLockView | null => { const lock = activeLock(`contact:${contactId}`); return lock ? toView(lock) : null }
export const lockedContactIds = () => sql`(select substr(target_key, 9) from contact_locks where expires_at > ${sharedNow()} and target_key glob 'contact:*')`

export function lockAgainst(contactId: string, byHand: boolean): ContactLockView | null {
  const lock = activeLock(`contact:${contactId}`)
  return lock && !(byHand && isTheirs(lock.ownerId)) ? toView(lock) : null
}
export function assertNotLocked(contactId: string, { byHand = false, message }: { byHand?: boolean; message?: string } = {}): void {
  const lock = lockAgainst(contactId, byHand)
  if (lock) throw heldBy(lock, message)
}

export function acquireLock(input: { targetKey: string } & Ttl): ContactLockView {
  const targetKey = keyOf(input.targetKey), ownerId = asking(), expiresAt = sharedNow() + ttlOf(input)
  const row = db.transaction(() => {
    const before = activeLock(targetKey)
    if (before && !isTheirs(before.ownerId)) throw heldBy(toView(before))
    return db.insert(contactLocks).values({ targetKey, ownerId, expiresAt }).onConflictDoUpdate({
      target: contactLocks.targetKey, set: { ownerId, fencingToken: sql`${contactLocks.fencingToken} + 1`, expiresAt: before ? Math.max(before.expiresAt, expiresAt) : expiresAt, updatedAt: Date.now() },
    }).returning().get()
  })
  changed('locks')
  return toView(row)
}

export function moveLock(fromId: string, toId: string): void {
  const lock = activeLock(`contact:${fromId}`), targetKey = `contact:${toId}`
  if (!lock || activeLock(targetKey)) return
  const { ownerId, expiresAt } = lock
  db.insert(contactLocks).values({ targetKey, ownerId, expiresAt }).onConflictDoUpdate({ target: contactLocks.targetKey, set: { ownerId, expiresAt, fencingToken: sql`${contactLocks.fencingToken} + 1`, updatedAt: Date.now() } }).run()
}

export function renewLock(input: { targetKey: string; fencingToken?: number } & Ttl): ContactLockView {
  const targetKey = keyOf(input.targetKey), expiresAt = sharedNow() + ttlOf(input)
  const row = db.transaction(() => {
    const before = activeLock(targetKey)
    if (!before) throw notFound('Lock')
    if (!isTheirs(before.ownerId)) throw heldBy(toView(before))
    assertNewest(before, input.fencingToken)
    return db.update(contactLocks).set({ expiresAt: Math.max(before.expiresAt, expiresAt) }).where(eq(contactLocks.targetKey, targetKey)).returning().get()
  })
  changed('locks')
  return toView(row)
}

export function releaseLock(input: { targetKey: string; fencingToken?: number }): { ok: true; released: boolean } {
  const targetKey = keyOf(input.targetKey)
  const released = db.transaction(() => {
    const before = activeLock(targetKey)
    if (!before) return false
    if (!mayUnlock(before.ownerId)) throw heldBy(toView(before))
    assertNewest(before, input.fencingToken)
    return db.update(contactLocks).set({ expiresAt: 0 }).where(eq(contactLocks.targetKey, targetKey)).run().changes > 0
  })
  if (released) changed('locks')
  return { ok: true, released }
}
