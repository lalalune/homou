import { createHash } from 'node:crypto'
import { dataUrl, effortOf, outcome, readArgs, roomFor, type Format, type Part } from './talk.ts'
import { CutOff, type Json } from './wire.ts'

/** The Responses API of OpenAI, which xAI speaks too. Nothing is stored over there, so every question brings along all that was said. */
const content = (p: Part): Json => ('text' in p ? { type: 'input_text', text: p.text }
  : 'image' in p ? { type: 'input_image', image_url: dataUrl(p.image), detail: 'auto' }
  : { type: 'input_file', filename: p.pdf.name, file_data: dataUrl(p.pdf) })

/** On a ChatGPT plan the tools come in a group, and how long an answer may get is not for us to say. */
export const forPlan = ({ max_output_tokens: _, service_tier: _tier, tools, input, ...body }: Json): Json => ({
  ...body, input: (input as Json[]).map(i => (i.type === 'function_call_output' ? { ...i, namespace: 'crm' } : i)),
  ...(tools && { tools: [{ type: 'namespace', name: 'crm', description: 'Look things up and change things in the CRM.', tools }] }),
})

export const responses: Format = s => {
  const input: Json[] = [{ role: 'user', content: s.parts.map(content) }], effort = effortOf(s)
  // The same instructions go to the same place, where they are remembered and cost less.
  const key = createHash('sha256').update(s.system).digest('hex').slice(0, 32)
  return {
    async next() {
      const items: Json[] = []
      let end: Json | undefined
      for await (const e of s.send('/responses', {
        model: s.model.id, instructions: s.system, input, store: false, stream: true, include: ['reasoning.encrypted_content'], prompt_cache_key: key, max_output_tokens: roomFor(s.effort, 32_000),
        ...(effort && { reasoning: { effort } }),
        ...(s.rush && { service_tier: 'priority' }),
        ...(s.tools.length && { tools: s.tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })) }),
        ...(s.shape && { text: { format: { type: 'json_schema', name: 'answer', schema: s.shape.schema, strict: s.shape.strict } } }),
      })) {
        if (e.type === 'response.output_text.delta') s.onText?.(e.delta)
        else if (e.type === 'response.output_item.done') items[e.output_index ?? items.length] = e.item
        else if (e.type === 'response.completed' || e.type === 'response.incomplete') end = e.response
      }
      if (!end) throw new CutOff()
      const output = items.length ? items.filter(Boolean) : end.output ?? [], u = end.usage ?? {}, cacheRead = u.input_tokens_details?.cached_tokens ?? 0, cacheWrite = u.input_tokens_details?.cache_write_tokens ?? 0
      input.push(...output)
      const said = output.filter((i: Json) => i.type === 'message'), last = said.filter((i: Json) => i.phase !== 'commentary'), pieces = (last.length ? last : said).flatMap((i: Json) => i.content ?? [])
      return {
        text: pieces.filter((c: Json) => c.type === 'output_text').map((c: Json) => c.text).join(''),
        calls: output.filter((i: Json) => i.type === 'function_call').map((i: Json) => ({ id: i.call_id, name: i.name, args: readArgs(i.arguments) })),
        used: { input: (u.input_tokens ?? 0) - cacheRead - cacheWrite, output: u.output_tokens ?? 0, cacheRead, cacheWrite, rushed: s.rush && end.service_tier !== 'default', ...(u.cost_in_usd_ticks != null && { usd: u.cost_in_usd_ticks / 1e10 }) },
        end: end.incomplete_details?.reason === 'content_filter' || pieces.some((c: Json) => c.type === 'refusal') ? 'refused' : end.status === 'incomplete' ? 'length' : 'done',
      }
    },
    results: list => { input.push(...list.map(r => ({ type: 'function_call_output', call_id: r.call.id, output: outcome(r) }))) },
    say: text => { input.push({ role: 'user', content: [{ type: 'input_text', text }] }) },
  }
}
