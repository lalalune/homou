import { createHmac } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { app } from '../server/app.ts'
import { approvals, blocklist, companies, contactLocks, contacts, db, members, opportunities, pipelines, sqlite, stages, workflowPeople, workflowRuns, workflows, workflowVersions } from '../server/db/index.ts'
import { changed, eventsSettled, runAs } from '../server/lib/bus.ts'
import { setSetting } from '../server/lib/settings.ts'
import { createCompany, findExistingCompanies, normalizeDomain } from '../server/services/companies.ts'
import { createContact } from '../server/services/contacts.ts'
import { acquireLock, CONTACT_LOCK_ERROR, releaseLock } from '../server/services/locks.ts'
import { deliver, sendMessage } from '../server/services/messages.ts'
import { block, digestOf, listBlocked, unblock } from '../server/services/never-email.ts'
import { countOpportunities, createOpportunity, createPipeline, listOpportunities } from '../server/services/opportunities.ts'
import { createToken, revokeToken } from '../server/services/tokens.ts'
import { onAnswer, parseOooReturnDate } from '../server/workflows/answers.ts'
import { createWorkflow } from '../server/workflows/store.ts'
import { FIRST_ID } from '../shared/team.ts'

const req = (path: string, init: RequestInit = {}, door: 'home' | 'team' = 'home') => {
  const headers = new Headers(init.headers)
  const host = door === 'team' ? 'crm.example.com' : 'localhost:4747'
  headers.set('host', host)
  if (!headers.has('authorization') && init.method && init.method !== 'GET' && init.method !== 'HEAD' && !path.startsWith('/api/hooks/')) {
    headers.set('x-crm', '1')
  }
  return app.request(`${door === 'team' ? 'https' : 'http'}://${host}${path}`, { ...init, headers }, { door })
}

const jsonReq = (method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}, door: 'home' | 'team' = 'home') =>
  req(path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }, door)

beforeEach(() => {
  setSetting('practice_mode', true)
  setSetting('inbound_hooks', null)
  setSetting('team_address', null)
  db.delete(contactLocks).run()
  db.delete(blocklist).run()
})

afterEach(() => {
  setSetting('team_address', null)
  db.delete(contactLocks).run()
  db.delete(blocklist).run()
})

describe('scale and domain lookup fixes', () => {
  it('counts opportunities per pipeline in SQL and paginates query results', async () => {
    const p1 = createPipeline({ name: 'Sales Pipeline', stages: [{ name: 'Lead' }, { name: 'Qualified' }] })
    const p2 = createPipeline({ name: 'Partner Pipeline', stages: [{ name: 'Intro' }] })

    for (let i = 0; i < 5; i++) {
      createOpportunity({ name: `Sales Deal ${i}`, pipelineId: p1.id, stageId: p1.stages[0].id, status: i < 4 ? 'open' : 'won', valueCents: 1000 * (i + 1) })
    }
    for (let i = 0; i < 3; i++) {
      createOpportunity({ name: `Partner Deal ${i}`, pipelineId: p2.id, stageId: p2.stages[0].id, status: 'open', valueCents: 2000 })
    }

    const allCounts = countOpportunities({})
    expect(allCounts[p1.id]).toBe(5)
    expect(allCounts[p2.id]).toBe(3)

    const openCounts = countOpportunities({ status: 'open' })
    expect(openCounts[p1.id]).toBe(4)
    expect(openCounts[p2.id]).toBe(3)

    const page1Res = await jsonReq('POST', '/api/opportunities/query', { pipelineId: p1.id, limit: 2, offset: 0 })
    expect(page1Res.status).toBe(200)
    const page1 = await page1Res.json() as { id: string }[]
    expect(page1).toHaveLength(2)

    const page2Res = await jsonReq('POST', '/api/opportunities/query', { pipelineId: p1.id, limit: 2, offset: 2 })
    const page2 = await page2Res.json() as { id: string }[]
    expect(page2).toHaveLength(2)
    expect(page2[0].id).not.toBe(page1[0].id)

    const page3 = listOpportunities({ pipelineId: p1.id, limit: 2, offset: 4 })
    expect(page3).toHaveLength(1)
  })

  it('finds existing companies by normalized domain as well as name', async () => {
    expect(normalizeDomain('https://www.Acme-Labs.example.com/about?ref=1')).toBe('acme-labs.example.com')
    const co = createCompany({ name: 'Acme Labs Inc', website: 'https://www.Acme-Labs.example.com/pricing' })
    expect(co.domain).toBe('acme-labs.example.com')

    const byWebsite = findExistingCompanies({ website: 'http://acme-labs.example.com/' })
    expect(byWebsite.map(c => c.id)).toContain(co.id)

    const byDomain = findExistingCompanies({ domain: 'WWW.ACME-LABS.EXAMPLE.COM' })
    expect(byDomain.map(c => c.id)).toContain(co.id)

    const res = await req('/api/companies/existing?domain=acme-labs.example.com')
    expect(res.status).toBe(200)
    const rows = await res.json() as { id: string }[]
    expect(rows.map(r => r.id)).toContain(co.id)

    const rawId = crypto.randomUUID()
    sqlite.prepare('insert into companies (id, name, website, custom, created_at, updated_at) values (?, ?, ?, ?, ?, ?)').run(rawId, 'Legacy Site Co', 'https://www.legacy-site.example.org/home', '{}', Date.now(), Date.now())
    expect(findExistingCompanies({ website: 'legacy-site.example.org' }).map(c => c.id)).toContain(rawId)
  })
})

describe('personal API tokens and external approval staging', () => {
  it('creates, lists without hash, authenticates Bearer without CSRF/cookie/TOTP, and revokes tokens', async () => {
    const createRes = await jsonReq('POST', '/api/tokens', { name: 'Agent Example Token', outboundMode: 'always_ask' })
    expect(createRes.status).toBe(201)
    const created = await createRes.json() as { id: string; token: string; prefix: string; outboundMode: string }
    expect(created.token.startsWith('hm_live_')).toBe(true)
    expect(created.outboundMode).toBe('always_ask')

    const listRes = await req('/api/tokens')
    expect(listRes.status).toBe(200)
    const listed = await listRes.json() as Record<string, unknown>[]
    const found = listed.find(t => t.id === created.id)!
    expect(found).toBeTruthy()
    expect(found).not.toHaveProperty('tokenHash')
    expect(found).not.toHaveProperty('token')

    setSetting('team_address', 'https://crm.example.com')
    const contactsRes = await req('/api/contacts', { headers: { authorization: `Bearer ${created.token}` } }, 'team')
    expect(contactsRes.status).toBe(200)

    const badRes = await req('/api/contacts', { headers: { authorization: 'Bearer hm_live_example_invalid_token_value' } }, 'team')
    expect(badRes.status).toBe(401)

    setSetting('team_address', null)
    const delRes = await req(`/api/tokens/${created.id}`, { method: 'DELETE', headers: { 'x-crm': '1' } })
    expect(delRes.status).toBe(200)
    setSetting('team_address', 'https://crm.example.com')
    const afterRevoke = await req('/api/contacts', { headers: { authorization: `Bearer ${created.token}` } }, 'team')
    expect(afterRevoke.status).toBe(401)
  })

  it('enforces outboundMode=always_ask: stages approvals cleanly and refuses self-approval and direct sends', async () => {
    const contact = createContact({ firstName: 'Taylor', lastName: 'Prospect', email: 'taylor@example.com' })
    const agentToken = createToken(FIRST_ID, { name: 'External Agent', outboundMode: 'always_ask' })
    setSetting('team_address', 'https://crm.example.com')

    const stageRes = await jsonReq('POST', '/api/ai/approvals', {
      tool: 'send_email',
      input: { contactId: contact.id, subject: 'Quick question', body: 'Hello from external agent' },
      summary: 'Send intro email to Taylor',
      contactId: contact.id,
    }, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(stageRes.status).toBe(201)
    const staged = await stageRes.json() as { id: string; status: string; title: string; contactId: string }
    expect(staged.status).toBe('pending')
    expect(staged.title).toBe('Send intro email to Taylor')
    expect(staged.contactId).toBe(contact.id)

    const selfApproveRes = await jsonReq('POST', `/api/ai/approvals/${staged.id}/approve`, {}, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(selfApproveRes.status).toBe(403)
    expect((await selfApproveRes.json() as { code: string }).code).toBe('approval_required')

    const directSendRes = await jsonReq('POST', '/api/messages', { contactId: contact.id, channel: 'email', subject: 'Direct', body: 'No bypass' }, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(directSendRes.status).toBe(403)
    expect((await directSendRes.json() as { code: string }).code).toBe('approval_required')

    const mintTokenRes = await jsonReq('POST', '/api/tokens', { name: 'Bypass Token', outboundMode: 'follow_user' }, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(mintTokenRes.status).toBe(403)
    expect((await mintTokenRes.json() as { code: string }).code).toBe('approval_required')

    const wf = createWorkflow({ name: 'Outbound Test', graph: { triggers: [], steps: [] } })
    const addPeopleRes = await jsonReq('POST', `/api/workflows/${wf.id}/people`, { contactIds: [contact.id] }, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(addPeopleRes.status).toBe(403)
    expect((await addPeopleRes.json() as { code: string }).code).toBe('approval_required')

    const publishRes = await jsonReq('POST', `/api/workflows/${wf.id}/publish`, {}, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(publishRes.status).toBe(403)
    expect((await publishRes.json() as { code: string }).code).toBe('approval_required')

    const retryBlockedRes = await jsonReq('POST', '/api/messages/msg-1/retry', {}, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(retryBlockedRes.status).toBe(403)
    expect((await retryBlockedRes.json() as { code: string }).code).toBe('approval_required')

    const schedBlockedRes = await jsonReq('PATCH', '/api/messages/msg-1/scheduled', { scheduledAt: Date.now() }, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(schedBlockedRes.status).toBe(403)
    expect((await schedBlockedRes.json() as { code: string }).code).toBe('approval_required')

    const actionBlockedRes = await jsonReq('POST', '/api/ai/action', { tool: 'send_email', args: { contactId: contact.id, subject: 'Hi', body: 'No' } }, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(actionBlockedRes.status).toBe(403)
    expect((await actionBlockedRes.json() as { code: string }).code).toBe('approval_required')

    const agentRunBlockedRes = await jsonReq('POST', '/api/ai/agents/agent-1/run', { contactId: contact.id }, { authorization: `Bearer ${agentToken.token}` }, 'team')
    expect(agentRunBlockedRes.status).toBe(403)
    expect((await agentRunBlockedRes.json() as { code: string }).code).toBe('approval_required')

    const readOnly = createToken(FIRST_ID, { name: 'Read Only', scopes: ['read'], outboundMode: 'follow_user' })
    const roGet = await req('/api/contacts', { headers: { authorization: `Bearer ${readOnly.token}` } }, 'team')
    expect(roGet.status).toBe(200)
    const roPost = await jsonReq('POST', '/api/contacts', { name: 'Blocked Write' }, { authorization: `Bearer ${readOnly.token}` }, 'team')
    expect(roPost.status).toBe(403)

    setSetting('team_address', null)
    const humanApproveRes = await jsonReq('POST', `/api/ai/approvals/${staged.id}/approve`, {})
    expect(humanApproveRes.status).toBe(200)
    const decided = db.select().from(approvals).where(eq(approvals.id, staged.id)).get()!
    expect(decided.status).toBe('approved')

    revokeToken(FIRST_ID, agentToken.id)
    revokeToken(FIRST_ID, readOnly.id)
  })

  it('enforces team member RBAC and row visibility for Bearer API tokens', async () => {
    const memberId = crypto.randomUUID()
    db.insert(members).values({ id: memberId, name: 'Pat Rep', email: 'pat-rep@example.com', role: 'member', sees: 'own', status: 'active', short: 'pat001', rights: { write: true } }).run()
    try {
      const ownContact = createContact({ firstName: 'PatOwn', lastName: 'Lead', email: 'pat-own@example.com', assignedId: memberId })
      const ownerContact = createContact({ firstName: 'OwnerOnly', lastName: 'Lead', email: 'owner-only@example.com', assignedId: FIRST_ID })
      const patToken = createToken(memberId, { name: 'Pat CLI', outboundMode: 'always_ask' })

      setSetting('team_address', 'https://crm.example.com')
      const ownRes = await req(`/api/contacts/${ownContact.id}`, { headers: { authorization: `Bearer ${patToken.token}` } }, 'team')
      expect(ownRes.status).toBe(200)

      const hiddenRes = await req(`/api/contacts/${ownerContact.id}`, { headers: { authorization: `Bearer ${patToken.token}` } }, 'team')
      expect(hiddenRes.status).toBe(404)

      const ownerOnlyRes = await req('/api/backups', { headers: { authorization: `Bearer ${patToken.token}` } }, 'team')
      expect(ownerOnlyRes.status).toBe(403)

      revokeToken(memberId, patToken.id)
    } finally {
      db.delete(members).where(eq(members.id, memberId)).run()
    }
  })
})

describe('contact claim leases and sticky SHA-256 never-email enforcement', () => {
  it('enforces atomic locks with monotonic fencing tokens and blocks sendMessage for other owners', async () => {
    const contact = createContact({ firstName: 'Jordan', lastName: 'Lee', email: 'jordan@example.com' })
    const key = `contact:${contact.id}`

    const acq1 = await jsonReq('POST', '/api/locks/acquire', { targetKey: key, ownerId: 'agent-alpha', ttlSeconds: 120 })
    expect(acq1.status).toBe(200)
    const lock1 = await acq1.json() as { targetKey: string; ownerId: string; fencingToken: number; expiresAt: number }
    expect(lock1.ownerId).toBe('agent-alpha')
    expect(lock1.fencingToken).toBe(1)

    const conflict = await jsonReq('POST', '/api/locks/acquire', { targetKey: key, ownerId: 'agent-beta', ttlSeconds: 120 })
    expect(conflict.status).toBe(409)
    expect((await conflict.json() as { code: string }).code).toBe('lease_held')

    await expect(sendMessage({ contactId: contact.id, channel: 'email', subject: 'Hi', body: 'Blocked by lock', ownerId: 'agent-beta' })).rejects.toMatchObject({ status: 409, code: 'lease_held' })

    const renew = await jsonReq('POST', '/api/locks/renew', { targetKey: key, ownerId: 'agent-alpha', fencingToken: lock1.fencingToken, ttlSeconds: 300 })
    expect(renew.status).toBe(200)
    const renewed = await renew.json() as { expiresAt: number }
    expect(renewed.expiresAt).toBeGreaterThanOrEqual(lock1.expiresAt)

    const listRes = await req(`/api/locks?targetKey=${encodeURIComponent(key)}`)
    expect(listRes.status).toBe(200)
    expect((await listRes.json() as { targetKey: string }[]).map(l => l.targetKey)).toContain(key)

    const sent = await sendMessage({ contactId: contact.id, channel: 'email', subject: 'Hi', body: 'Allowed for holder', ownerId: 'agent-alpha' })
    expect(sent.status).toBe('sent')

    const rel = await jsonReq('POST', '/api/locks/release', { targetKey: key, ownerId: 'agent-alpha' })
    expect(rel.status).toBe(200)
    const lock2 = acquireLock({ targetKey: key, ownerId: 'agent-beta', ttlSeconds: 60 })
    expect(lock2.fencingToken).toBe(1)
    const lock3 = acquireLock({ targetKey: key, ownerId: 'agent-beta', ttlSeconds: 60 })
    expect(lock3.fencingToken).toBe(2)
    releaseLock({ targetKey: key, ownerId: 'agent-beta' })
  })

  it('stops a person own automations and AI, includes ownerName, and fails planned messages with Retry until unlocked', async () => {
    const contact = createContact({ firstName: 'Casey', lastName: 'Lock', email: 'casey-lock@example.com' })
    const key = `contact:${contact.id}`

    const planned = await sendMessage({ contactId: contact.id, channel: 'email', subject: 'Scheduled note', body: 'Planned hello', scheduledAt: Date.now() + 60_000 })
    expect(planned.status).toBe('scheduled')

    const lockRes = await jsonReq('POST', '/api/locks/acquire', { targetKey: key, ttlSeconds: 3600 })
    expect(lockRes.status).toBe(200)
    const lock = await lockRes.json() as { ownerId: string; ownerName: string; expiresAt: number }
    expect(lock.ownerId).toBe(FIRST_ID)
    expect(lock.ownerName.length).toBeGreaterThan(0)
    expect(lock.expiresAt).toBeGreaterThan(Date.now())

    await expect(runAs({ actor: 'workflow', by: FIRST_ID, depth: 0 }, () => sendMessage({ contactId: contact.id, channel: 'email', subject: 'Auto', body: 'From workflow' }))).rejects.toMatchObject({ status: 409, code: 'lease_held' })
    await expect(runAs({ actor: 'campaign', by: FIRST_ID, depth: 0 }, () => sendMessage({ contactId: contact.id, channel: 'email', subject: 'Campaign', body: 'From campaign' }))).rejects.toMatchObject({ status: 409, code: 'lease_held' })
    await expect(runAs({ actor: 'agent', by: FIRST_ID, depth: 0 }, () => sendMessage({ contactId: contact.id, channel: 'email', subject: 'Agent', body: 'From AI' }))).rejects.toMatchObject({ status: 409, code: 'lease_held' })

    const failed = await deliver(planned.id)
    expect(failed.status).toBe('failed')
    expect(failed.error).toBe(CONTACT_LOCK_ERROR)

    const retryLocked = await jsonReq('POST', `/api/messages/${planned.id}/retry`, {})
    expect(retryLocked.status).toBe(200)
    const stillFailed = await retryLocked.json() as { status: string; error: string }
    expect(stillFailed.status).toBe('failed')
    expect(stillFailed.error).toBe(CONTACT_LOCK_ERROR)

    const unlockRes = await jsonReq('POST', '/api/locks/release', { targetKey: key })
    expect(unlockRes.status).toBe(200)

    const retryUnlocked = await jsonReq('POST', `/api/messages/${planned.id}/retry`, {})
    expect(retryUnlocked.status).toBe(200)
    const sent = await retryUnlocked.json() as { status: string; error: string | null }
    expect(sent.status).toBe('sent')
    expect(sent.error).toBeNull()
  })

  it('blocks sticky SHA-256 digests even for owner sends and refuses unblocking sticky entries', async () => {
    const contact = createContact({ firstName: 'Morgan', lastName: 'Stop', email: 'morgan-stop@example.com' })
    const hash = digestOf('morgan-stop@example.com')

    const postRes = await jsonReq('POST', '/api/blocklist', { digest: hash, reason: 'competitor_conflict', sticky: true })
    expect(postRes.status).toBe(200)
    const rows = listBlocked()
    const entry = rows.find(r => r.digest === hash)!
    expect(entry).toBeTruthy()
    expect(entry.sticky).toBe(1)
    expect(entry.reason).toBe('competitor_conflict')
    expect(entry.value).toBe(`sha256:${hash}`)

    await expect(sendMessage({ contactId: contact.id, channel: 'email', subject: 'Follow up', body: 'Should be blocked' })).rejects.toMatchObject({ status: 409, code: 'never_email' })

    const delRes = await req(`/api/blocklist/${entry.id}`, { method: 'DELETE', headers: { 'x-crm': '1' } })
    expect(delRes.status).toBe(403)
    expect((await delRes.json() as { code: string }).code).toBe('sticky_blocked')

    block(['removable@example.com'], 'manual', { sticky: false })
    const removable = listBlocked().find(r => r.value === 'removable@example.com')!
    unblock(removable.id)
    expect(listBlocked().some(r => r.id === removable.id)).toBe(false)
  })
})

describe('CSV import/export, structured SSE, inbound hooks, and non-AI OOO fallback', () => {
  it('imports and exports contacts and companies as CSV via PapaParse', async () => {
    const contactsCsv = 'first_name,last_name,email,company,job_title\nRiley,Chen,riley-csv@example.com,CsvCo,CTO\nCasey,Patel,casey-csv@example.com,CsvCo,VP Sales\n'
    const impContacts = await req('/api/contacts/import-csv', { method: 'POST', headers: { 'content-type': 'text/csv', 'x-crm': '1' }, body: contactsCsv })
    expect(impContacts.status).toBe(200)
    const cResult = await impContacts.json() as { added: string[] }
    expect(cResult.added).toHaveLength(2)

    const expContacts = await req('/api/contacts/export.csv')
    expect(expContacts.status).toBe(200)
    expect(expContacts.headers.get('content-type')).toContain('text/csv')
    const exportedContacts = await expContacts.text()
    expect(exportedContacts).toContain('riley-csv@example.com')
    expect(exportedContacts).toContain('casey-csv@example.com')

    const companiesCsv = 'name,website,industry\nNorthstar Labs,https://northstar.example.com,Software\nHarbor Bio,https://harbor.example.org,Biotech\n'
    const impCompanies = await req('/api/companies/import-csv', { method: 'POST', headers: { 'content-type': 'text/csv', 'x-crm': '1' }, body: companiesCsv })
    expect(impCompanies.status).toBe(200)
    const coResult = await impCompanies.json() as { added: string[]; skipped: number }
    expect(coResult.added).toHaveLength(2)

    const dupRes = await jsonReq('POST', '/api/companies/import-csv', { csv: 'name,website\nNorthstar Labs Renamed,https://www.northstar.example.com/about\n', updateExisting: false })
    expect(dupRes.status).toBe(200)
    expect((await dupRes.json() as { skipped: number }).skipped).toBe(1)

    const expCompanies = await req('/api/companies/export.csv')
    expect(expCompanies.status).toBe(200)
    const exportedCompanies = await expCompanies.text()
    expect(exportedCompanies).toContain('northstar.example.com')
    expect(exportedCompanies).toContain('harbor.example.org')
  })

  it('streams structured JSON { topic, ts } events on GET /api/events/stream', async () => {
    const controller = new AbortController()
    const res = await req('/api/events/stream', { signal: controller.signal })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()

    const first = await reader.read()
    const text1 = decoder.decode(first.value)
    expect(text1).toContain('event: ready')
    const readyData = /data: (.+)/.exec(text1)?.[1]
    expect(JSON.parse(readyData!)).toMatchObject({ topic: 'ready', ts: expect.any(Number) })

    changed('contacts')
    let buffer = ''
    for (let i = 0; i < 40 && !buffer.includes('"topic":"contacts"'); i++) {
      const next = await reader.read()
      if (next.done) break
      buffer += decoder.decode(next.value)
    }
    expect(buffer).toContain('"topic":"contacts"')
    controller.abort()
    await reader.cancel().catch(() => {})
  })

  it('accepts signed inbound webhooks on POST /api/hooks/:id and rejects bad secrets', async () => {
    const contact = createContact({ firstName: 'Hook', lastName: 'Target', email: 'hook-target@example.com' })
    const secret = 'example_hook_secret_1234'
    setSetting('inbound_hooks', { 'lead-signal': { secret, enabled: true } })

    const payload = JSON.stringify({ contactId: contact.id, source: 'github-star' })
    const badRes = await req('/api/hooks/lead-signal', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hook-secret': 'wrong' }, body: payload })
    expect(badRes.status).toBe(401)

    const sig = `sha256=${createHmac('sha256', secret).update(payload, 'utf8').digest('hex')}`
    const okRes = await req('/api/hooks/lead-signal', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body: payload })
    expect(okRes.status).toBe(200)
    const body = await okRes.json() as { ok: boolean; id: string; contactId: string }
    expect(body).toMatchObject({ ok: true, id: 'lead-signal', contactId: contact.id })
  })

  it('parses out-of-office return dates deterministically without any AI key and defers workflow turns', async () => {
    const ref = Date.UTC(2026, 5, 10, 12, 0, 0)
    expect(parseOooReturnDate('I am out of office and will be back on 2026-07-15.', ref, 'UTC')).toBe('2026-07-15')
    expect(parseOooReturnDate('Out of the office until Monday, July 15, 2026.', ref, 'UTC')).toBe('2026-07-15')
    expect(parseOooReturnDate('Away on vacation, returning 18 July 2026.', ref, 'UTC')).toBe('2026-07-18')
    expect(parseOooReturnDate('OOO, back on 07/20/2026 with limited access.', ref, 'UTC')).toBe('2026-07-20')
    expect(parseOooReturnDate('Returning Jan 5th next year.', Date.UTC(2026, 11, 20), 'UTC')).toBe('2027-01-05')
    expect(parseOooReturnDate('Out of office with no return date mentioned.', ref, 'UTC')).toBeNull()

    const contact = createContact({ firstName: 'Away', lastName: 'Person', email: 'away-ooo@example.com' })
    const wfId = crypto.randomUUID(), verId = crypto.randomUUID(), runId = crypto.randomUUID(), personId = crypto.randomUUID()
    const targetDate = new Date(Date.now() + 10 * 86_400_000)
    const targetYmd = targetDate.toISOString().slice(0, 10)
    const graph = { triggers: [], steps: [{ id: 's1', type: 'send_email', name: 'Email 1', config: {} }] }
    const settings = { allowReentry: false, stopOnResponse: true, sending: { windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '09:00', end: '17:00' }], timezone: 'UTC', startDate: null, endDate: null, dailyLimit: 50, newPerDay: null, followUpsFirst: true, gapMin: null, gapRandom: null, perCompanyDay: null, stopOnAutoReply: false, stopForCompany: false, pauseOnBounces: false, bounceLimit: null, onInterested: null, includeCustomers: false, includeBusy: false, sharedAddresses: false } }
    db.insert(workflows).values({ id: wfId, name: 'OOO Test', status: 'published', draft: graph as any, settings: settings as any, versionId: verId, practice: false }).run()
    db.insert(workflowVersions).values({ id: verId, workflowId: wfId, version: 1, graph: graph as any, settings: settings as any }).run()
    db.insert(workflowRuns).values({ id: runId, workflowId: wfId, versionId: verId, contactId: contact.id, status: 'waiting', stepId: 's1', turnAt: Date.now() + 60_000 }).run()
    db.insert(workflowPeople).values({ id: personId, workflowId: wfId, contactId: contact.id, runId }).run()

    const msg = await sendMessage({ contactId: contact.id, channel: 'email', subject: 'Hello', body: 'Checking in' })
    const replyId = crypto.randomUUID()
    sqlite.prepare('insert into messages (id, conversation_id, contact_id, channel, direction, status, subject, body, from_address, to_address, source, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(replyId, msg.conversationId, contact.id, 'email', 'in', 'received', 'Automatic reply: Out of Office', `I am out of office and will be back on ${targetYmd}.`, 'away-ooo@example.com', 'owner@example.com', 'contact', Date.now())

    await onAnswer({ type: 'email.replied', contactId: contact.id, messageId: replyId, data: { sendId: msg.id, workflowId: wfId, automatic: true }, actor: 'contact', by: null, depth: 0 })
    await eventsSettled()

    const updatedPerson = db.select().from(workflowPeople).where(eq(workflowPeople.id, personId)).get()!
    const updatedRun = db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).get()!
    expect(updatedPerson.interest).toBe('out_of_office')
    expect(updatedPerson.awayUntil).toBeGreaterThan(Date.now() + 9 * 86_400_000)
    expect(updatedRun.turnAt).toBe(updatedPerson.awayUntil)
  })
})
