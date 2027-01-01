import { effortOf, readArgs, roomFor, type Format, type Part } from './talk.ts'
import { CutOff, SaidNo, type Json } from './wire.ts'

/** The Interactions API of Gemini. What the model says comes as steps, and all of them go back exactly as they came. */
const content = (p: Part): Json => ('text' in p ? { type: 'text', text: p.text } : 'image' in p ? { type: 'image', mime_type: p.image.mime, data: p.image.data } : { type: 'document', mime_type: 'application/pdf', data: p.pdf.data })

export const interactions: Format = s => {
  const input: Json[] = [{ type: 'user_input', content: s.parts.map(content) }], thinking_level = effortOf(s)
  return {
    async next() {
      const steps: Json[] = [], args: string[] = []
      let end: Json | undefined
      for await (const e of s.send('/interactions', {
        model: s.model.id, system_instruction: s.system, input, store: false, stream: true, generation_config: { max_output_tokens: roomFor(s.effort, 32_000), ...(thinking_level && { thinking_level }) },
        ...(s.tools.length && { tools: s.tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters })) }),
        ...(s.shape && { response_format: { type: 'text', mime_type: 'application/json', schema: s.shape.schema } }),
      })) {
        const step = steps[e.index]
        if (e.event_type === 'step.start') steps[e.index] = structuredClone(e.step)
        else if (e.event_type === 'interaction.completed') end = e.interaction
        else if (e.event_type !== 'step.delta' || !step) continue
        else if (e.delta.type === 'text') {
          const last = (step.content ??= []).at(-1)
          if (last?.type === 'text') last.text += e.delta.text; else step.content.push({ type: 'text', text: e.delta.text })
          if (step.type === 'model_output') s.onText?.(e.delta.text)
        } else if (e.delta.type === 'arguments_delta') args[e.index] = (args[e.index] ?? '') + e.delta.arguments
        else if (e.delta.type === 'thought_signature') step.signature = e.delta.signature
        else if (e.delta.type === 'thought_summary') (step.summary ??= []).push(e.delta.content)
      }
      if (!end) throw new CutOff()
      if (end.status === 'failed') throw new SaidNo(200, { error: end.error })
      const broken = new Set<Json>(), u = end.usage ?? {}, cacheRead = u.total_cached_tokens ?? 0
      steps.forEach((step, i) => { if (step.type !== 'function_call' || args[i] === undefined) return; const read = readArgs(args[i]); if (read && typeof read === 'object') step.arguments = read; else broken.add(step) })
      const all = steps.filter(Boolean)
      input.push(...all)
      return {
        text: all.filter(x => x.type === 'model_output').flatMap(x => x.content ?? []).map(c => c.text ?? '').join(''),
        calls: all.filter(x => x.type === 'function_call').map(x => ({ id: x.id, name: x.name, args: broken.has(x) ? undefined : x.arguments ?? {} })),
        // Thinking is counted on its own and costs as much as what is said.
        used: { input: (u.total_input_tokens ?? 0) + (u.total_tool_use_tokens ?? 0) - cacheRead, output: (u.total_output_tokens ?? 0) + (u.total_thought_tokens ?? 0), cacheRead, cacheWrite: 0 },
        end: end.status === 'incomplete' ? 'length' : 'done',
      }
    },
    results: list => { input.push(...list.map(({ call, text, failed }) => ({ type: 'function_result', call_id: call.id, name: call.name, result: [{ type: 'text', text: text || 'Done' }], is_error: !!failed }))) },
    say: text => { input.push({ type: 'user_input', content: [{ type: 'text', text }] }) },
  }
}
