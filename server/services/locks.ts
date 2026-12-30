import { and, asc, eq, gt } from 'drizzle-orm'
import { FIRST_ID } from '../../shared/team.ts'
import type { ContactLockView } from '../../shared/types.ts'
import { contactLocks, db, hiddenFrom, sqlite } from '../db/index.ts'
import { asCrm, changed, currentActor } from '../lib/bus.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { alone, memberOf } from './members.ts'
import { getAccount } from '../lib/settings.ts'

export const DEFAULT_LOCK_TTL_MS = 15 * 60_000
export const MIN_LOCK_TTL_MS = 1_000
export const MAX_LOCK_TTL_MS = 86_400_000
export const CONTACT_LOCK_ERROR = 'Failed due to contact lock'

export type ContactLock = typeof contactLocks.$inferSelect

const resolveTtl = (ttlMs?: number, ttlSeconds?: number) => {
  const raw = ttlMs ?? (ttlSeconds !== undefined ? ttlSeconds * 1000 : DEFAULT_LOCK_TTL_MS)
  return Math.max(MIN_LOCK_TTL_MS, Math.min(MAX_LOCK_TTL_MS, Math.trunc(raw)))
}

const currentOwner = (explicit?: string | null) => explicit?.trim() || currentActor().by || FIRST_ID

export function lockOwnerName(ownerId: string): string {
  const person = asCrm(() => memberOf(ownerId))
  if (person?.name) return person.name
  if (ownerId === FIRST_ID) return asCrm(() => getAccount().ownerName.trim()) || 'You'
  return ownerId
}

const toView = (row: ContactLock): ContactLockView => ({ ...row, ownerName: lockOwnerName(row.ownerId) })

export function listLocks(q: { targetKey?: string; ownerId?: string } = {}): ContactLockView[] {
  const now = Date.now(), { eyes } = currentActor()
  const rows = db.select().from(contactLocks).where(and(
    gt(contactLocks.expiresAt, now),
    q.targetKey ? eq(contactLocks.targetKey, q.targetKey) : undefined,
    q.ownerId ? eq(contactLocks.ownerId, q.ownerId) : undefined,
  )).orderBy(asc(contactLocks.targetKey)).all()
  const visible = !eyes ? rows : rows.filter(row => {
    if (!row.targetKey.startsWith('contact:')) return true
    const contactId = row.targetKey.slice('contact:'.length)
    return !hiddenFrom([contactId], eyes)
  })
  return visible.map(toView)
}

export function getActiveLock(contactId: string): ContactLockView | null {
  const targetKey = `contact:${contactId}`, now = Date.now()
  const existing = asCrm(() => db.select().from(contactLocks).where(and(eq(contactLocks.targetKey, targetKey), gt(contactLocks.expiresAt, now))).get())
  return existing ? toView(existing) : null
}

export function acquireLock(input: { targetKey: string; ownerId?: string; ttlMs?: number; ttlSeconds?: number }): ContactLockView {
  const targetKey = input.targetKey.trim()
  if (!targetKey) throw new AppError('Lock target is required')
  const ownerId = currentOwner(input.ownerId)
  const ttl = resolveTtl(input.ttlMs, input.ttlSeconds)
  const now = Date.now()
  const row = db.transaction(tx => {
    const existing = tx.select().from(contactLocks).where(eq(contactLocks.targetKey, targetKey)).get()
    if (existing && existing.expiresAt > now && existing.ownerId !== ownerId) {
      const ownerName = lockOwnerName(existing.ownerId)
      throw new AppError(`Locked by ${ownerName} until ${new Date(existing.expiresAt).toISOString()}`, {
        status: 409,
        code: 'lease_held',
        data: { targetKey, ownerId: existing.ownerId, ownerName, fencingToken: existing.fencingToken, expiresAt: existing.expiresAt },
      })
    }
    const fencingToken = (existing?.fencingToken ?? 0) + 1
    const expiresAt = now + ttl
    if (existing) {
      return tx.update(contactLocks).set({ ownerId, fencingToken, expiresAt, updatedAt: now }).where(eq(contactLocks.targetKey, targetKey)).returning().get()
    }
    return tx.insert(contactLocks).values({ targetKey, ownerId, fencingToken, expiresAt, createdAt: now, updatedAt: now }).returning().get()
  })
  changed('locks')
  return toView(row)
}

export function renewLock(input: { targetKey: string; ownerId?: string; fencingToken?: number; ttlMs?: number; ttlSeconds?: number }): ContactLockView {
  const targetKey = input.targetKey.trim(), ownerId = currentOwner(input.ownerId), ttl = resolveTtl(input.ttlMs, input.ttlSeconds), now = Date.now()
  const row = db.transaction(tx => {
    const existing = tx.select().from(contactLocks).where(eq(contactLocks.targetKey, targetKey)).get()
    if (!existing || existing.expiresAt <= now) throw notFound('Lock')
    if (existing.ownerId !== ownerId) {
      const ownerName = lockOwnerName(existing.ownerId)
      throw new AppError(`Locked by ${ownerName}`, { status: 409, code: 'lease_held', data: { targetKey, ownerId: existing.ownerId, ownerName, fencingToken: existing.fencingToken, expiresAt: existing.expiresAt } })
    }
    if (input.fencingToken !== undefined && existing.fencingToken !== input.fencingToken) {
      throw new AppError('Lock fencing token is out of date', { status: 409, code: 'stale_lock', data: { fencingToken: existing.fencingToken } })
    }
    return tx.update(contactLocks).set({ expiresAt: now + ttl, updatedAt: now }).where(eq(contactLocks.targetKey, targetKey)).returning().get()
  })
  changed('locks')
  return toView(row)
}

export function releaseLock(input: { targetKey: string; ownerId?: string; fencingToken?: number }): { ok: true; released: boolean } {
  const targetKey = input.targetKey.trim(), ownerId = currentOwner(input.ownerId), now = Date.now()
  const released = db.transaction(tx => {
    const existing = tx.select().from(contactLocks).where(eq(contactLocks.targetKey, targetKey)).get()
    if (!existing) return false
    const caller = asCrm(() => memberOf(currentActor().by ?? FIRST_ID))
    const canBreak = !input.ownerId && (alone() || caller?.role === 'owner' || caller?.role === 'admin')
    if (existing.expiresAt > now && existing.ownerId !== ownerId && !canBreak) {
      const ownerName = lockOwnerName(existing.ownerId)
      throw new AppError(`Locked by ${ownerName}`, { status: 409, code: 'lease_held', data: { targetKey, ownerId: existing.ownerId, ownerName, fencingToken: existing.fencingToken, expiresAt: existing.expiresAt } })
    }
    if (input.fencingToken !== undefined && existing.fencingToken !== input.fencingToken) {
      throw new AppError('Lock fencing token is out of date', { status: 409, code: 'stale_lock', data: { fencingToken: existing.fencingToken } })
    }
    return tx.delete(contactLocks).where(eq(contactLocks.targetKey, targetKey)).run().changes > 0
  })
  if (released) changed('locks')
  return { ok: true, released }
}

export function assertNotLocked(contactId: string, message?: string): void {
  const targetKey = `contact:${contactId}`, now = Date.now()
  const existing = sqlite.prepare('select owner_id, fencing_token, expires_at from contact_locks where target_key = ? and expires_at > ?').get(targetKey, now) as { owner_id: string; fencing_token: number; expires_at: number } | undefined
  if (existing) {
    const ownerName = lockOwnerName(existing.owner_id)
    throw new AppError(message ?? `This contact is locked by ${ownerName} until ${new Date(existing.expires_at).toISOString()}`, {
      status: 409,
      code: 'lease_held',
      data: { targetKey, ownerId: existing.owner_id, ownerName, fencingToken: existing.fencing_token, expiresAt: existing.expires_at },
    })
  }
}

export function assertNotLockedByOther(contactId: string, actorOwnerId?: string | null): void {
  const targetKey = `contact:${contactId}`, now = Date.now(), ownerId = currentOwner(actorOwnerId)
  const existing = sqlite.prepare('select owner_id, fencing_token, expires_at from contact_locks where target_key = ? and expires_at > ?').get(targetKey, now) as { owner_id: string; fencing_token: number; expires_at: number } | undefined
  if (existing && existing.owner_id !== ownerId) {
    const ownerName = lockOwnerName(existing.owner_id)
    throw new AppError(`This contact is locked by ${ownerName} until ${new Date(existing.expires_at).toISOString()}`, {
      status: 409,
      code: 'lease_held',
      data: { targetKey, ownerId: existing.owner_id, ownerName, fencingToken: existing.fencing_token, expiresAt: existing.expires_at },
    })
  }
}
