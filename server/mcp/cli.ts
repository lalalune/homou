#!/usr/bin/env node
import { buildConnectConfig, handleMcpPayload, type McpRuntime } from './server.ts'
import type { ApiCaller } from './tools.ts'

function parseArgs(argv: string[]) {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) { flags[key] = next; i++ }
      else flags[key] = true
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

export function makeHttpCaller(baseUrl: string, token?: string): ApiCaller {
  const base = baseUrl.replace(/\/+$/, '')
  return async ({ method, path, query, body, contentType, headers }) => {
    const qs = query ? new URLSearchParams(Object.entries(query).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]]))).toString() : ''
    const url = `${base}/api${path}${qs ? `?${qs}` : ''}`
    const h: Record<string, string> = { ...headers }
    if (token) h.authorization = `Bearer ${token}`
    else if (method !== 'GET' && method !== 'HEAD') h['x-crm'] = '1'
    let rawBody: string | undefined
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (typeof body === 'string') { rawBody = body; h['content-type'] ??= contentType ?? 'text/plain; charset=utf-8' }
      else { rawBody = JSON.stringify(body); h['content-type'] ??= contentType ?? 'application/json' }
    }
    const res = await fetch(url, { method, headers: h, body: rawBody })
    const text = await res.text()
    let data: unknown = text
    try { data = text ? JSON.parse(text) : {} } catch { }
    return { ok: res.ok, status: res.status, data, text }
  }
}

export async function makeInProcessRuntime(token?: string): Promise<McpRuntime> {
  const { app } = await import('../app.ts')
  const call: ApiCaller = async ({ method, path, query, body, contentType, headers }) => {
    const qs = query ? new URLSearchParams(Object.entries(query).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]]))).toString() : ''
    const h = new Headers(headers)
    h.set('host', `localhost:${process.env.CRM_PORT ?? 4747}`)
    if (token) h.set('authorization', `Bearer ${token}`)
    else if (method !== 'GET' && method !== 'HEAD') h.set('x-crm', '1')
    let rawBody: string | undefined
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (typeof body === 'string') { rawBody = body; if (!h.has('content-type')) h.set('content-type', contentType ?? 'text/plain; charset=utf-8') }
      else { rawBody = JSON.stringify(body); if (!h.has('content-type')) h.set('content-type', contentType ?? 'application/json') }
    }
    const res = await app.request(`http://localhost:${process.env.CRM_PORT ?? 4747}/api${path}${qs ? `?${qs}` : ''}`, { method, headers: h, body: rawBody }, { door: 'home' })
    const text = await res.text()
    let data: unknown = text
    try { data = text ? JSON.parse(text) : {} } catch { }
    return { ok: res.ok, status: res.status, data, text }
  }
  const listRoutes = () => [...new Map(app.routes.filter(r => r.method !== 'ALL' && r.path.startsWith('/api/')).map(r => [`${r.method} ${r.path}`, { method: r.method, path: r.path }])).values()]
  return { call, listRoutes }
}

export async function probeLiveServer(baseUrl: string, timeoutMs = 350): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return false
    const json = await res.json().catch(() => null) as { ok?: boolean; app?: string } | null
    return json?.ok === true && json.app === 'homou-crm'
  } catch {
    return false
  }
}

export async function resolveMcpRuntime(opts: {
  url?: string
  explicitUrl?: boolean
  token?: string
  inProcess?: boolean
  probe?: (url: string) => Promise<boolean>
} = {}): Promise<{ mode: 'http' | 'in-process'; runtime: McpRuntime; url?: string }> {
  const defaultUrl = `http://127.0.0.1:${process.env.CRM_PORT ?? 4747}`
  const targetUrl = (opts.url || defaultUrl).replace(/\/+$/, '')
  if (opts.inProcess) {
    return { mode: 'in-process', runtime: await makeInProcessRuntime(opts.token) }
  }
  if (opts.explicitUrl) {
    return { mode: 'http', url: targetUrl, runtime: { call: makeHttpCaller(targetUrl, opts.token), listRoutes: () => [] } }
  }
  const live = await (opts.probe ?? probeLiveServer)(targetUrl)
  if (live) {
    return { mode: 'http', url: targetUrl, runtime: { call: makeHttpCaller(targetUrl, opts.token), listRoutes: () => [] } }
  }
  return { mode: 'in-process', runtime: await makeInProcessRuntime(opts.token) }
}

export function runStdioServer(runtime: McpRuntime, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout) {
  let buf = Buffer.alloc(0)
  let useContentLength = false

  const send = (payload: unknown) => {
    const json = JSON.stringify(payload)
    if (useContentLength) {
      output.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`)
    } else {
      output.write(`${json}\n`)
    }
  }

  const dispatch = async (text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return
    let parsed: unknown
    try { parsed = JSON.parse(trimmed) } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    const reply = await handleMcpPayload(parsed, runtime)
    if (reply !== null) send(reply)
  }

  const drain = () => {
    while (buf.length > 0) {
      const asStr = buf.toString('utf8')
      if (/^Content-Length:/i.test(asStr)) {
        useContentLength = true
        const sep = buf.indexOf('\r\n\r\n')
        if (sep < 0) return
        const header = buf.subarray(0, sep).toString('utf8')
        const m = /Content-Length:\s*(\d+)/i.exec(header)
        if (!m) { buf = buf.subarray(sep + 4); continue }
        const len = Number(m[1])
        if (buf.length < sep + 4 + len) return
        const body = buf.subarray(sep + 4, sep + 4 + len).toString('utf8')
        buf = buf.subarray(sep + 4 + len)
        void dispatch(body)
        continue
      }
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      const line = buf.subarray(0, nl).toString('utf8')
      buf = buf.subarray(nl + 1)
      void dispatch(line)
    }
  }

  input.on('data', chunk => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    drain()
  })
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const cmd = positional[0] ?? 'help'
  const explicitUrl = typeof flags.url === 'string' || !!process.env.CRM_URL
  const url = typeof flags.url === 'string' ? flags.url : process.env.CRM_URL || `http://127.0.0.1:${process.env.CRM_PORT ?? 4747}`
  const token = typeof flags.token === 'string' ? flags.token : process.env.CRM_TOKEN

  if (cmd === 'connect') {
    const client = positional[1] ?? 'all'
    process.stdout.write(`${JSON.stringify(buildConnectConfig(client, { url, token }), null, 2)}\n`)
    return
  }
  if (cmd === 'mcp') {
    const { runtime } = await resolveMcpRuntime({
      url,
      explicitUrl,
      token,
      inProcess: Boolean(flags['in-process'] || process.env.CRM_MCP_IN_PROCESS === '1'),
    })
    runStdioServer(runtime)
    return
  }
  process.stdout.write([
    'Usage:',
    '  homou mcp [--url http://127.0.0.1:4747] [--token hm_live_...] [--in-process]',
    '  homou connect [claude|codex|cursor|antigravity|chatgpt|all] [--url ...] [--token ...]',
    '',
  ].join('\n'))
}

if (import.meta.main) {
  main().catch(err => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
