import type { CompanyKey, Effort } from '../../../shared/models.ts'
import type { ModelFile, ModelRequest } from '../models.ts'
import type { Shape, Tool } from './schema.ts'
import type { Json } from './wire.ts'

/** US dollars per million tokens. `over`: a prompt longer than this costs `times` as much, all of it. `peak`: twice as much in the busy hours. */
export type Price = { input: number; output: number; read?: number; write?: number; over?: { tokens: number; input: number; output: number }; peak?: boolean; rush?: number }
/** Everything the CRM has to know about one model to use it. */
export type Spec = {
  company: CompanyKey
  /** What the company calls it. */
  id: string
  name: string
  can: { tools: boolean; pictures: boolean; pdf: boolean }
  context: number | null
  price: Price | null
  /** How hard it can be told to think, in the company's own words. Nothing: it is not told. */
  efforts?: (string | boolean)[]
  /** How it is held to the shape of an answer. */
  shape?: 'schema' | 'json' | 'words'
  /** At most this many pictures at a time. */
  pictures?: number
  endsOn?: string | null
}

export type Call = { id: string; name: string; /** Undefined when what came was not JSON. */ args: unknown }
export type Used = { input: number; output: number; cacheRead: number; cacheWrite: number; rushed?: boolean; /** When the company says itself what it cost. */ usd?: number }
export type Turn = { text: string; calls: Call[]; used: Used; end: 'done' | 'length' | 'refused' }
export type Part = { text: string } | { image: ModelFile } | { pdf: ModelFile }
export type Setup = {
  model: Spec
  system: string
  parts: Part[]
  tools: Tool[]
  shape: Shape | null
  effort: ModelRequest['effort'] | null
  rush: boolean
  send: (path: string, body: Json) => AsyncGenerator<Json>
  onText?: (delta: string) => void
}
/** One conversation in the words of one company. It keeps everything that was said, the thinking too, exactly as it came. */
export type Talk = {
  next: () => Promise<Turn>
  results: (list: { call: Call; text: string; failed?: boolean }[]) => void
  /** Something the CRM says in between, as the owner. */
  say: (text: string) => void
}
export type Format = (setup: Setup) => Talk

/** Some models think aloud at the start of the answer itself, between two tags. That is for nobody to read, and must never end up in a message. */
export const withoutThinking = (text: string) => text.replace(/^\s*<think>[\s\S]*?(<\/think>\s*|$)/, '')
/** The same while it is being written. Holds back only what could still be the first tag, and what stands between the two. */
export function hideThinking(say: (delta: string) => void) {
  let start: string | null = ''
  return (delta: string) => {
    if (start === null) return say(delta)
    start += delta
    if ('<think>'.startsWith(start.trimStart()) || (/^\s*<think>/.test(start) && !/<\/think>\s*\S/.test(start))) return
    const rest = withoutThinking(start)
    start = null
    say(rest)
  }
}

export const dataUrl = (f: ModelFile) => `data:${f.mime};base64,${f.data}`
export const readArgs = (text: unknown): unknown => { if (typeof text !== 'string') return text ?? {}; if (!text.trim()) return {}; try { return JSON.parse(text) } catch { return undefined } }
/** Only some of them have a place to say that something went wrong. */
export const outcome = (r: { text: string; failed?: boolean }) => (r.failed ? `This did not work: ${r.text}` : r.text) || 'Done'
/** The closest thing the model knows to thinking little, or more. */
const CLOSEST: Record<Effort, (string | boolean)[]> = { low: ['low', 'minimal', 'none', false], medium: ['medium', 'high', true], high: ['high', true], xhigh: ['xhigh', 'max', 'high', true] }
export function effortOf({ model, effort }: Setup): string | boolean | undefined {
  if (!effort || !model.efforts?.length) return undefined
  return CLOSEST[effort].find(e => model.efforts!.includes(e))
}
export const roomFor = (effort: Effort | null, usual: number) => (effort === 'high' || effort === 'xhigh' ? 64_000 : usual)
