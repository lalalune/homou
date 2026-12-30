import { MCP_RESOURCES, MCP_TOOLS, type ApiCaller } from './tools.ts'

export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const MCP_SERVER_INFO = { name: 'homou', version: '1.0.1' }

export type JsonRpcRequest = {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export type JsonRpcResponse = {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

const ok = (id: string | number | null, result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result })
const err = (id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
})

const TOOL_MAP = new Map(MCP_TOOLS.map(t => [t.name, t]))
const RESOURCE_MAP = new Map(MCP_RESOURCES.map(r => [r.uri, r]))

export type McpRuntime = {
  call: ApiCaller
  listRoutes: () => { method: string; path: string }[]
}

export async function handleMcpRequest(raw: unknown, runtime: McpRuntime): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return err(null, -32600, 'Invalid request')
  const req = raw as Partial<JsonRpcRequest>
  const isNotification = req.id === undefined
  const id = req.id ?? null
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') return err(id, -32600, 'Invalid JSON-RPC 2.0 request')

  if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
    return isNotification ? null : ok(id, {})
  }

  try {
    switch (req.method) {
      case 'initialize': {
        const clientVersion = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : MCP_PROTOCOL_VERSION
        return ok(id, {
          protocolVersion: clientVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: MCP_SERVER_INFO,
        })
      }
      case 'ping':
        return ok(id, {})
      case 'tools/list':
        return ok(id, {
          tools: MCP_TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        })
      case 'tools/call': {
        const name = typeof req.params?.name === 'string' ? req.params.name : ''
        const tool = TOOL_MAP.get(name)
        if (!tool) return err(id, -32602, `Unknown tool: ${name}`)
        const args = req.params?.arguments && typeof req.params.arguments === 'object' && !Array.isArray(req.params.arguments)
          ? req.params.arguments as Record<string, unknown>
          : {}
        const result = await tool.run(args, runtime.call)
        const text = typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2)
        return ok(id, {
          content: [{ type: 'text', text }],
          isError: !result.ok,
          structuredContent: typeof result.data === 'object' && result.data !== null && !Array.isArray(result.data)
            ? result.data
            : { status: result.status, data: result.data },
        })
      }
      case 'resources/list':
        return ok(id, {
          resources: MCP_RESOURCES.map(r => ({ uri: r.uri, name: r.name, description: r.description, mimeType: r.mimeType })),
        })
      case 'resources/read': {
        const uri = typeof req.params?.uri === 'string' ? req.params.uri : ''
        const resource = RESOURCE_MAP.get(uri)
        if (!resource) return err(id, -32602, `Unknown resource: ${uri}`)
        const data = await resource.read(runtime.call, runtime.listRoutes)
        return ok(id, {
          contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: JSON.stringify(data, null, 2) }],
        })
      }
      default:
        return err(id, -32601, `Method not found: ${req.method}`)
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return ok(id, { content: [{ type: 'text', text: message }], isError: true })
  }
}

export async function handleMcpPayload(payload: unknown, runtime: McpRuntime): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(payload)) {
    if (!payload.length) return err(null, -32600, 'Empty batch')
    const out = (await Promise.all(payload.map(item => handleMcpRequest(item, runtime)))).filter((r): r is JsonRpcResponse => r !== null)
    return out.length ? out : null
  }
  return handleMcpRequest(payload, runtime)
}

export function buildConnectConfig(client: string, opts: { url?: string; token?: string } = {}) {
  const url = (opts.url || `http://127.0.0.1:${process.env.CRM_PORT ?? 4747}`).replace(/\/+$/, '')
  const token = opts.token || '<your-hm_live-token>'
  const stdio = {
    command: 'homou',
    args: ['mcp', '--url', url],
    env: { CRM_URL: url, CRM_TOKEN: token },
  }
  const http = {
    url: `${url}/api/mcp`,
    headers: { Authorization: `Bearer ${token}` },
  }
  const all = {
    claude: { mcpServers: { homou: stdio } },
    codex: { mcp_servers: { homou: stdio } },
    cursor: { mcpServers: { homou: stdio } },
    antigravity: { mcpServers: { homou: stdio } },
    chatgpt: { type: 'streamable-http', ...http },
  }
  const key = client.toLowerCase()
  if (key === 'all') return all
  if (key in all) return { [key]: all[key as keyof typeof all] }
  throw new Error(`Unknown client "${client}". Pick one of: claude, codex, cursor, antigravity, chatgpt, all`)
}
