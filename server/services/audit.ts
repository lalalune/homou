import type Database from 'better-sqlite3'
import { and, desc, eq, inArray, isNotNull, lt, ne, or, sql } from 'drizzle-orm'
import { FIRST_ID, type AssignWhat, type TeamLogLine } from '../../shared/team.ts'
import { assignLog, audit, db } from '../db/index.ts'
import { asCrm, currentActor } from '../lib/bus.ts'
import { lite, memberOf } from './members.ts'

/** What is written down. A sentence for each is on the screen (features/team/log.tsx). No message text, ever. */
export type AuditWhat =
  | 'signed_in' | 'signed_out' | 'wrong_password' | 'wrong_code' | 'joined' | 'password_changed' | 'code_on' | 'code_off' | 'not_me'
  | 'added' | 'link_made' | 'link_ended' | 'changed' | 'paused' | 'resumed' | 'left' | 'back' | 'looked_as'
  | 'token_made' | 'token_ended' | 'connected' | 'disconnected' | 'moved' | 'exported' | 'deleted' | 'erased' | 'given' | 'settings'
/** `about`: whom or what it was done to. `memberId`: who did it, when nobody is signed in yet. `detail.owners`: only for owners to read. */
export function note(what: AuditWhat, { memberId = currentActor().by, ...more }: { memberId?: string | null; about?: string | null; detail?: Record<string, unknown>; door?: string; ip?: string | null } = {}) {
  db.insert(audit).values({ at: Date.now(), what, memberId, ...more }).run()
}
/** The CRM goes on here with a database that came from somewhere else (`to`: null), and this is written into that one. */
export const noteReturn = (db: Pick<Database.Database, 'prepare'>, by: string | null, detail: Record<string, unknown> = {}) => { db.prepare(`insert into audit (id, at, what, member_id, detail) values (?, ?, 'moved', ?, ?)`).run(crypto.randomUUID(), Date.now(), by, JSON.stringify({ to: null, owners: true, ...detail })) }
const DAY = 86_400_000
/** What was handed over can be given back for so long. */
export const UNDO_DAYS = 30
const KINDS: AssignWhat[] = ['contacts', 'companies', 'opportunities', 'tasks', 'appointments']
/** What changed hands has a table of its own, because it can be taken back. Only counts are read of it: one line can hold a hundred thousand ids. */
function given({ who, before }: { who?: string; before?: number }, limit: number): TeamLogLine[] {
  const count = (k: AssignWhat) => sql<number>`coalesce(json_array_length(${assignLog.items}, ${`$.${k}`}), 0)`
  return db.select({ id: assignLog.id, at: assignLog.at, byId: assignLog.byId, why: assignLog.why, fromId: assignLog.fromId, toId: assignLog.toId, undoneAt: assignLog.undoneAt, ...Object.fromEntries(KINDS.map(k => [k, count(k)])) as Record<AssignWhat, ReturnType<typeof count>> })
    .from(assignLog).where(and(who ? eq(assignLog.byId, who) : undefined, before ? lt(assignLog.at, before) : undefined)).orderBy(desc(assignLog.at)).limit(limit).all()
    .map(({ id, at, byId, why, fromId, toId, undoneAt, ...counts }) => ({ id, at, who: person(byId ?? FIRST_ID), what: 'given', about: toId, detail: { counts, why, fromId, undone: undoneAt !== null }, /* What somebody had who left comes back with them. */ ...(undoneAt === null && why !== 'leaving' && at > Date.now() - UNDO_DAYS * DAY && { undoId: id }) }))
}
const person = (id: string | null) => { const p = memberOf(id); return p && lite(p) }
/** Newest first. `before` pages back. `owner`: an owner reads it, who also sees where the CRM went. */
export function teamLog(q: { who?: string; what?: string; before?: number; limit?: number; owner?: boolean } = {}): TeamLogLine[] {
  const limit = Math.min(q.limit ?? 100, 500), kinds = q.what?.split(',')
  return asCrm(() => [
    ...db.select().from(audit).where(and(q.who ? eq(sql`coalesce(${audit.memberId}, ${FIRST_ID})`, q.who) : undefined, kinds ? inArray(audit.what, kinds) : undefined, ne(audit.what, 'given'), q.owner ? undefined : sql`json_extract(${audit.detail}, '$.owners') is null`, q.before ? lt(audit.at, q.before) : undefined, 
      // Somebody tried with an email nobody here has.
      q.who ? or(isNotNull(audit.memberId), ne(audit.what, 'wrong_password')) : undefined)).orderBy(desc(audit.at)).limit(limit).all()
      .map(r => ({ id: r.id, at: r.at, who: r.memberId === null && r.what === 'wrong_password' ? null : person(r.memberId ?? FIRST_ID), what: r.what, about: r.about, detail: { ...r.detail, ...(r.ip && { ip: r.ip }) } })),
    ...(!kinds || kinds.includes('given') ? given(q, limit) : []),
  ].sort((a, b) => b.at - a.at).slice(0, limit))
}
/** It is kept for a year. */
export const forgetOld = (now = Date.now()) => db.delete(audit).where(lt(audit.at, now - 365 * DAY)).run()
