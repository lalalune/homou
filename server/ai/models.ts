import fs from 'node:fs'
import path from 'node:path'
import { createSdkMcpServer, query, tool, type AccountInfo, type Options, type SDKRateLimitInfo, type SDKResultMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { z } from 'zod'
import type { AiStatus } from '../../shared/ai.ts'
import type { ClaudeSignIn, Effort, ModelTier } from '../../shared/models.ts'
import { AppError } from '../lib/errors.ts'
import { DATA_DIR } from '../lib/paths.ts'
import { claudeCode, findClaudeCode } from './claude-code.ts'
import { roomFor } from './providers/talk.ts'
import { leanSchema } from './toolbox.ts'

/** The two ways to reach Claude, behind one shape: the Claude Code sign-in on this computer, or an API key. Every other company is behind the same shape in providers/. */
export type { ModelTier } from '../../shared/models.ts'
export const MODELS: Record<ModelTier, string> = { fast: 'claude-haiku-5-5', smart: 'claude-sonnet-5-6', best: 'claude-opus-5-6' }

export type ModelTool = { name: string; description: string; input: z.ZodObject; run: (args: unknown) => Promise<{ text: string; failed?: boolean }> }
/** A picture or PDF Claude looks at itself, base64. */
export type ModelFile = { kind: 'image' | 'pdf'; mime: string; name: string; data: string }
export type ModelRequest = {
  system: string
  prompt: string
  files?: ModelFile[]
  model: ModelTier
  effort: Effort
  rush?: boolean
  schema?: z.ZodType
  tools?: ModelTool[]
  /** How many times it may go back and forth with tools. */
  maxTurns: number
  signal: AbortSignal
  onText?: (delta: string) => void
  /** Filled in as the call goes, so tokens count even when it fails halfway. `usd` is what they are worth at API prices. */
  usage: Tokens & { usd?: number }
  /** Asked before every further turn. Throws when it may not go on, because the month is used up by now. */
  goOn?: () => void
}
type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number }
const PRICES: Record<ModelTier, [input: number, output: number, cacheRead: number, cacheWrite: number]> = { fast: [0.1, 0.5, 0.01, 0.125], smart: [2, 10, 0.1, 2.5], best: [4, 20, 0.2, 5] }
/** What one reply is worth. The fast model costs five times as much when its prompt is over 100,000 tokens, so replies are priced one by one. */
export function price(model: ModelTier, t: Tokens) {
  const [input, output, cacheRead, cacheWrite] = PRICES[model]
  return (model === 'fast' && t.input + t.cacheRead + t.cacheWrite > 100_000 ? 5 : 1) * (t.input * input + t.output * output + t.cacheRead * cacheRead + t.cacheWrite * cacheWrite) / 1e6
}
export type ModelReply = { text: string; data?: unknown; outOfTurns?: boolean; /** It has already been asked to correct an answer that did not fit. */ repaired?: boolean }
export type Driver = (req: ModelRequest) => Promise<ModelReply>

/** Files first and each with its name, so "the second picture" and "the contract" are both clear. */
const contentOf = ({ files = [], prompt }: ModelRequest): string | Anthropic.ContentBlockParam[] => (!files.length ? prompt : [
  ...files.flatMap((f): Anthropic.ContentBlockParam[] => [
    { type: 'text', text: `File: ${f.name.replace(/[\r\n<>]/g, ' ')}` },
    f.kind === 'pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.data } } : { type: 'image', source: { type: 'base64', media_type: f.mime as Anthropic.Base64ImageSource['media_type'], data: f.data } },
  ]),
  { type: 'text', text: prompt },
])

type ProblemCode = NonNullable<AiStatus['problem']>['code']
/** A reason Claude, or any other company, cannot answer that the owner can fix or wait out. */
export class ClaudeProblem extends Error {
  code: ProblemCode
  until: number | null
  constructor(code: ProblemCode, message: string, until: number | null = null) { super(message); this.code = code; this.until = until }
}

// ---- Claude Code sign-in ----

/** Claude Code reads its own sign-in. Nothing here ever sees it. Anything inherited from the terminal that could change who pays or what it loads is dropped. */
export function childEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE)/.test(key)) delete env[key]
  return {
    ...env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_MAX_RETRIES: '2', API_TIMEOUT_MS: '60000',
    // Without this, "@/some/file" inside a customer's message would make Claude Code read that file on this computer.
    CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
  }
}
/** An empty folder for Claude Code to stand in. */
export function emptyFolder() { const dir = path.join(DATA_DIR, 'claude-empty'); fs.mkdirSync(dir, { recursive: true }); return dir }
function lockedDown(signal: AbortSignal): Options {
  const cwd = emptyFolder()
  const abortController = new AbortController()
  if (signal.aborted) abortController.abort(); else signal.addEventListener('abort', () => abortController.abort(), { once: true })
  // With a title of its own, Claude Code does not ask Claude to make one up, which would double the cost of a short question.
  return { title: 'Homou', tools: [], strictMcpConfig: true, permissionMode: 'dontAsk', settingSources: [], skills: [], plugins: [], persistSession: false, verbatimPrompts: true, cwd, env: childEnv(), abortController }
}

export const viaSignin: Driver = async req => {
  const tools = req.tools?.map(t => tool(t.name, t.description, (z.fromJSONSchema(leanSchema(t.input)) as z.ZodObject).shape, async args => { const r = await t.run(args); return { content: [{ type: 'text' as const, text: r.text }], isError: r.failed } }))
  const content = contentOf(req)
  const asMessage = async function* (): AsyncGenerator<SDKUserMessage> { yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } }
  let result: SDKResultMessage | undefined, limit: SDKRateLimitInfo | undefined, reason: string | undefined
  const program = await claudeCode().catch(() => { throw notInstalled() })
  try {
    for await (const m of query({
      prompt: typeof content === 'string' ? content : asMessage(),
      options: {
        ...lockedDown(req.signal), pathToClaudeCodeExecutable: program, systemPrompt: req.system, model: MODELS[req.model], effort: req.effort, maxTurns: req.maxTurns, includePartialMessages: !!req.onText,
        ...(tools?.length ? { mcpServers: { crm: createSdkMcpServer({ name: 'crm', version: '1.0.0', tools, alwaysLoad: true }) }, allowedTools: ['mcp__crm__*'] } : {}),
        ...(req.schema ? { outputFormat: { type: 'json_schema' as const, schema: z.toJSONSchema(req.schema, { target: 'draft-7' }) as Record<string, unknown> } } : {}),
      },
    })) {
      if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && m.event.delta.type === 'text_delta') req.onText?.(m.event.delta.text)
      else if (m.type === 'rate_limit_event' && m.rate_limit_info.status === 'rejected') limit = m.rate_limit_info
      else if (m.type === 'assistant' && m.error) reason = m.error
      else if (m.type === 'result') result = m
    }
  } catch (err) {
    // It exits with an error code after reporting a failed result. The result says more.
    if (!result) throw reason || limit ? signinProblem(reason, limit) ?? err : err
  }
  if (!result) throw new Error('Claude stopped without an answer')
  const u = result.usage
  Object.assign(req.usage, { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, usd: result.total_cost_usd })
  if (result.subtype === 'error_max_turns') return { text: '', outOfTurns: true }
  if (result.subtype !== 'success' || result.is_error) {
    const said = result.subtype === 'success' ? result.result : result.errors.join('. ')
    throw signinProblem(reason, limit) ?? (NO_NETWORK.test(said) ? offline() : new Error(said || 'Claude could not finish'))
  }
  return { text: result.result, data: result.structured_output }
}
const NO_NETWORK = /unable to connect|connection error|fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i
function signinProblem(reason: string | undefined, limit: SDKRateLimitInfo | undefined) {
  const until = limit?.resetsAt ? limit.resetsAt * 1000 : null
  if (reason === 'billing_error') return new ClaudeProblem('credits', 'Your Claude plan is out of usage credits. Add some at claude.ai, or connect with an API key.')
  if (limit || reason === 'rate_limit') return new ClaudeProblem('plan_limit', "You have reached your Claude plan's limit for now.", until)
  if (reason === 'overloaded') return busy()
  if (reason && ['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required'].includes(reason)) return signedOut()
  return null
}
const signedOut = () => new ClaudeProblem('signin', 'Your Claude sign-in on this computer has ended. Reconnect it in Settings.')
const notInstalled = () => new ClaudeProblem('signin', 'Claude Code is not on this computer any more. Get it at code.claude.com, then reconnect Claude in Settings.')
const busy = () => new ClaudeProblem('overloaded', 'Claude is very busy right now. Try again in a minute.')

/** Asks Claude Code who is signed in, without using any tokens. Null when it did not say. */
export async function signedIn(): Promise<ClaudeSignIn | null> {
  const program = await claudeCode().catch(() => null)
  if (program === null) return 'missing'
  const stop = AbortSignal.timeout(20_000)
  const idle = async function* () { await new Promise(resolve => stop.addEventListener('abort', resolve, { once: true })) }
  const session = query({ prompt: idle(), options: { ...lockedDown(stop), pathToClaudeCodeExecutable: program } })
  // Outside the app it always answers, because it comes with `npm install`. Signing in takes one that a terminal knows.
  try { const who: AccountInfo = await session.accountInfo(); return who.email ? 'here' : await findClaudeCode() ? 'out' : 'missing' } catch { return null } finally { session.close() }
}

// ---- API key ----

export const viaKey = (apiKey: string): Driver => async req => {
  // Set outright, because the client would otherwise pick these up from the terminal the CRM was started in.
  const client = new Anthropic({ apiKey, authToken: null, baseURL: 'https://api.anthropic.com', timeout: 60_000, maxRetries: 2 })
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: contentOf(req) }]
  try {
    for (let turn = 0; turn < req.maxTurns; turn++) {
      if (turn) req.goOn?.()
      const stream = client.messages.stream({
        model: MODELS[req.model], max_tokens: roomFor(req.effort, 16_000), messages, cache_control: { type: 'ephemeral' },
        system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
        output_config: { effort: req.effort, ...(req.schema ? { format: zodOutputFormat(req.schema) } : {}) },
        ...(req.tools?.length ? { tools: req.tools.map(t => ({ name: t.name, description: t.description, input_schema: leanSchema(t.input) as Anthropic.Tool.InputSchema })) } : {}),
      }, { signal: req.signal })
      if (req.onText) stream.on('text', req.onText)
      const reply = await stream.finalMessage()
      const used = { input: reply.usage.input_tokens, output: reply.usage.output_tokens, cacheRead: reply.usage.cache_read_input_tokens ?? 0, cacheWrite: reply.usage.cache_creation_input_tokens ?? 0 }
      req.usage.input += used.input
      req.usage.output += used.output
      req.usage.cacheRead += used.cacheRead
      req.usage.cacheWrite += used.cacheWrite
      req.usage.usd = (req.usage.usd ?? 0) + price(req.model, used)
      messages.push({ role: 'assistant', content: reply.content })
      if (reply.stop_reason === 'pause_turn') continue
      if (reply.stop_reason === 'refusal') throw new Error('Claude declined to answer that')
      // Half an answer must not pass for a whole one.
      if (reply.stop_reason === 'max_tokens' || reply.stop_reason === 'model_context_window_exceeded') throw new Error('Claude ran out of room before it finished')
      if (reply.stop_reason !== 'tool_use') {
        const text = reply.content.filter(b => b.type === 'text').map(b => b.text).join('')
        return { text, data: req.schema && reply.stop_reason === 'end_turn' ? parseJson(text) : undefined }
      }
      const results = await Promise.all(reply.content.filter(b => b.type === 'tool_use').map(async (b): Promise<Anthropic.ToolResultBlockParam> => {
        const r = await req.tools!.find(t => t.name === b.name)?.run(b.input) ?? { text: 'There is no such tool', failed: true }
        return { type: 'tool_result', tool_use_id: b.id, content: r.text, is_error: r.failed }
      }))
      messages.push({ role: 'user', content: results })
    }
    return { text: '', outOfTurns: true }
  } catch (err) { throw keyProblem(err) ?? err }
}
export const parseJson = (text: string) => { try { return JSON.parse(text) } catch { return undefined } }
/** The spend caps of an account start anew with the month, in UTC. */
const nextMonth = () => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) }
export function keyProblem(err: unknown) {
  if (err instanceof Anthropic.APIUserAbortError) return null
  if (err instanceof Anthropic.APIConnectionError) return offline()
  if (!(err instanceof Anthropic.APIError)) return null
  // An error in the middle of an answer has no status, only a type.
  const { status, type } = err
  if (err.errorCode === 'enforced_spend_limit_reached') return new ClaudeProblem('plan_limit', 'Your Anthropic account has reached its spend cap for this month. You can ask for a higher one in the Claude Console.', nextMonth())
  if (/^You have reached your specified (workspace )?API usage limits/i.test(err.apiMessage ?? '')) return new ClaudeProblem('plan_limit', 'You have reached the spend limit you set in the Claude Console. Raise it there to carry on before next month.', nextMonth())
  if (status === 413) return new AppError('That is too much to look at in one go. Add fewer or smaller files.', { code: 'too_big' })
  if (status === 401 || status === 403) return new ClaudeProblem('key', 'Anthropic did not accept the API key. Paste a new one in Settings.')
  if (status === 402 || /credit balance/i.test(err.message)) return new ClaudeProblem('credits', 'Your Anthropic account is out of credits. Add some in the Claude Console under Billing.')
  if (status === 429 || type === 'rate_limit_error') { const wait = Number(err.headers?.get('retry-after')); return new ClaudeProblem('plan_limit', "You have reached your Anthropic account's limit for now.", wait ? Date.now() + wait * 1000 : null) }
  if ((status && status >= 500) || type === 'overloaded_error' || type === 'api_error' || type === 'timeout_error') return busy()
  return null
}
export const offline = () => new ClaudeProblem('offline', 'Claude could not be reached. Check the internet connection on this computer.')
