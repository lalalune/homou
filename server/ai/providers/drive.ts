import { extractText } from 'unpdf'
import { COMPANY, NO_GIFS } from '../../../shared/models.ts'
import { AppError } from '../../lib/errors.ts'
import type { Driver, ModelFile } from '../models.ts'
import { fence } from '../voice.ts'
import { chat } from './chat.ts'
import { interactions } from './interactions.ts'
import { ollama } from './ollama.ts'
import { explain, detailsOf, misunderstood, slipped, worthAgain } from './problems.ts'
import { forPlan, responses } from './responses.ts'
import { inWords, readJson, shapeOf, toolsFor } from './schema.ts'
import { hideThinking, withoutThinking, type Call, type Format, type Part, type Price, type Setup, type Spec, type Talk, type Turn, type Used } from './talk.ts'
import { stream } from './wire.ts'

/** Where a company answers and what it is told about who asks. */
export type Access = { base: string; headers: Record<string, string>; /** Paid with the plan of a ChatGPT sign-in, which has rules of its own. */ plan?: boolean }

const formatOf = ({ company }: Spec): Format => (company === 'openai' || company === 'grok' ? responses : company === 'gemini' ? interactions : company === 'ollama' ? ollama : chat)

// ---- What it costs ----

/** DeepSeek takes twice as much on working days in China. Its holidays are not known here, so on those it counts a little too much. */
const busyHours = (d = new Date()) => d.getUTCDay() % 6 !== 0 && ((d.getUTCHours() >= 1 && d.getUTCHours() < 4) || (d.getUTCHours() >= 6 && d.getUTCHours() < 10))
export function costOf({ input, output, read = input, write = input, over, peak, rush = 1 }: Price, u: Used): number {
  const long = !!over && u.input + u.cacheRead + u.cacheWrite > over.tokens, goesIn = u.input * input + u.cacheRead * read + u.cacheWrite * write
  return (goesIn * (long ? over.input : 1) + u.output * output * (long ? over.output : 1)) * (peak && busyHours() ? 2 : 1) * (u.rushed ? rush : 1) / 1e6
}

// ---- Files ----

/** What fits in one question, before it is encoded. */
const MOST_BYTES: Partial<Record<Spec['company'], number>> = { openai: 36e6, deepseek: 34e6, groq: 14e6 }
/** Null: it can look at it. */
export const cannotSee = (m: Spec, f: Pick<ModelFile, 'kind' | 'mime'>): string | null => (f.kind === 'pdf' ? null : !m.can.pictures ? `${m.name} cannot look at pictures` : f.mime === 'image/gif' && NO_GIFS.includes(m.company) ? `${m.name} cannot look at GIF pictures. Save it as PNG or JPG first` : null)
/** Files first and each with its name. What the model cannot look at itself comes as the words in it, or it is told that there is something it cannot see. */
async function partsOf(m: Spec, files: ModelFile[], prompt: string): Promise<Part[]> {
  const parts: Part[] = []
  let bytes = 0, pictures = 0
  for (const f of files) {
    const name = `File: ${f.name.replace(/[\r\n<>]/g, ' ')}`, size = f.data.length * 0.75, fits = bytes + size <= (MOST_BYTES[m.company] ?? Infinity)
    if (f.kind === 'pdf' && !(m.can.pdf && fits)) {
      const text = await extractText(new Uint8Array(Buffer.from(f.data, 'base64')), { mergePages: true }).then(x => x.text.trim(), () => '')
      parts.push({ text: text ? `${name}\nThe words in it:\n${fence(f.name, text, 160_000)}` : `${name}\n(There are no words in it that can be read. It may be a scan, and you cannot see it.)` })
    } else if (f.kind === 'image' && (cannotSee(m, f) || !fits || pictures >= (m.pictures ?? Infinity))) parts.push({ text: `${name}\n(A picture that you cannot see. Say so when it matters.)` })
    else { bytes += size; if (f.kind === 'image') pictures++; parts.push({ text: name }, f.kind === 'pdf' ? { pdf: f } : { image: f }) }
  }
  return [...parts, { text: prompt }]
}

// ---- One question, from start to end ----

/** Models that only understood the question without the finer points, until the CRM is started again. */
const simple = new Set<string>()
/** What a stopped answer cost is never said. About four letters make a token. */
const guess = (letters: number) => Math.ceil(letters / 4)

/** Any company but Claude, behind the same shape as Claude. The model's tools run here one turn after the other, and nothing runs that `run` does not allow. */
export const viaCompany = (model: Spec, access: () => Promise<Access>): Driver => async req => {
  const { company, name } = model, key = `${company}/${model.id}`, who = COMPANY[company].name
  const parts = await partsOf(model, req.files ?? [], req.prompt), tools = model.can.tools ? toolsFor(company, req.tools) : [], shape = req.schema ? shapeOf(company, req.schema) : null
  const rush = !!req.rush && !!model.price?.rush
  let asked = 0, heard = 0, sent = false, open = false, onPlan = false, say = (_: string) => {}
  const add = (u: Used) => {
    req.usage.input += u.input; req.usage.output += u.output; req.usage.cacheRead += u.cacheRead; req.usage.cacheWrite += u.cacheWrite
    // Without a price it counts as much as the dearest one there, so the monthly limit still holds. The catalog sees to that.
    req.usage.usd = (req.usage.usd ?? 0) + (u.usd ?? (model.price ? costOf(model.price, u) : 0))
  }
  const addGuess = (more = 0) => add({ input: guess(asked), output: guess(heard + more), cacheRead: 0, cacheWrite: 0, rushed: rush && !onPlan })
  const begin = (): Talk => {
    const basic = simple.has(key), told = shape && (basic || model.shape === 'json' || model.shape === 'words')
    const setup: Setup = {
      model, parts, tools, effort: basic ? null : req.effort ?? 'low', rush: rush && !basic, system: told ? `${req.system}\n\n${inWords(shape)}` : req.system, shape: shape && !basic && model.shape !== 'words' ? shape : null,
      onText: delta => { heard += delta.length; say(delta) },
      async *send(path, body) {
        asked = JSON.stringify(body, (k, v) => (['image_url', 'file_data', 'data', 'images'].includes(k) ? undefined : v)).length
        heard = 0
        say = hideThinking(delta => req.onText?.(delta))
        const { base, headers, plan } = await access()
        onPlan = !!plan
        sent = true
        for await (const e of stream({ url: base + path, headers, body: plan ? forPlan(body) : body, signal: req.signal, again: err => worthAgain(company, err), ...(company === 'ollama' && { silence: 300_000 }) })) { open = true; yield e }
      },
    }
    return formatOf(model)(setup)
  }
  /** A use of a tool that went wrong over there gets another try, as long as nobody has read anything of that answer. Nothing has run by then. */
  const next = async (talk: Talk): Promise<Turn> => {
    for (let tries = 0; ; tries++) try { return await talk.next() } catch (err) {
      if (tries >= 2 || !open || heard || req.signal.aborted || !slipped(err)) throw err
      addGuess()
      open = false
    }
  }
  try {
    let talk = begin(), repaired = false
    for (let turn = 0; turn < req.maxTurns; turn++) {
      // One long run could use up far more than the month allows, so it is looked at every time.
      if (turn) req.goOn?.()
      let t
      try { t = await next(talk) } catch (err) {
        if (turn || simple.has(key) || !misunderstood(company, err)) throw err
        // New models come with rules of their own. Most of them answer once the question is put as simply as it goes.
        console.error(`[${who}] ${name} did not take the question, so it is asked more simply: ${detailsOf(err)}`)
        simple.add(key)
        talk = begin()
        try { t = await next(talk) } catch (again) { simple.delete(key); throw again }
      }
      open = sent = false
      // Some leave out how much was used now and then. For nothing it was not.
      if (t.used.input || t.used.output || t.used.cacheRead) add(t.used); else addGuess(JSON.stringify(t.calls).length)
      if (t.end === 'refused') throw new AppError(`${who} declined to answer that.`, { status: 502, code: 'ai_refused' })
      // Half an answer must not pass for a whole one, and half a use of a tool must not run.
      if (t.end === 'length') throw new AppError(`${who} ran out of room before it finished. Ask for something shorter.`, { status: 502, code: 'ai_failed' })
      if (t.calls.length) {
        const results = await Promise.all(t.calls.map(async (call: Call) => {
          const tool = tools.find(x => x.name === call.name)
          return { call, ...(!tool ? { text: 'There is no such tool', failed: true } : call.args === undefined ? { text: 'What you gave it is not valid JSON. Try again.', failed: true } : await tool.run(call.args)) }
        }))
        talk.results(results)
        continue
      }
      const text = withoutThinking(t.text)
      if (!req.schema) return { text }
      const data = readJson(text), fits = req.schema.safeParse(data)
      if (fits.success || repaired) return { text, data, repaired }
      repaired = true
      talk.say(`That does not fit. ${data === undefined ? 'It is not one whole JSON object.' : fits.error.issues.slice(0, 8).map(i => `${i.path.join('.') || 'answer'}: ${i.message}`).join('. ')}\nGive the whole answer again, corrected, as one JSON object and nothing else.`)
    }
    return { text: '', outOfTurns: true }
  } catch (err) {
    // Stopped while it was still thinking also counts. A plain no does not.
    if (open || (sent && req.signal.aborted)) addGuess()
    if (req.signal.aborted) throw err
    const why = explain(company, err, name, onPlan)
    if (why) throw why
    throw new Error(`${who}: ${detailsOf(err)}`)
  }
}
