import fs from 'node:fs'
import path from 'node:path'
import { EFFORTS, plainName, type CompanyKey, type ModelTier } from '../../shared/models.ts'
import { DATA_DIR } from '../lib/paths.ts'
import type { Access } from './providers/drive.ts'
import type { Price, Spec } from './providers/talk.ts'
import { getJson, type Json } from './providers/wire.ts'

/**
 * Which models there are. The company's own list says what exists and, where it does, what each can do and costs. The well-known ones
 * below fill in what the lists leave out. Prices are from the companies' own pages on this day, in US dollars per million tokens.
 */
export const PRICES_FROM = '2026-12-24'

type Known = Omit<Spec, 'company' | 'can' | 'context'> & { tier: ModelTier | null; context: number; can?: Partial<Spec['can']>; /** Only here for its price. It is found by searching. */ quiet?: true }
const M = 1_048_576
const GPT_EFFORTS = [...EFFORTS]
const gpt = (id: string, name: string, tier: ModelTier | null, input: number, read: number, output: number): Known => ({ id, name, tier, context: 1_050_000, can: { pictures: true, pdf: true }, efforts: GPT_EFFORTS, price: { input, output, read, write: input * 1.25, over: { tokens: 272_000, input: 2, output: 1.5 }, rush: 2 } })
const gemini = (id: string, name: string, tier: ModelTier | null, input: number, read: number, output: number): Known => ({ id, name, tier, context: M, can: { pictures: true, pdf: true }, efforts: ['low', 'medium', 'high'], price: { input, output, read } })
const grok = (id: string, name: string, tier: ModelTier, input: number, read: number, output: number, context: number): Known => ({ id, name, tier, context, can: { pictures: true }, efforts: ['low', 'medium', 'high'], price: { input, output, read, over: { tokens: 200_000, input: 2, output: 2 } } })
const quiet = (...list: Known[]): Known[] => list.map(m => ({ ...m, quiet: true }))
/** The first of each kind is what the words fast, smart and best stand for. */
export const KNOWN: Record<Exclude<CompanyKey, 'claude' | 'ollama'>, Known[]> = {
  openai: [gpt('gpt-6.2-sol', 'GPT-6.2 Sol', 'smart', 2, 0.1, 10), gpt('gpt-6-luna', 'GPT-6 Luna', 'fast', 0.1, 0.01, 0.5), gpt('gpt-6.3-astra', 'GPT-6.3 Astra', 'best', 8, 0.4, 40), gpt('gpt-6.1-terra', 'GPT-6.1 Terra', 'smart', 1, 0.05, 5),
    ...quiet(gpt('gpt-6.2-astra', 'GPT-6.2 Astra', null, 8, 0.4, 40), gpt('gpt-6-astra', 'GPT-6 Astra', null, 10, 1, 50), gpt('gpt-6.1-sol', 'GPT-6.1 Sol', null, 2, 0.1, 10), gpt('gpt-6-sol', 'GPT-6 Sol', null, 2, 0.2, 10), gpt('gpt-5.6-sol', 'GPT-5.6 Sol', null, 5, 0.5, 30), gpt('gpt-5.6-terra', 'GPT-5.6 Terra', null, 2, 0.2, 12), gpt('gpt-5.6-luna', 'GPT-5.6 Luna', null, 0.2, 0.02, 1.2),
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', tier: null, context: 400_000, can: { pictures: true }, efforts: GPT_EFFORTS, price: { input: 1.75, output: 14, read: 0.175, rush: 2 } })],
  gemini: [gemini('gemini-helium', 'Gemini Helium', 'smart', 1.5, 0.075, 7.5), gemini('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', 'fast', 0.3, 0.03, 2.5), gemini('gemini-4-carbon', 'Gemini 4 Carbon', 'best', 4, 0.2, 20), gemini('gemini-4-neon', 'Gemini 4 Neon', 'best', 3, 0.15, 15),
    // The two Flash models cost half of this until the end of 2026.
    ...quiet(gemini('gemini-4-hydrogen', 'Gemini 4 Hydrogen', null, 1.5, 0.075, 7.5), gemini('gemini-3.8-flash', 'Gemini 3.8 Flash', null, 1.5, 0.15, 7.5), gemini('gemini-3.6-flash', 'Gemini 3.6 Flash', null, 1.5, 0.15, 7.5), gemini('gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite', null, 0.25, 0.025, 1.5))],
  grok: [grok('grok-4.7', 'Grok 4.7', 'smart', 2, 0.5, 6, 500_000), grok('grok-4.3', 'Grok 4.3', 'fast', 1.25, 0.2, 2.5, 1_000_000)],
  openrouter: [
    { id: 'anthropic/claude-sonnet-5.6', name: 'Claude Sonnet 5.6', tier: 'smart', context: 1_000_000, price: { input: 2, output: 10, read: 0.1 } }, { id: 'openai/gpt-6-luna', name: 'GPT-6 Luna', tier: 'fast', context: 1_050_000, price: { input: 0.1, output: 0.5, read: 0.01 } },
    { id: 'anthropic/claude-opus-5.6', name: 'Claude Opus 5.6', tier: 'best', context: 1_000_000, price: { input: 4, output: 20, read: 0.2 } }, { id: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', tier: 'smart', context: 1_050_000, price: { input: 2, output: 10, read: 0.1 } },
    { id: 'google/gemini-helium', name: 'Gemini Helium', tier: 'smart', context: M, price: { input: 1.5, output: 7.5, read: 0.075 } }, { id: 'x-ai/grok-4.7', name: 'Grok 4.7', tier: 'smart', context: 500_000, price: { input: 2, output: 6, read: 0.5 } },
    { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', tier: 'fast', context: M, price: { input: 0.13, output: 0.59 } }, { id: 'mistralai/mistral-large-4-0', name: 'Mistral Large 4', tier: 'smart', context: M, price: { input: 0.7, output: 2.1 } },
    { id: 'z-ai/glm-5.3', name: 'GLM 5.3', tier: 'smart', context: M, price: { input: 0.45, output: 2 } },
  ],
  mistral: [
    { id: 'mistral-5-flash', name: 'Mistral 5 Flash', tier: 'smart', context: M, can: { pictures: true }, price: { input: 0.21, output: 0.6, read: 0.025 } }, { id: 'mistral-5-nano', name: 'Mistral 5 Nano', tier: 'fast', context: M, can: { pictures: true }, price: { input: 0.105, output: 0.3, read: 0.0125 } },
    { id: 'mistral-large-4-0', name: 'Mistral Large 4', tier: 'best', context: M, can: { pictures: true }, efforts: ['low', 'medium', 'high'], price: { input: 0.7, output: 2.1, read: 0.07 } },
    { id: 'mistral-small-2603', name: 'Mistral Small 4', tier: 'fast', context: 262_144, can: { pictures: true }, efforts: ['none', 'high'], price: { input: 0.15, output: 0.6 } },
  ],
  deepseek: [
    { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', tier: 'smart', context: M, can: { pictures: true }, efforts: ['low', 'high', 'max'], price: { input: 0.15, output: 0.6, read: 0.003, peak: true } },
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', tier: 'best', context: M, efforts: ['low', 'high', 'max'], price: { input: 0.66, output: 1.98, read: 0.022, peak: true } },
  ],
  groq: [
    { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B', tier: 'smart', context: 131_072, efforts: ['low', 'medium', 'high'], price: { input: 0.33, output: 0.71 } }, { id: 'openai/gpt-oss-20b', name: 'GPT-OSS 20B', tier: 'fast', context: 131_072, efforts: ['low', 'medium', 'high'], price: { input: 0.17, output: 0.36 } },
    { id: 'qwen/qwen3.8-27b', name: 'Qwen3.8 27B', tier: 'smart', context: 131_072, can: { pictures: true }, pictures: 3, efforts: ['none', 'low', 'medium', 'high'], price: { input: 0.8, output: 4 } },
  ],
  perplexity: [
    { id: 'perplexity/glm-5.3', name: 'GLM 5.3', tier: 'smart', context: 1_000_000, price: { input: 1.4, output: 4.4, read: 0.26 } }, { id: 'perplexity/glm-5.3-flash', name: 'GLM 5.3 Flash', tier: 'fast', context: 1_000_000, price: { input: 0.15, output: 0.5, read: 0.03 } },
    { id: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', tier: 'best', context: 1_000_000, can: { pictures: true }, price: { input: 2, output: 10, read: 0.1, over: { tokens: 272_000, input: 2, output: 1.5 } } }, { id: 'google/gemini-helium', name: 'Gemini Helium', tier: 'smart', context: M, can: { pictures: true }, price: { input: 1.5, output: 7.5, read: 0.075 } },
    { id: 'anthropic/claude-sonnet-5-6', name: 'Claude Sonnet 5.6', tier: 'best', context: 1_000_000, can: { pictures: true }, price: { input: 2, output: 10, read: 0.1 } },
  ],
}

// ---- Their own lists ----

/** What a list says about a model. What is left out, it did not say. */
type Listed = Pick<Spec, 'id'> & Partial<Omit<Spec, 'id' | 'company' | 'can'>> & { can?: Partial<Spec['can']>; /** Other names for the same one. */ also?: string[] }
const has = (list: unknown, what: string) => Array.isArray(list) && list.includes(what)
/** "gpt-6.1-terra-2026-10-01" is the same as "gpt-6.1-terra" on one day. */
const DATED = /-(\d{4}-\d{2}-\d{2}|\d{8}|preview-\d{2}-\d{2})$/
const OTHER_JOBS = /image|realtime|live|audio|transcribe|tts|speech|whisper|embed|moderation|search|cyber|rosalind|chat-latest|instruct|-pro\b|robotics|omni|decision|computer-use|nano-banana|guard|orpheus|ocr|voxtral|classifier/
const CODEX = /codex/
/** The ones Google answers with another model than the one that was asked for. */
const STAND_INS = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-4-argon']
/** USD cents for 100 million tokens. Not a number where there is none, so that it does not look like a model that costs nothing. */
const xai = (n?: number | null) => (n ? n / 10_000 : NaN)
const perToken = (text?: string) => Math.round(Number(text ?? 0) * 1e12) / 1e6

type Get = (path: string, body?: Json) => Promise<Json>
const LISTS: Record<Exclude<CompanyKey, 'claude'>, (get: Get) => Promise<Listed[]>> = {
  openai: async get => {
    const { data, models } = await get('/models')
    // A ChatGPT plan has a list of its own, already without what is not for us.
    if (models) return (models as Json[]).filter(m => m.visibility === 'list' && !OTHER_JOBS.test(m.slug)).map(m => ({ id: m.slug, name: m.display_name, can: { pictures: true, pdf: !CODEX.test(m.slug) }, efforts: (m.supported_reasoning_levels as Json[] | undefined)?.map(l => l.effort) ?? GPT_EFFORTS }))
    return (data as Json[]).filter(m => /^gpt-\d/.test(m.id) && !/^gpt-[1-4]/.test(m.id) && !OTHER_JOBS.test(m.id) && !DATED.test(m.id) && (!m.shutdown_date || CODEX.test(m.id))).sort((a, b) => b.created - a.created).map(m => ({ id: m.id, can: { pictures: true, pdf: !CODEX.test(m.id) }, efforts: GPT_EFFORTS, endsOn: m.shutdown_date ?? null }))
  },
  gemini: async get => ((await get('/models?pageSize=1000')).models as Json[]).map(m => ({ ...m, id: String(m.name).replace('models/', '') } as Json)).filter(m => m.id.startsWith('gemini-') && has(m.supportedGenerationMethods, 'generateContent') && !OTHER_JOBS.test(m.id.replace('-pro', '')) && !DATED.test(m.id) && !/-latest$|-customtools$/.test(m.id) && !STAND_INS.includes(m.id))
    .map(m => ({ id: m.id, name: m.displayName, context: m.inputTokenLimit, can: { pictures: true, pdf: true }, ...(m.thinking !== false && { efforts: ['low', 'medium', 'high'] }) })),
  grok: async get => ((await get('/language-models')).models as Json[]).filter(m => has(m.output_modalities, 'text') && !/multi-agent/.test(m.id)).map(m => ({
    id: m.id, also: m.aliases, can: { pictures: has(m.input_modalities, 'image') }, efforts: m.capabilities?.reasoning_effort,
    price: { input: xai(m.prompt_text_token_price), output: xai(m.completion_text_token_price), read: xai(m.cached_prompt_text_token_price), ...(m.long_context_threshold && { over: { tokens: m.long_context_threshold, input: (m.prompt_text_token_price_long_context || m.prompt_text_token_price) / m.prompt_text_token_price, output: (m.completion_text_token_price_long_context || m.completion_text_token_price) / m.completion_text_token_price } }) },
  })),
  // Only what this account may use, by its own privacy settings. Routers that pick a model by themselves have no price, and no name to hold on to.
  openrouter: async get => ((await get('/models/user')).data as Json[]).filter(m => Number(m.pricing?.prompt) >= 0 && !/^[~]|:(batch|tee)$/.test(m.id) && !m.id.startsWith('openrouter/')).map(m => {
    const over = m.pricing.overrides?.[0], [input, output] = [perToken(m.pricing.prompt), perToken(m.pricing.completion)], can = m.supported_parameters
    return {
      id: m.id, name: String(m.name).replace(/^[^:]+: /, ''), context: m.context_length, endsOn: m.expiration_date ?? null,
      can: { tools: has(can, 'tools'), pictures: has(m.architecture?.input_modalities, 'image'), pdf: has(m.architecture?.input_modalities, 'file') },
      shape: has(can, 'structured_outputs') ? 'schema' as const : has(can, 'response_format') ? 'json' as const : 'words' as const, efforts: has(can, 'reasoning') ? m.reasoning?.supported_efforts ?? [] : [],
      price: { input, output, ...(m.pricing.input_cache_read && { read: perToken(m.pricing.input_cache_read) }), ...(m.pricing.input_cache_write && { write: perToken(m.pricing.input_cache_write) }), ...(over && input && output && { over: { tokens: over.min_prompt_tokens, input: perToken(over.prompt) / input, output: perToken(over.completion) / output } }) },
    }
  }),
  mistral: async get => { const all = await get('/models'); return ((Array.isArray(all) ? all : all.data) as Json[]).filter(m => m.capabilities?.completion_chat && !m.archived && !OTHER_JOBS.test(m.id)).map(m => ({ id: m.id, also: m.aliases, context: m.max_context_length, can: { tools: !!m.capabilities.function_calling, pictures: !!m.capabilities.vision }, endsOn: m.deprecation?.slice(0, 10) ?? null })) },
  deepseek: async get => ((await get('/models')).data as Json[]).map(m => ({ id: m.id, name: m.name?.replace(/^DeepSeek-/, 'DeepSeek ').replaceAll('-', ' '), context: m.context_window, can: { pictures: has(m.input_modalities, 'image') }, efforts: m.effort?.supported_levels })),
  groq: async get => ((await get('/models')).data as Json[]).filter(m => m.active !== false && !OTHER_JOBS.test(m.id) && !/compound|allam/.test(m.id)).map(m => ({ id: m.id, context: m.context_window })),
  perplexity: async get => ((await get('/models')).data as Json[]).filter(m => m.pricing?.input > 0 && !/seed(ream|ance)|image|banana|video/.test(m.id)).map(m => ({ id: m.id, can: { pictures: /^(anthropic|openai|google)\//.test(m.id) }, price: { input: m.pricing.input, output: m.pricing.output, read: m.pricing.cache_read, write: m.pricing.cache_write } })),
  // Models of Ollama's cloud can be in the same list, and with those what you ask would leave this computer.
  ollama: async get => Promise.all(((await get('/api/tags')).models as Json[]).filter(m => !m.remote_host && !m.remote_model && !/[:-]cloud$/.test(m.name)).slice(0, 60).map(async m => {
    const about = await get('/api/show', { model: m.name }), context = Object.entries(about.model_info as Json ?? {}).find(([k]) => k.endsWith('.context_length'))?.[1] as number | undefined
    return { id: m.name, name: m.name.replace(/:latest$/, ''), context, can: { tools: has(about.capabilities, 'tools'), pictures: has(about.capabilities, 'vision') }, efforts: about.thinking?.values, price: { input: 0, output: 0 }, skip: !has(about.capabilities, 'completion') }
  })).then(all => all.filter(m => !m.skip).map(({ skip: _, ...m }) => m)),
}

/** Only a price that is one. What is left out or makes no sense is not known, which is something else than free. */
function priceIn(p?: Price | null): Price | null {
  const ok = (n?: number) => typeof n === 'number' && Number.isFinite(n) && n >= 0
  if (!p || !ok(p.input) || !ok(p.output)) return null
  return { input: p.input, output: p.output, ...(ok(p.read) && { read: p.read }), ...(ok(p.write) && { write: p.write }), ...(p.over && Object.values(p.over).every(ok) && { over: p.over }), ...(p.peak && { peak: true }) }
}
function whole(company: CompanyKey, m: Listed | Known, known?: Known): Spec {
  const price = priceIn(m.price) ?? known?.price ?? null
  return {
    company, id: m.id, name: known?.name ?? m.name ?? plainName(`${company}/${m.id}`), price, context: m.context ?? known?.context ?? null, endsOn: m.endsOn ?? null,
    can: { tools: true, pictures: false, pdf: false, ...known?.can, ...m.can }, efforts: m.efforts ?? known?.efforts, pictures: known?.pictures,
    shape: m.shape ?? (company === 'deepseek' ? 'json' : company === 'groq' && !known ? 'json' : 'schema'),
  }
}
/** The same model under several names is one, the well-known name first. */
function merge(company: Exclude<CompanyKey, 'claude'>, listed: Listed[]): Spec[] {
  const known = company === 'ollama' ? [] : KNOWN[company], names = (m: Listed) => [m.id, ...m.also ?? []], done = new Set<string>(), out: Spec[] = []
  for (const k of known) {
    const m = listed.find(x => x.id === k.id) ?? listed.find(x => names(x).includes(k.id))
    if (m) { out.push(whole(company, { ...m, id: k.id }, k)); for (const n of names(m)) done.add(n) }
  }
  for (const m of listed) if (!names(m).some(n => done.has(n))) { out.push(whole(company, m)); for (const n of names(m)) done.add(n) }
  return out
}

// ---- Kept on this computer ----

type Kept = Record<string, { at: number; models: Spec[] }>
const FILE = path.join(DATA_DIR, 'ai-models.json')
let kept: Kept | null = null
const read = (): Kept => { if (!kept) try { kept = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Kept } catch { kept = {} } return kept! }
const write = (all: Kept) => { kept = all; fs.writeFileSync(FILE, JSON.stringify(all)) }
export const forgetList = (company: CompanyKey) => { const { [company]: _, ...others } = read(); write(others) }

/** Asks the company for its list. Throws what it says, so the key is checked by this too. */
export async function readList(company: Exclude<CompanyKey, 'claude'>, { base, headers }: Access): Promise<Spec[]> {
  return merge(company, await LISTS[company]((path, body) => getJson(base + path, headers, body)))
}
export const keepList = (company: CompanyKey, models: Spec[]) => write({ ...read(), [company]: { at: Date.now(), models } })
export const listedAt = (company: CompanyKey) => read()[company]?.at ?? null
/** Until its list was read, the well-known ones. */
export const specsOf = (company: Exclude<CompanyKey, 'claude'>): Spec[] => read()[company]?.models ?? (company === 'ollama' ? [] : KNOWN[company].map(k => whole(company, k, k)))
export const tierOf = (company: CompanyKey, id: string): ModelTier | null => (company === 'claude' || company === 'ollama' ? null : KNOWN[company].find(k => k.id === id)?.tier ?? null)

/** What the words fast, smart and best stand for at a company, as far as this account has it. */
export function pick(company: Exclude<CompanyKey, 'claude'>, tier: ModelTier): Spec | null {
  const all = specsOf(company).filter(m => !m.endsOn || m.endsOn > new Date().toISOString().slice(0, 10)), able = all.filter(m => m.can.tools), from = able.length ? able : all
  const order: ModelTier[] = tier === 'fast' ? ['fast', 'smart', 'best'] : tier === 'smart' ? ['smart', 'best', 'fast'] : ['best', 'smart', 'fast']
  for (const t of order) { const found = from.find(m => tierOf(company, m.id) === t); if (found) return found }
  return from[0] ?? null
}
/**
 * One model, ready to be used. A price nobody knows yet counts as much as the dearest model there that has one, so a monthly limit
 * stops too early rather than never.
 */
export function specOf(company: Exclude<CompanyKey, 'claude'>, id: string): Spec | null {
  const all = specsOf(company), m = all.find(x => x.id === id)
  return m ? { ...m, price: m.price ?? dearest(company) } : null
}
export const dearest = (company: Exclude<CompanyKey, 'claude'>): Price | null => [...specsOf(company), ...(company === 'ollama' ? [] : KNOWN[company])].flatMap(m => m.price ?? []).sort((a, b) => b.input + b.output - a.input - a.output)[0] ?? null
