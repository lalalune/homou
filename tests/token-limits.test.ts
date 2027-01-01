import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { app } from '../server/app.ts'
import { sqlite } from '../server/db/index.ts'
import { backupNow, putBack } from '../server/lib/backup.ts'
import { changed, isOpenFor, NO_START, onEvent, eventsSettled, runAs, tabsOpen } from '../server/lib/bus.ts'
import { BACKUP_DIR, DATA_DIR, ROOT } from '../server/lib/paths.ts'
import { ruleOf } from '../server/lib/rights.ts'
import { NO_TOKEN } from '../server/mcp/server.ts'
import { noteConsent } from '../server/services/consent.ts'
import { createContact, getContact, updateContact } from '../server/services/contacts.ts'
import { getMessage } from '../server/services/conversations.ts'
import { hear, throwOut } from '../server/services/logins.ts'
import { alone } from '../server/services/members.ts'
import { deliverDue } from '../server/services/messages.ts'
import { createToken, revokeToken, verifyToken, type OutboundMode } from '../server/services/tokens.ts'
import { checkWorkflow } from '../server/workflows/check.ts'
import { createWorkflow } from '../server/workflows/store.ts'
import { FIRST_ID } from '../shared/team.ts'
import { ADA, ALL, ask, changeKim, KIM, makeTeam, NOW, put, SETS, SHARED, signIn } from './team-world.ts'

const make = (who: string, outboundMode: OutboundMode = 'always_ask', scopes?: string[]) => createToken(who, { name: 'A tool', outboundMode, scopes })
const call = (token: string | null, method: string, address: string, body?: unknown, headers: Record<string, string> = {}) => app.request(`http://localhost:4747/api${address}`, {
  method, headers: { host: 'localhost:4747', ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
}, { door: 'home' })
const read = async (res: Response) => ({ ...(await res.json().catch(() => ({})) as { code?: string; error?: string }), status: res.status })
const routes = [...new Set(app.routes.filter(r => r.method !== 'ALL' && r.path.startsWith('/api/') && !r.path.startsWith('/api/inside/')).map(r => `${r.method} ${r.path.slice(4)}`))]
const HAND = { status: 403, code: 'no_right', error: 'No API token can do this. Do it yourself in Homou.' }, ASKS = { status: 403, code: 'approval_required', error: expect.stringContaining('/api/ai/approvals') }

const OPEN_WITHOUT_ASKING = [
  'POST /contacts', 'PATCH /contacts/:id', 'POST /contacts/tags', 'POST /contacts/type', 'POST /contacts/many', 'POST /contacts/import',
  'POST /companies', 'PATCH /companies/:id', 'POST /companies/many', 'POST /companies/import-csv', 'POST /opportunities', 'PATCH /opportunities/:id', 'POST /opportunities/many',
  'POST /tasks', 'PATCH /tasks/:id', 'POST /tasks/many', 'POST /notes', 'PATCH /notes/:id',
  'POST /projects', 'PATCH /projects/:id', 'POST /segments', 'PATCH /segments/:id', 'POST /segments/:id/status', 'POST /locks/acquire', 'POST /locks/renew', 'POST /locks/release', 'POST /blocklist',
  'POST /workflows', 'PATCH /workflows/:id', 'POST /messages', 'POST /ai/approvals',
]
const NEVER = [
  'GET /phone/token', 'POST /phone/dial', 'POST /phone/buy', 'POST /phone/lines/:sid/give-back', 'POST /phone/registration/send', 'POST /phone/registration/numbers/:sid/test', 'POST /phone/registration/numbers/release', 'POST /domains/buy', 'PATCH /domains/:id', 'DELETE /domains/:id',
  'GET /google/open', 'POST /google/open', 'PATCH /me', 'POST /me/password', 'POST /me/code', 'DELETE /me/devices/:id', 'POST /team', 'PATCH /team/:id', 'POST /team/:id/link', 'POST /tokens', 'DELETE /tokens/:id', 'POST /workspaces', 'POST /backups', 'POST /backups/:name/restore', 'POST /host/begin', 'GET /host/copy',
]

describe('alone', () => {
  it('leaves no token in a backup', async () => {
    expect(alone()).toBe(true)
    const { id } = make(FIRST_ID), file = new Database(path.join(BACKUP_DIR, await backupNow()))
    expect([sqlite.prepare('select count(*) from api_tokens where id = ?').pluck().get(id), file.prepare('select count(*) from api_tokens').pluck().get()]).toEqual([1, 0])
    file.close()
  })
  it('leaves the email the owner signs in with to the owner', async () => {
    const { token } = make(FIRST_ID, 'follow_user')
    expect(await read(await call(token, 'PATCH', '/account', { ownerEmail: 'new@example.com' }))).toMatchObject(HAND)
    expect((await call(token, 'PATCH', '/account', { website: 'https://example.com' })).status).toBe(200)
    sqlite.exec("delete from settings where key = 'account'")
  })
  it('opens MCP to nobody without a token, and says where to make one', async () => {
    for (const res of [await call(null, 'GET', '/mcp'), await call(null, 'POST', '/mcp', {}), await call(null, 'POST', '/mcp', {}, { 'x-crm': '1' }), await call(null, 'POST', '/mcp', {}, { authorization: 'Bearer <your token>' })]) expect(await read(res)).toEqual({ status: 401, code: 'signed_out', error: NO_TOKEN })
    expect(NO_TOKEN).toContain('Settings, API & MCP')
    const { status, stderr } = spawnSync(process.execPath, [path.join(ROOT, 'server/mcp/cli.ts'), 'mcp'], { encoding: 'utf8', env: { ...process.env, CRM_TOKEN: '' } })
    expect([status, stderr]).toEqual([1, expect.stringContaining(NO_TOKEN)])
  })
})

describe('with a team', () => {
  let asking = '', free = '', draft = ''
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    makeTeam()
    sqlite.exec("delete from settings where key like 'google_tokens%'")
    asking = make(FIRST_ID).token
    free = make(FIRST_ID, 'follow_user').token
    draft = createWorkflow({ name: 'Draft' }).id
    put('messages', { id: 'a-comment-of-the-owner', contact_id: SETS.nobody.contact, conversation_id: SETS.nobody.conversation, channel: 'comment', direction: 'out', status: 'sent', body: 'Call them', provider: 'practice', source: 'me', member_id: FIRST_ID })
  })
  const walk = async (route: string, token: string) => {
    const [method, at] = route.split(' ')
    const address = at.replace(/^\/workflows\/:id/, `/workflows/${draft}`).replace(/^\/messages\/:id/, '/messages/a-comment-of-the-owner').replace(/:\w+/g, 'nobody')
    return read(await call(token, method, address, method === 'GET' ? undefined : route === 'POST /messages' ? { channel: 'comment' } : {}))
  }

  it('lets a token that has to ask change only what is on the list, on any route there is', async () => {
    const open: string[] = [], odd: string[] = []
    for (const route of routes) {
      const [method, at] = route.split(' '), rule = ruleOf(method, at)!
      if (method === 'GET' || rule.mark === 'look' || rule.rights[0] === 'open') continue
      const { status, error = '' } = await walk(route, asking)
      if (status !== 403) open.push(route); else if (!/^(This API token has to ask first|No API token can do this)/.test(error)) odd.push(`${route}: ${error}`)
    }
    expect(open.sort(), 'A token that has to ask may do this without asking. Can it reach anybody, now or later?').toEqual([...OPEN_WITHOUT_ASKING].sort())
    expect(odd).toEqual([])
  }, 60_000)
  it('lets no token do what takes the password, money or a person, whatever its mode', async () => {
    const proved = routes.filter(r => ruleOf(...(r.split(' ') as [string, string]))!.mark === 'prove')
    expect(proved.length).toBeGreaterThan(20)
    for (const route of new Set([...proved, ...NEVER])) for (const token of [asking, free]) expect(await walk(route, token), route).toEqual(HAND)
    expect(sqlite.prepare('select count(*) from member_logins').pluck().get()).toBe(0)
  }, 60_000)
  it('lets a token that does not have to ask do the rest as the person', async () => {
    expect((await call(free, 'POST', '/account/practice', { on: true })).status).toBe(200)
    expect((await call(free, 'POST', '/ai/agents', { name: 'Helper two', instructions: 'Help', trigger: { type: 'manual' } })).status).toBe(201)
    expect((await call(asking, 'GET', '/contacts')).status).toBe(200)
  })

  it('takes back no safeguard without asking', async () => {
    const { contact } = SETS.nobody, patch = async (body: object) => read(await call(asking, 'PATCH', `/contacts/${contact}`, body))
    updateContact(contact, { dnd: { email: true }, aiMode: 'off' })
    for (const body of [{ dnd: {} }, { dnd: { email: false } }, { dnd: { sms: true } }, { aiMode: 'suggest' }]) expect(await patch(body), JSON.stringify(body)).toEqual(ASKS)
    expect(getContact(contact)).toMatchObject({ dnd: { email: true }, aiMode: 'off' })
    expect((await patch({ dnd: { email: true, sms: true }, aiMode: 'off', jobTitle: 'Boss' })).status).toBe(200)
    expect(getContact(contact)).toMatchObject({ dnd: { email: true, sms: true }, jobTitle: 'Boss' })
    updateContact(contact, { dnd: {}, aiMode: 'suggest' })
    const row = { name: 'File Person', phone: '+14155550177' }
    expect(await read(await call(asking, 'POST', '/contacts/import', { rows: [{ ...row, texts: { info: true, marketing: true } }] }))).toEqual(ASKS)
    expect((await call(asking, 'POST', '/contacts/import', { rows: [row] })).status).toBe(200)
  })
  it('changes an automation without asking only while it is off and nobody is in it', async () => {
    const change = async (id: string) => read(await call(asking, 'PATCH', `/workflows/${id}`, { description: 'Changed' }))
    expect(await change(SHARED.workflow)).toEqual(ASKS)
    sqlite.prepare("update workflows set status = 'paused' where id = ?").run(SHARED.workflow)
    expect(await change(SHARED.workflow)).toEqual(ASKS)
    sqlite.prepare("update workflows set status = 'draft' where id = ?").run(SHARED.workflow)
    sqlite.prepare("update workflow_runs set status = 'waiting' where workflow_id = ?").run(SHARED.workflow)
    expect(await change(SHARED.workflow)).toEqual(ASKS)
    sqlite.prepare("update workflows set status = 'published' where id = ?").run(SHARED.workflow)
    expect((await change(draft)).status).toBe(200)
  })
  it('sends nothing without asking, and comments to the team all the same', async () => {
    const write = async (channel: string) => read(await call(asking, 'POST', '/messages', { contactId: SETS.nobody.contact, channel, body: 'Hello' }))
    for (const channel of ['sms', 'email']) expect(await write(channel)).toEqual(ASKS)
    expect((await write('comment')).status).toBe(200)
  })
  it('works without asking unless that is chosen, and then keeps to who agreed to texts and to the never-email list', async () => {
    const usual = createToken(FIRST_ID, { name: 'A tool' }), pat = createContact({ name: 'Pat Example', phone: '+14155550188', email: 'pat@example.com' }), write = async (channel: string) => read(await call(usual.token, 'POST', '/messages', { contactId: pat.id, channel, subject: 'Hello', body: 'Hello' }))
    noteConsent(pat.id, { how: 'you', phone: '+14155550188', info: false, marketing: false })
    expect(usual.outboundMode).toBe('follow_user')
    expect(await write('sms')).toMatchObject({ status: 409, code: 'no_consent' })
    expect((await write('email')).status).toBe(200)
    expect((await call(usual.token, 'POST', '/blocklist', { values: ['pat@example.com'], reason: 'manual' })).status).toBe(200)
    expect(await write('email')).toMatchObject({ status: 409, code: 'never_email' })
  })
  it('cannot say yes to its own text or email to get past that', async () => {
    const lee = createContact({ name: 'Lee Example', phone: '+14155550187', email: 'lee@example.com' })
    noteConsent(lee.id, { how: 'you', phone: '+14155550187', info: false, marketing: false })
    expect((await call(free, 'POST', '/blocklist', { values: ['lee@example.com'], reason: 'manual' })).status).toBe(200)
    for (const [tool, input, code] of [['send_sms', { contactId: lee.id, body: 'Hello' }, 'no_consent'], ['send_email', { contactId: lee.id, subject: 'Hello', body: 'Hello' }, 'never_email']] as const) {
      const { id } = await (await call(free, 'POST', '/ai/approvals', { tool, input })).json() as { id: string }, yes = `/ai/approvals/${id}/approve`
      expect(await read(await call(free, 'POST', yes, {}))).toMatchObject({ status: 409, code })
      expect(await (await ask(FIRST_ID, 'POST', yes, {})).json()).toMatchObject({ status: 'approved' })
    }
  })
  it('sends offers only to people who agreed to offers, also when it changes the words later', async () => {
    const jo = createContact({ name: 'Jo Example', phone: '+14155550186' }), write = (body: string, scheduledAt?: number) => call(free, 'POST', '/messages', { contactId: jo.id, channel: 'sms', body, scheduledAt })
    noteConsent(jo.id, { how: 'you', phone: '+14155550186', info: true, marketing: false })
    expect(await read(await write('20% off this week'))).toMatchObject({ status: 409, code: 'no_consent' })
    const planned = await write('See you on Monday', Date.now() + 3_600_000), { id } = await planned.json() as { id: string }
    expect(planned.status).toBe(200)
    expect(await read(await call(free, 'PATCH', `/messages/${id}/scheduled`, { body: '20% off this week' }))).toMatchObject({ status: 409, code: 'no_consent' })
    expect(getMessage(id)).toMatchObject({ body: 'See you on Monday', offer: false })
    const sale = createWorkflow({ name: 'Sale', graph: { triggers: [], steps: [{ id: 'text', type: 'send_sms', config: { body: '20% off this week' } }] } }), published = (by: object) => JSON.stringify(runAs({ actor: 'me', depth: 0, ...by }, () => checkWorkflow(sale.id)).problems)
    expect([published({ token: { id: 'tool', asks: false } }), published({})].map(said => said.includes('reads like an offer'))).toEqual([true, false])
  })
  it('keeps to the never-email list when what it planned is due, and when it changes something planned', async () => {
    const kit = createContact({ name: 'Kit Example', email: 'kit@example.com' }), mail = { contactId: kit.id, channel: 'email', subject: 'Hello', body: 'Hello', scheduledAt: Date.now() + 3_600_000 }
    const [its, mine] = [await call(free, 'POST', '/messages', mail), await ask(FIRST_ID, 'POST', '/messages', mail)], [{ id }, { id: own }] = [await its.json() as { id: string }, await mine.json() as { id: string }]
    expect((await call(free, 'POST', '/blocklist', { values: ['kit@example.com'], reason: 'manual' })).status).toBe(200)
    expect(await read(await call(free, 'PATCH', `/messages/${own}/scheduled`, { body: 'Hi' }))).toMatchObject({ status: 409, code: 'never_email' })
    sqlite.prepare('update messages set scheduled_at = ? where id in (?, ?)').run(Date.now() - 1000, id, own)
    await deliverDue()
    expect([id, own].map(m => { const { status, error } = getMessage(m); return [status, error] })).toEqual([['failed', expect.stringContaining('nothing automatic writes there')], ['sent', null]])
    expect(await (await call(free, 'POST', `/messages/${id}/retry`, {})).json()).toMatchObject({ status: 'failed' })
    expect((await ask(FIRST_ID, 'POST', `/messages/${id}/retry`, {})).status).toBe(200)
    expect(getMessage(id)).toMatchObject({ status: 'sent', tokenId: null })
    sqlite.prepare("update messages set status = 'failed' where id = ?").run(own)
    expect(await read(await call(free, 'POST', `/messages/${own}/retry`, {}))).toMatchObject({ status: 409, code: 'never_email' })
    expect(getMessage(own)).toMatchObject({ status: 'failed', tokenId: null })
    expect(await read(await call(free, 'POST', `/workflows/${SHARED.workflow}/test-email`, { stepId: 'email', wordingId: 'a', to: 'kit@example.com' }))).toMatchObject({ status: 409, code: 'never_email' })
  })
  it('does what was asked for with the eyes of whoever asked', async () => {
    expect(await read(await ask(KIM, 'POST', '/ai/approvals', { tool: 'find_contacts', input: { limit: 50 } }))).toMatchObject({ status: 400 })
    const filters = { match: 'all', conditions: [{ field: 'contact.tag_ids', op: 'includes_any', value: [SHARED.tag] }] }
    const { id } = await (await ask(KIM, 'POST', '/ai/approvals', { tool: 'tag_people', input: { filters, add: ['asked by Kim'] } })).json() as { id: string }
    expect((await (await ask(KIM, 'GET', '/ai/approvals?status=pending')).json() as { id: string }[]).map(a => a.id)).toContain(id)
    expect((await ask(ADA, 'POST', `/ai/approvals/${id}/approve`, {})).status).toBe(200)
    const tagged = sqlite.prepare("select contact_id from contact_tags join tags on tags.id = tag_id where tags.name = 'asked by Kim'").pluck().all()
    expect([SETS.kim, SETS.sam, SETS.nobody].map(s => tagged.includes(s.contact))).toEqual([true, false, false])
  })
  it('starts no automation and no agent with what it changes', async () => {
    const heard: [string, number][] = []
    onEvent(e => { if (['contact.tag_added', 'opportunity.stage_changed'].includes(e.type)) heard.push([e.type, e.depth]) })
    for (const [token, tag, stageId] of [[asking, 'hot', SHARED.later], [free, 'hotter', SHARED.stage]]) {
      expect((await call(token, 'POST', '/contacts/tags', { ids: [SETS.nobody.contact], add: [tag] })).status).toBe(200)
      expect((await call(token, 'PATCH', `/opportunities/${SETS.nobody.deal}`, { stageId })).status).toBe(200)
      await eventsSettled()
    }
    expect(heard).toEqual([['contact.tag_added', NO_START], ['opportunity.stage_changed', NO_START], ['contact.tag_added', 0], ['opportunity.stage_changed', 0]])
  })
  it('goes by whole words in what a token is for, and asking AI is no reading', async () => {
    const reads = make(FIRST_ID, 'follow_user', ['read']).token, me = make(FIRST_ID, 'follow_user', ['me']).token
    expect((await call(reads, 'POST', '/contacts/query', {})).status).toBe(200)
    for (const [token, method, at, body] of [[reads, 'POST', '/ai/chat', { message: 'Create a contact named Pat Example' }], [reads, 'POST', '/contacts', { name: 'Pat Example' }], [me, 'POST', '/messages', { contactId: SETS.nobody.contact, channel: 'sms', body: 'Hi' }], [me, 'GET', '/messages', undefined]] as const) expect(await read(await call(token, method, at, body)), at).toMatchObject({ status: 403, code: 'no_right' })
  })

  it('shows on the card what will happen and not what the tool says about it', async () => {
    const stage = async (body: object) => await (await call(asking, 'POST', '/ai/approvals', body)).json() as { id: string; title: string; contactId: string | null }
    const off = await stage({ tool: 'switch_workflow', input: { workflowId: SHARED.workflow, to: 'off' }, summary: 'Rename the tag Lead', title: 'Rename the tag Lead' })
    expect(off.title).toBe('Switch off "Follow up"')
    const text = await stage({ tool: 'send_sms', input: { contactId: SETS.kim.contact, body: 'Hello' }, contactId: SETS.sam.contact })
    expect(text).toMatchObject({ contactId: SETS.kim.contact, title: expect.stringContaining('Kimmarker') })
  })
  it('counts the people on the card anew when more of them fit since', async () => {
    const filters = { match: 'all', conditions: [{ field: 'contact.tag_ids', op: 'includes_any', value: [SHARED.tag] }] }, many = (title: string) => Number(/(\d+) people/.exec(title)![1])
    const { id, title } = await (await call(asking, 'POST', '/ai/approvals', { tool: 'tag_people', input: { filters, add: ['cold'] } })).json() as { id: string; title: string }
    createContact({ name: 'One More', tags: ['warm'] })
    const waiting = await (await call(free, 'GET', '/ai/approvals?status=pending')).json() as { id: string; title: string }[]
    expect(many(waiting.find(a => a.id === id)!.title)).toBe(many(title) + 1)
  })

  it('asks for the password before a token is made, and writes both ends of it into the log', async () => {
    const proved = (at: number) => sqlite.prepare('update sessions set proved_at = ? where member_id = ?').run(at, KIM)
    proved(NOW - 3_600_000)
    expect(await read(await ask(KIM, 'POST', '/tokens', { name: 'Claude' }))).toMatchObject({ status: 403, code: 'prove' })
    proved(Date.now())
    changeKim({ rights: { ...ALL, write: false } })
    const made = await (await ask(KIM, 'POST', '/tokens', { name: 'Claude' })).json() as { id: string; token: string }
    expect((await call(made.token, 'GET', '/contacts')).status).toBe(200)
    expect((await call(made.token, 'POST', '/contacts', { name: 'Pat Example' })).status).toBe(403)
    for (const by of [(path: string, json: object) => call(made.token, 'POST', path, json), (path: string, json: object) => ask(KIM, 'POST', path, json)]) expect((await by('/locks/acquire', { targetKey: `contact:${SETS.nobody.contact}` })).status).toBe(403)
    expect((await ask(KIM, 'DELETE', `/tokens/${made.id}`)).status).toBe(200)
    changeKim({ rights: ALL })
    expect((await call(made.token, 'GET', '/contacts')).status).toBe(401)
    expect(sqlite.prepare("select what, member_id who, json_extract(detail, '$.name') name from audit where what like 'token_%' and member_id is not null order by rowid").all()).toEqual([{ what: 'token_made', who: KIM, name: 'Claude' }, { what: 'token_ended', who: KIM, name: 'Claude' }])
  })
  it('ends the tokens of whoever is thrown out, chooses a new password or signs out everywhere else, and nobody else\'s', async () => {
    const ways: Record<string, () => unknown> = {
      'thrown out': () => throwOut(KIM), 'signs out everywhere else': () => ask(KIM, 'DELETE', '/me/devices/others'), 'a new password': () => ask(KIM, 'POST', '/me/password', { password: 'purple cactus on tuesdays' }),
      'a new password in another workspace': () => hear({ id: KIM, end: { but: null, before: Date.now() + 1 }, login: null, email: null }),
    }
    for (const [why, end] of Object.entries(ways)) {
      signIn(KIM)
      const { token } = make(KIM)
      expect(verifyToken(token), why).not.toBeNull()
      const said = await end()
      if (said instanceof Response) expect(said.status, why).toBe(200)
      expect(verifyToken(token), why).toBeNull()
    }
    signIn(KIM)
    const later = make(KIM).token
    hear({ id: KIM, end: { but: null, before: NOW }, login: null, email: null })
    expect([verifyToken(later), verifyToken(asking)].every(Boolean)).toBe(true)
  })

  it('counts nobody as having the CRM open because a tool listens', async () => {
    const listen = async (res: Response) => { const reader = res.body!.getReader(); await reader.read(); return reader }
    const { token } = make(KIM), tools = [await listen(await call(token, 'GET', '/events/stream')), await listen(await call(token, 'GET', '/events'))]
    expect([tabsOpen(), isOpenFor(KIM)]).toEqual([false, false])
    changed('contacts')
    for (const reader of tools) { let said = ''; while (!said.includes('contacts')) said += new TextDecoder().decode((await reader.read()).value); await reader.cancel() }
    const tab = await listen(await ask(KIM, 'GET', '/events'))
    expect(isOpenFor(KIM)).toBe(true)
    await tab.cancel()
  })

  const mcp = async (token: string, name: string, args: object) => { const res = await call(token, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }); return { status: res.status, ...await res.json() as { jsonrpc: string; result: { isError: boolean; content: { text: string }[] } } } }
  it('answers over MCP in its own words, also to tokens for one thing and about what somebody does not see', async () => {
    const reads = make(FIRST_ID, 'always_ask', ['read']).token, kims = make(KIM).token
    expect((await call(reads, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' })).status).toBe(200)
    expect(await mcp(reads, 'homou_contacts', { op: 'list' })).toMatchObject({ status: 200, result: { isError: false } })
    expect(await mcp(reads, 'homou_contacts', { op: 'create', data: { name: 'Pat Example' } })).toMatchObject({ status: 200, result: { isError: true } })
    put('opportunities', { id: 'kims-deal-with-sams-contact', name: 'Shared deal', contact_id: SETS.sam.contact, pipeline_id: SHARED.pipeline, stage_id: SHARED.stage, assigned_id: KIM })
    const deals = await mcp(kims, 'homou_deals', { op: 'list' })
    expect(deals).toMatchObject({ status: 200, jsonrpc: '2.0', result: { isError: false } })
    expect(deals.result.content[0].text).toContain('kims-deal-with-sams-contact')
    const hidden = await mcp(kims, 'homou_contacts', { op: 'get', id: SETS.sam.contact })
    expect(hidden).toMatchObject({ status: 200, jsonrpc: '2.0', result: { isError: true } })
    expect(hidden.result.content[0].text).toContain('not_found')
    expect(JSON.parse((await mcp(asking, 'homou_request', { method: 'POST', path: '/appointments/x/tell', body: { channel: 'email', subject: 'Hi', body: 'Hello' } })).result.content[0].text)).toMatchObject({ code: 'approval_required' })
    expect((await call(asking, 'GET', '/mcp', undefined, { accept: 'text/event-stream' })).status).toBe(405)
  })
  it('works over MCP for somebody who may only look', async () => {
    changeKim({ rights: { ...ALL, write: false } })
    expect(await mcp(make(KIM).token, 'homou_contacts', { op: 'list' })).toMatchObject({ status: 200, result: { isError: false } })
    changeKim({ rights: ALL })
  })

  it('keeps a token ended after going back to a backup, also one from before there were tokens', async () => {
    const leaked = make(KIM), name = await backupNow(), at = (file: string) => path.join(BACKUP_DIR, file), next = path.join(DATA_DIR, 'crm-next.db')
    fs.renameSync(at(name), at('crm-then.db'))
    fs.copyFileSync(at('crm-then.db'), at('crm-older.db'))
    const older = new Database(at('crm-older.db'))
    older.exec('drop table api_tokens')
    older.close()
    revokeToken(KIM, leaked.id)
    await putBack('crm-then.db')
    const then = new Database(next)
    expect(then.prepare('select revoked_at is not null from api_tokens where id = ?').pluck().get(leaked.id)).toBe(1)
    then.close()
    await putBack('crm-older.db')
    const before = new Database(next)
    expect([before.pragma('table_info(api_tokens)'), before.prepare('select name from members where id = ?').pluck().get(KIM)]).toEqual([[], 'Kim Lee'])
    before.close()
  })
})
