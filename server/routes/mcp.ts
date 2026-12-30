import { Hono, type Context } from 'hono'
import { doorOf } from '../lib/door.ts'
import { handleMcpPayload, MCP_PROTOCOL_VERSION, MCP_SERVER_INFO } from '../mcp/server.ts'
import { MCP_RESOURCES, MCP_TOOLS, type ApiCaller } from '../mcp/tools.ts'

export function createMcpRoutes(getApp: () => Hono) {
  const mcpRoutes = new Hono()

  const callerFor = (c: Context): ApiCaller => async ({ method, path, query, body, contentType, headers }) => {
    const app = getApp()
    const qs = query ? new URLSearchParams(Object.entries(query).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]]))).toString() : ''
    const host = c.req.header('host') ?? `localhost:${process.env.CRM_PORT ?? 4747}`
    const proto = c.req.url.startsWith('https://') ? 'https' : 'http'
    const h = new Headers(headers)
    h.set('host', host)
    const auth = c.req.header('authorization')
    const cookie = c.req.header('cookie')
    if (auth) h.set('authorization', auth)
    if (cookie) h.set('cookie', cookie)
    if (!auth && method !== 'GET' && method !== 'HEAD') h.set('x-crm', '1')
    let rawBody: string | undefined
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (typeof body === 'string') { rawBody = body; if (!h.has('content-type')) h.set('content-type', contentType ?? 'text/plain; charset=utf-8') }
      else { rawBody = JSON.stringify(body); if (!h.has('content-type')) h.set('content-type', contentType ?? 'application/json') }
    }
    const res = await app.request(`${proto}://${host}/api${path}${qs ? `?${qs}` : ''}`, { method, headers: h, body: rawBody }, { door: doorOf(c) })
    const text = await res.text()
    let data: unknown = text
    try { data = text ? JSON.parse(text) : {} } catch { }
    return { ok: res.ok, status: res.status, data, text }
  }

  const listRoutes = () => {
    const app = getApp()
    return [...new Map(app.routes.filter(r => r.method !== 'ALL' && r.path.startsWith('/api/')).map(r => [`${r.method} ${r.path}`, { method: r.method, path: r.path }])).values()]
  }

  mcpRoutes.get('/', c => c.json({
    ...MCP_SERVER_INFO,
    protocolVersion: MCP_PROTOCOL_VERSION,
    transport: 'streamable-http',
    tools: MCP_TOOLS.length,
    resources: MCP_RESOURCES.length,
    ...(c.req.query('routes') === '1' ? { routes: listRoutes() } : {}),
  }))

  mcpRoutes.post('/', async c => {
    let payload: unknown
    try { payload = await c.req.json() } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400)
    }
    const reply = await handleMcpPayload(payload, { call: callerFor(c), listRoutes })
    if (reply === null) return c.body(null, 202)
    return c.json(reply)
  })

  return mcpRoutes
}
