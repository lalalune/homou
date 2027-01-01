#!/usr/bin/env node
import { handleMcpPayload, NO_TOKEN, type McpRuntime } from './server.ts'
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

export function makeHttpCaller(baseUrl: string, token: string): ApiCaller {
  const base = baseUrl.replace(/\/+$/, '')
  return async ({ method, path, query, body, contentType, headers }) => {
    const qs = query ? new URLSearchParams(Object.entries(query).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]]))).toString() : ''
    const url = `${base}/api${path}${qs ? `?${qs}` : ''}`
    const h: Record<string, string> = { ...headers, authorization: `Bearer ${token}` }
    let rawBody: string | undefined
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (typeof body === 'string') { rawBody = body; h['content-type'] ??= contentType ?? 'text/plain; charset=utf-8' }
      else { rawBody = JSON.stringify(body); h['content-type'] ??= contentType ?? 'application/json' }
    }
    const res = await fetch(url, { method, headers: h, body: rawBody }).catch(() => { throw new Error('Homou is not running. Open it, then try again.') })
    const text = await res.text()
    let data: unknown = text
    try { data = text ? JSON.parse(text) : {} } catch { }
    return { ok: res.ok, status: res.status, data, text }
  }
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
  if (positional[0] !== 'mcp') return void process.stdout.write('Usage: node server/mcp/cli.ts mcp --token hm_live_... [--url http://localhost:4747]\n')
  const url = typeof flags.url === 'string' ? flags.url : process.env.CRM_URL || `http://127.0.0.1:${process.env.CRM_PORT ?? 4747}`, token = typeof flags.token === 'string' ? flags.token : process.env.CRM_TOKEN
  if (!token) throw new Error(NO_TOKEN)
  runStdioServer({ call: makeHttpCaller(url, token), listRoutes: () => [] })
}

if (import.meta.main) {
  main().catch(err => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
