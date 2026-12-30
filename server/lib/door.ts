import type { Context, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { eq } from 'drizzle-orm'
import { RIGHTS, type Right } from '../../shared/team.ts'
import { idsIn } from '../db/eyes.ts'
import { db, hiddenFrom, sessions } from '../db/index.ts'
import { bringSession, hasCode, needsCode } from '../services/logins.ts'
import { alone, eyesOf, firstPerson, memberOf, type Person } from '../services/members.ts'
import { assertProved } from '../services/logins.ts'
import { cookie, fingerprint, sessionWorks } from '../services/sign-in.ts'
import { verifyToken, type ApiTokenView } from '../services/tokens.ts'
import { clientIp, isSecure, teamAddress } from './address.ts'
import { asCrm, runAs } from './bus.ts'
import { WORKSPACE } from './paths.ts'
import { lacks, may, ruleFor, under } from './rights.ts'

/**
 * The one way in. Who it is, whether they may, and whether they see what they name is decided here, in front of every route, so no service has to think of it.
 * There are two doors (index.ts): `home` is only for whoever sits at this computer, who is the first person. `team` always asks who it is.
 */
export type Door = 'home' | 'team'
/** What the door knows about a request, for the routes: `c.get('visitor')`. Not there while you work alone, and then it is the first person at home. */
export type Visitor = { person: Person; /** Whom they look at it as. */ as: Person | null; door: Door; sessionId: string | null; apiToken?: ApiTokenView | null; /** Asked again while something stays open, such as live updates. */ still: () => boolean }
declare module 'hono' { interface ContextVariableMap { visitor?: Visitor } }
export const visitorOf = (c: Context): Visitor => c.get('visitor') ?? { person: firstPerson(), as: null, door: 'home', sessionId: null, apiToken: null, still: () => true }

/** Nothing given is `team`: whoever forgets to say which door it is lets nobody in. */
export const doorOf = (c: Context): Door => ((c.env as { door?: Door } | undefined)?.door === 'home' ? 'home' : 'team')
/** Somebody passes requests on, so whoever sent it does not sit here. */
const PASSED_ON = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'cf-connecting-ip']
export const LOOKING_AS = `crm-as${WORKSPACE && `-${WORKSPACE}`}`

type Known = { person: Person; sessionId: string | null; apiToken?: ApiTokenView | null }
const tokenOf = (c: Context) => getCookie(c, cookie('crm', isSecure(c)).name)
/** Read anew for every request, so whoever was removed is out at the next click. */
function fromSession(c: Context): Known | null {
  const token = tokenOf(c)
  if (!token) return null
  return asCrm(() => {
    const id = fingerprint(token), row = db.select().from(sessions).where(eq(sessions.id, id)).get(), now = Date.now()
    if (!sessionWorks(row, now)) return null
    const person = memberOf(row.memberId)
    if (person?.status !== 'active') return null
    // Once a minute is enough to know that they are here.
    if (now - row.seenAt > 60_000) db.update(sessions).set({ seenAt: now }).where(eq(sessions.id, id)).run()
    return { person, sessionId: id }
  })
}
const bearerOf = (c: Context): string | null => {
  const auth = c.req.header('authorization')?.trim()
  if (!auth) return null
  const match = /^Bearer\s+(\S+)$/i.exec(auth)
  return match ? match[1] : null
}
function fromApiToken(c: Context): Known | null {
  const raw = bearerOf(c)
  if (!raw) return null
  const verified = verifyToken(raw)
  return verified ? { person: verified.person, sessionId: null, apiToken: verified.token } : null
}
export const hasValidAuth = (c: Context): boolean => !!(fromApiToken(c) || fromSession(c))

/** Only towards somebody with a smaller role, so it can never show more than they see anyway. */
function lookingAs(c: Context, person: Person): Person | null {
  const id = getCookie(c, LOOKING_AS), as = id && id !== person.id ? memberOf(id) : null
  if (!as || as.status === 'left' || as.status === 'leaving') return null
  return (person.role === 'owner' && as.role !== 'owner') || (person.role === 'admin' && as.role === 'member') ? as : null
}
/** Somebody else's calls would ring here, and a mailbox would be connected in their name. */
const NOT_AS_SOMEBODY = ['/phone/token', '/google/open*']

const LACKS: Record<string, string> = { admin: 'Only an admin can do this.', owner: 'Only an owner can do this.', home: 'This only works at the computer the CRM runs on.', own: 'This belongs to somebody else in your team.', ours: 'This belongs to somebody else in your team.' }
const lacking = (what: string) => LACKS[what] ?? `You need the right "${RIGHTS[what as Right]}" for this. Ask an admin.`
const isJson = (res: Response) => /^application\/json/i.test(res.headers.get('content-type') ?? '')

function tokenAllowsScope(token: ApiTokenView, path: string, reads: boolean): boolean {
  if (token.scopes.includes('*')) return true
  if (reads && token.scopes.includes('read')) return true
  const segment = path.split('/').filter(Boolean)[0] ?? ''
  return token.scopes.some(s => s === segment || s === `${segment}:${reads ? 'read' : 'write'}` || path.startsWith(`/${s}`))
}

function tokenOutboundBlocked(token: ApiTokenView, method: string, reqPath: string, json: unknown): string | null {
  if (token.outboundMode !== 'always_ask') return null
  if (method === 'POST' && reqPath === '/api/tokens') return 'This API token cannot create new API tokens.'
  if (method === 'POST' && /^\/api\/ai\/approvals\/[^/]+\/approve$/.test(reqPath)) return 'This API token cannot approve requests. Ask a person to approve it.'
  if (method === 'POST' && reqPath === '/api/contacts/message') return 'This API token must ask before sending. Stage a draft under /api/ai/approvals instead.'
  if (method === 'POST' && reqPath === '/api/messages' && (json as { channel?: string } | null)?.channel !== 'comment') return 'This API token must ask before sending. Stage a draft under /api/ai/approvals instead.'
  if (method === 'POST' && /^\/api\/messages\/[^/]+\/retry$/.test(reqPath)) return 'This API token must ask before sending. Ask a person to retry this message.'
  if (method === 'PATCH' && /^\/api\/messages\/[^/]+\/scheduled$/.test(reqPath)) return 'This API token must ask before sending. Ask a person to change scheduled messages.'
  if (method === 'POST' && /^\/api\/workflows\/[^/]+\/publish$/.test(reqPath)) return 'This API token must ask before starting an automation. Ask a person to turn it on.'
  if (method === 'POST' && /^\/api\/workflows\/[^/]+\/people$/.test(reqPath)) return 'This API token must ask before adding people to an automation. Ask a person to add them.'
  if (method === 'POST' && /^\/api\/workflows\/[^/]+\/(test|test-email)$/.test(reqPath)) return 'This API token must ask before running an automation.'
  if (method === 'POST' && /^\/api\/workflows\/runs\/[^/]+\/retry$/.test(reqPath)) return 'This API token must ask before retrying an automation.'
  if (method === 'POST' && reqPath === '/api/ai/action') return 'This API token must ask before running AI actions. Stage a draft under /api/ai/approvals instead.'
  if (method === 'POST' && /^\/api\/ai\/agents\/[^/]+\/(run|missed)$/.test(reqPath)) return 'This API token must ask before running an AI agent.'
  return null
}

export const door: MiddlewareHandler = async (c, next) => {
  const way = doorOf(c), free = way === 'home' && !teamAddress()
  if (way === 'home' && PASSED_ON.some(h => c.req.header(h))) return c.text('Forbidden', 403)
  const rawBearer = bearerOf(c)
  if (free && alone() && !rawBearer) return runAs({ actor: 'me', by: null, alone: true, depth: 0 }, next)
  const rule = ruleFor(c)
  if (!rule) return c.json({ error: 'Not found', code: 'not_found' }, 404)
  if (rule.rights[0] === 'open') return next()
  if (c.req.method === 'POST' && c.req.path.startsWith('/api/hooks/') && (c.req.header('x-hook-secret') || c.req.header('x-hub-signature-256'))) return next()
  let known: Known | null = rawBearer ? fromApiToken(c) : free ? { person: firstPerson(), sessionId: null } : fromSession(c)
  if (!known && !rawBearer) {
    const token = tokenOf(c), at = token ? await bringSession(token, clientIp(c)) : null
    known = at ? fromSession(c) : null
    if (!known) return c.json({ error: 'Sign in to go on', code: 'signed_out', ...(at && { data: { at } }) }, 401)
  }
  if (!known) return c.json({ error: 'That API token is not valid or has been revoked', code: 'signed_out' }, 401)
  if (!known.apiToken && needsCode() && !hasCode(known.person.id) && !['GET /api/me', 'POST /api/me/code', 'POST /api/me/prove'].includes(`${c.req.method} ${c.req.path}`)) return c.json({ error: 'Set up your six digits first', code: 'no_code' }, 403)
  const { person } = known, get = c.req.method === 'GET' || c.req.method === 'HEAD', reads = get || rule.mark === 'look' || rule.mark === 'asks'
  if (known.apiToken && !tokenAllowsScope(known.apiToken, c.req.path.slice(4), reads)) return c.json({ error: 'This API token does not have permission for this route.', code: 'no_right' }, 403)
  // The way back to yourself is always open.
  const as = known.apiToken || c.req.path === '/api/team/look' ? null : lookingAs(c, person), who = as ?? person
  if (as && (!(get || rule.mark === 'look') || NOT_AS_SOMEBODY.includes(rule.path))) return c.json({ error: `You are looking at it as ${as.name}. Go back to yourself to change something.`, code: 'looking' }, 409)
  if (!may({ ...who, status: 'active' }, rule, way, c)) return c.json({ error: lacking(rule.rights.at(-1)!), code: 'no_right' }, 403)
  // Read the way body() reads it, whatever the request says it is. Hono keeps it for the route.
  const json: unknown = get || rule.mark === 'raw' ? null : await c.req.json().catch(() => null), missing = lacks(who, rule, c, json)
  if (known.apiToken) {
    const blocked = tokenOutboundBlocked(known.apiToken, c.req.method, c.req.path, json)
    if (blocked) return c.json({ error: blocked, code: 'approval_required' }, 403)
  }
  if (missing) return c.json({ error: lacking(missing), code: 'no_right' }, 403)
  // Given to somebody who left, or who never was, it would be out of everybody's sight.
  for (const id of new Set(under('assignedId', json))) if (typeof id === 'string' && ['left', 'leaving', undefined].includes(memberOf(id)?.status)) return c.json({ error: 'This person is not in your team any more. Pick somebody else.', code: 'not_found' }, 404)
  const eyes = { ...eyesOf(who), ...(as && { guest: true as const }) }
  if (hiddenFrom(idsIn([c.req.path, c.req.query(), json]), eyes)) return c.json({ error: 'Some of this is gone, or belongs to somebody else now', code: 'not_found' }, 404)
  const visitor: Visitor = { person, as, door: way, sessionId: known.sessionId, apiToken: known.apiToken ?? null, still: () => (known.apiToken ? fromApiToken(c)?.person.id === person.id : free ? way === 'home' : fromSession(c)?.person.id === person.id) }
  if (rule.mark === 'prove') assertProved(visitor)
  c.set('visitor', visitor)
  // Looking at it as somebody else, "mine" is what is theirs. What only owners get is about the CRM itself and has to add up, so it is read without filters.
  await runAs({ actor: 'me', by: who.id, eyes, looks: reads && rule.rights[0] !== 'owner', depth: 0 }, next)
  if (reads || !isJson(c.res) || !hiddenFrom(idsIn(await c.res.clone().json()), eyes)) return
  // It is done, and they do not see it any more, or it tells of something they never saw. A sentence can hold a name, so not even that goes along.
  const { ok, status } = c.res
  c.res = ok ? c.json({ ok: true, gone: true }) : c.json({ error: 'This belongs to somebody else in your team. Ask an admin.', code: 'hidden' }, status as 400)
}
