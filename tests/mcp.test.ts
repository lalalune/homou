import http from 'node:http'
import { PassThrough } from 'node:stream'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { app } from '../server/app.ts'
import { approvals, blocklist, contactLocks, db, members } from '../server/db/index.ts'
import { makeHttpCaller, runStdioServer } from '../server/mcp/cli.ts'
import { MCP_RESOURCES, MCP_TOOLS, type ApiCaller } from '../server/mcp/tools.ts'
import { setSetting } from '../server/lib/settings.ts'
import { createContact } from '../server/services/contacts.ts'
import { createToken, revokeToken } from '../server/services/tokens.ts'
import { FIRST_ID } from '../shared/team.ts'

const mcpHttp = (payload: unknown, opts: { token?: string; door?: 'home' | 'team' } = {}) => {
  const door = opts.door ?? (opts.token ? 'team' : 'home')
  const host = door === 'team' ? 'crm.example.com' : 'localhost:4747'
  const headers: Record<string, string> = { host, 'content-type': 'application/json' }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  else headers['x-crm'] = '1'
  return app.request(`${door === 'team' ? 'https' : 'http'}://${host}/api/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  }, { door })
}

beforeEach(() => {
  setSetting('practice_mode', true)
  setSetting('team_address', null)
  db.delete(contactLocks).run()
  db.delete(blocklist).run()
})

afterEach(() => {
  setSetting('team_address', null)
  db.delete(contactLocks).run()
  db.delete(blocklist).run()
})

describe('native Homou MCP server (Streamable HTTP + stdio)', () => {
  it('handles initialize, tools/list, resources/list, and resources/read over POST /api/mcp', async () => {
    const { token } = createToken(FIRST_ID, { name: 'Owner MCP Token' }), ask = (payload: unknown) => mcpHttp(payload, { token, door: 'home' })
    const infoRes = await app.request('http://localhost:4747/api/mcp', { headers: { host: 'localhost:4747', authorization: `Bearer ${token}` } }, { door: 'home' })
    expect(infoRes.status).toBe(200)
    expect(await infoRes.json()).toMatchObject({ name: 'homou', transport: 'streamable-http', tools: 15, resources: 2 })

    const initRes = await ask({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client', version: '1.0' } } })
    expect(initRes.status).toBe(200)
    const init = await initRes.json() as any
    expect(init.result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'homou' }, capabilities: { tools: {}, resources: {} } })

    const notifRes = await ask({ jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(notifRes.status).toBe(202)

    const toolsRes = await ask({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const toolsJson = await toolsRes.json() as { result: { tools: { name: string }[] } }
    expect(toolsJson.result.tools.map(t => t.name)).toEqual(MCP_TOOLS.map(t => t.name))
    expect(toolsJson.result.tools).toHaveLength(15)
    expect(toolsJson.result.tools.map(t => t.name)).toContain('homou_projects_segments')

    const resList = await (await ask({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).json() as { result: { resources: { uri: string }[] } }
    expect(resList.result.resources.map(r => r.uri)).toEqual(MCP_RESOURCES.map(r => r.uri))

    const routesRead = await (await ask({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'homou://schema/routes' } })).json() as { result: { contents: { text: string }[] } }
    const routesData = JSON.parse(routesRead.result.contents[0].text) as { routes: { method: string; path: string }[] }
    expect(routesData.routes.length).toBeGreaterThan(100)
    expect(routesData.routes.some(r => r.path === '/api/mcp')).toBe(true)

    const summaryRead = await (await ask({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'homou://account/summary' } })).json() as { result: { contents: { text: string }[] } }
    const summaryData = JSON.parse(summaryRead.result.contents[0].text) as { pendingApprovals: { count: number } }
    expect(typeof summaryData.pendingApprovals.count).toBe('number')
  })

  it('executes domain tools and homou_request with PAT Bearer auth, RBAC visibility, and always_ask approval enforcement', async () => {
    const memberId = crypto.randomUUID()
    db.insert(members).values({ id: memberId, name: 'Mcp Rep', email: 'mcp-rep@example.com', role: 'member', sees: 'own', status: 'active', short: 'mcp001', rights: { write: true } }).run()
    try {
      const ownContact = createContact({ firstName: 'OwnMcp', lastName: 'Person', email: 'own-mcp@example.com', assignedId: memberId })
      const ownerContact = createContact({ firstName: 'OwnerMcp', lastName: 'Secret', email: 'owner-mcp@example.com', assignedId: FIRST_ID })
      const repToken = createToken(memberId, { name: 'Rep MCP Token', outboundMode: 'always_ask' })

      setSetting('team_address', 'https://crm.example.com')

      const getOwn = await (await mcpHttp({
        jsonrpc: '2.0', id: 10, method: 'tools/call',
        params: { name: 'homou_contacts', arguments: { op: 'get', id: ownContact.id } },
      }, { token: repToken.token })).json() as any
      expect(getOwn.result.isError).toBe(false)
      expect(JSON.parse(getOwn.result.content[0].text).email).toBe('own-mcp@example.com')

      const getHidden = await (await mcpHttp({
        jsonrpc: '2.0', id: 11, method: 'tools/call',
        params: { name: 'homou_request', arguments: { method: 'GET', path: `/contacts/${ownerContact.id}` } },
      }, { token: repToken.token })).json() as any
      expect(getHidden.result.isError).toBe(true)
      expect(JSON.parse(getHidden.result.content[0].text).code).toBe('not_found')

      const cfCfg = await (await mcpHttp({
        jsonrpc: '2.0', id: 12, method: 'tools/call',
        params: { name: 'homou_admin', arguments: { op: 'cf_sync_status' } },
      }, { token: repToken.token })).json() as any
      expect(cfCfg.result.isError).toBe(true)

      const staged = await (await mcpHttp({
        jsonrpc: '2.0', id: 13, method: 'tools/call',
        params: { name: 'homou_inbox', arguments: { op: 'stage_send', contactId: ownContact.id, channel: 'email', subject: 'Hello via MCP', body: 'Checking in' } },
      }, { token: repToken.token })).json() as any
      expect(staged.result.isError).toBe(false)
      const approval = JSON.parse(staged.result.content[0].text) as { id: string; status: string }
      expect(approval.status).toBe('pending')

      const selfApprove = await (await mcpHttp({
        jsonrpc: '2.0', id: 14, method: 'tools/call',
        params: { name: 'homou_approvals', arguments: { op: 'approve', id: approval.id } },
      }, { token: repToken.token })).json() as any
      expect(selfApprove.result.isError).toBe(true)
      expect(JSON.parse(selfApprove.result.content[0].text).code).toBe('approval_required')
      expect(db.select().from(approvals).where(eq(approvals.id, approval.id)).get()!.status).toBe('pending')

      const lockRes = await (await mcpHttp({
        jsonrpc: '2.0', id: 15, method: 'tools/call',
        params: { name: 'homou_locks_blocklist', arguments: { op: 'acquire_lock', targetKey: `contact:${ownContact.id}`, ttlSeconds: 60 } },
      }, { token: repToken.token })).json() as any
      expect(lockRes.result.isError).toBe(false)
      expect(JSON.parse(lockRes.result.content[0].text).fencingToken).toBe(1)

      const healthRes = await (await mcpHttp({
        jsonrpc: '2.0', id: 16, method: 'tools/call',
        params: { name: 'homou_request', arguments: { method: 'GET', path: '/health' } },
      }, { token: repToken.token })).json() as any
      expect(healthRes.result.isError).toBe(false)
      expect(JSON.parse(healthRes.result.content[0].text).ok).toBe(true)

      revokeToken(memberId, repToken.id)
    } finally {
      db.delete(members).where(eq(members.id, memberId)).run()
    }
  })

  it('serves JSON-RPC 2.0 over stdio (both newline-delimited and Content-Length framing)', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const replies: string[] = []
    output.on('data', chunk => replies.push(chunk.toString('utf8')))

    const call: ApiCaller = async ({ method, path, body }) => {
      const res = await app.request(`http://localhost:4747/api${path}`, {
        method,
        headers: { host: 'localhost:4747', 'x-crm': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }, { door: 'home' })
      const text = await res.text()
      return { ok: res.ok, status: res.status, data: text ? JSON.parse(text) : {}, text }
    }

    runStdioServer({ call, listRoutes: () => [{ method: 'GET', path: '/api/health' }] }, input, output)

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'homou_admin', arguments: { op: 'health' } } })}\n`)
    await new Promise(resolve => setTimeout(resolve, 60))

    const lines = replies.join('').trim().split('\n').map(l => JSON.parse(l))
    expect(lines).toHaveLength(2)
    expect(lines[0].result.serverInfo.name).toBe('homou')
    expect(JSON.parse(lines[1].result.content[0].text).ok).toBe(true)

    replies.length = 0
    const reqText = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list' })
    input.write(`Content-Length: ${Buffer.byteLength(reqText, 'utf8')}\r\n\r\n${reqText}`)
    await new Promise(resolve => setTimeout(resolve, 60))
    const framed = replies.join('')
    expect(framed).toContain('Content-Length:')
    expect(framed).toContain('homou://schema/routes')
  })

  it('asks the running CRM over stdio with the token, and says so while it is not running', async () => {
    const heard: (string | undefined)[] = [], srv = http.createServer((req, res) => { heard.push(req.headers.authorization); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true })) })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
    const call = makeHttpCaller(`http://127.0.0.1:${(srv.address() as { port: number }).port}/`, 'hm_live_example_token')
    expect(await call({ method: 'GET', path: '/health' })).toMatchObject({ ok: true, data: { ok: true } })
    expect(heard).toEqual(['Bearer hm_live_example_token'])
    srv.closeAllConnections()
    await new Promise<void>(resolve => srv.close(() => resolve()))
    await expect(call({ method: 'GET', path: '/health' })).rejects.toThrow('Homou is not running')
  })
})
