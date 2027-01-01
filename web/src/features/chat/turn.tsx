import { ChevronRight, Pencil, RotateCcw } from 'lucide-react'
import { memo, useEffect, useRef, useState } from 'react'
import TextareaAutosize from 'react-textarea-autosize'
import type { ModelId } from '@shared/models'
import type { AiStep } from '@shared/types'
import { Attachment, AttachmentContent, AttachmentGroup, AttachmentMedia, AttachmentTitle, AttachmentTrigger } from '@/components/ui/attachment'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker'
import { Message, MessageContent, MessageFooter } from '@/components/ui/message'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { ApprovalCard } from '@/features/ai/approval-card'
import { useApproval } from '@/features/ai/data'
import { CopyButton, Markdown } from '@/features/ai/markdown'
import { AiNotice, type AiProblem } from '@/features/ai/notice'
import { allSkipped, groupText, Skipped, Step, stepIcon, type ToolStep } from '@/features/ai/steps'
import { fileUrl, iconOf, kindOf } from '@/features/files/files'
import { cn } from '@/lib/utils'
import { ReadAloud } from './read-aloud'
import type { ChatFile } from './store'

type Go = (href: string) => boolean | void

// ---- The question ----

type QuestionProps = { prompt: string; files: ChatFile[]; onEdit?: (text: string) => void; editing: boolean; setEditing: (on: boolean) => void }
export function Question({ prompt, files, onEdit, editing, setEditing }: QuestionProps) {
  if (editing && onEdit) return <Edit prompt={prompt} onCancel={() => setEditing(false)} onSend={text => { setEditing(false); onEdit(text) }} />
  return (
    <Message align="end">
      <MessageContent className="gap-1">
        {files.length > 0 && <Files files={files} />}
        {prompt && <Bubble variant="muted" align="end" className="max-w-[min(85%,38rem)]"><BubbleContent className="whitespace-pre-wrap [overflow-wrap:anywhere]">{prompt}</BubbleContent></Bubble>}
        <MessageFooter className={cn('-mb-1.5 h-7 gap-0.5 px-0 opacity-0 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100', !prompt && 'hidden')}>
          <CopyButton text={prompt} size="icon-xs" label="Copy question" />
          {onEdit && <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label="Edit question" title="Edit and ask again" onClick={() => setEditing(true)}><Pencil /></Button>}
        </MessageFooter>
      </MessageContent>
    </Message>
  )
}
function Edit({ prompt, onCancel, onSend }: { prompt: string; onCancel: () => void; onSend: (text: string) => void }) {
  const [text, setText] = useState(prompt)
  const send = () => { if (text.trim()) onSend(text.trim()) }
  return (
    <form className="ml-auto max-w-3xl rounded-xl border bg-card shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20" onSubmit={e => { e.preventDefault(); send() }}>
      <TextareaAutosize autoFocus minRows={1} maxRows={12} aria-label="Edit question" value={text} onChange={e => setText(e.target.value)} onFocus={e => e.currentTarget.setSelectionRange(text.length, text.length)}
        onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel() } if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() } }} className="block w-full resize-none bg-transparent px-3 pt-2.5 pb-1 leading-relaxed outline-none" />
      <div className="flex justify-end gap-1.5 p-1.5"><Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button><Button size="sm" disabled={!text.trim()}>Ask again</Button></div>
    </form>
  )
}
function Files({ files }: { files: ChatFile[] }) {
  return (
    <AttachmentGroup className="max-w-full justify-end gap-2 self-end">
      {files.map(f => {
        const Icon = iconOf(f), picture = kindOf(f) === 'image'
        return (
          <Attachment key={f.id} size="sm" className={cn('max-w-56', picture && 'min-w-0')}>
            <AttachmentMedia variant={picture ? 'image' : 'icon'} className={cn(picture && 'w-14 group-data-[size=sm]/attachment:w-14')}>{picture ? <img src={fileUrl(f)} alt={f.name} /> : <Icon />}</AttachmentMedia>
            {!picture && <AttachmentContent><AttachmentTitle title={f.name}>{f.name}</AttachmentTitle></AttachmentContent>}
            <AttachmentTrigger asChild><a href={fileUrl(f)} target="_blank" rel="noreferrer" aria-label={`Open ${f.name}`} title={f.name} /></AttachmentTrigger>
          </Attachment>
        )
      })}
    </AttachmentGroup>
  )
}

// ---- The answer ----

/** Lets the words run in evenly, although they arrive in bursts. What was there from the start is shown as it is. */
function useEven(text: string, writing: boolean) {
  const [shown, setShown] = useState(writing ? 0 : text.length)
  const target = useRef(text.length)
  target.current = text.length
  // A step came in between, so the words begin anew.
  const at = Math.min(shown, text.length), behind = at < text.length, still = matchMedia('(prefers-reduced-motion: reduce)').matches || document.hidden
  useEffect(() => {
    if (!behind) return
    // All of it, whatever is still to come, because the frames that catch up do not run then. Up to here only would leave out the end when more arrives before this is drawn.
    if (still) return setShown(Infinity)
    let frame = 0, last = performance.now()
    const step = (now: number) => {
      const passed = Math.min(64, now - last)
      last = now
      // The further behind, the faster, so it is never more than a moment late.
      setShown(n => { const from = Math.min(n, target.current), next = Math.min(target.current, from + Math.max(1, Math.ceil((target.current - from) * passed / 160))); return next })
      frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [behind, still])
  return behind ? text.slice(0, at) : text
}
function Words({ text, writing, onNavigate, className }: { text: string; writing: boolean; onNavigate: Go; className?: string }) {
  const shown = useEven(text, writing)
  return <Markdown text={shown} writing={writing || shown.length < text.length} onNavigate={onNavigate} className={className} />
}

type Part = { type: 'text'; text: string; at: number } | { type: 'steps'; steps: ToolStep[] } | { type: 'pending'; id: string } | { type: 'decided'; step: ToolStep }
/** What happened, in order. Steps in a row become one line. What needed a yes stands by itself, because that matters. */
function partsOf(steps: AiStep[]): Part[] {
  const out: Part[] = []
  for (const s of steps) {
    const last = out.at(-1)
    if (s.type === 'text') out.push({ type: 'text', text: s.text, at: s.at })
    else if (s.approvalId) out.push(s.status === 'waiting' ? { type: 'pending', id: s.approvalId } : { type: 'decided', step: s })
    else if (last?.type === 'steps') last.steps.push(s)
    else out.push({ type: 'steps', steps: [s] })
  }
  return out
}
export type AnswerProps = { steps: AiStep[]; text: string; working: boolean; /** Read from the stream, so the words come in one by one. */ live: boolean; problem?: AiProblem; last: boolean; note?: string; onNavigate: Go; onRetry: () => void; /** The same question to another model, which this chat then stays with. */ onSwitch: (model: ModelId) => void }
export const Answer = memo(function Answer({ steps, text, working, live, problem, last, note, onNavigate, onRetry, onSwitch }: AnswerProps) {
  const parts = partsOf(steps), firstPending = parts.find(p => p.type === 'pending')
  // Everything was turned down. It does not hear about that, so its last words still say it is waiting.
  const skipped = !working && allSkipped(steps), whole = [...steps.flatMap(s => (s.type === 'text' ? [s.text] : [])), text].filter(Boolean).join('\n\n')
  const quiet = parts.at(-1)?.type === 'steps' && working && !text
  return (
    <Message>
      <MessageContent className="max-w-3xl gap-3">
        {parts.map((p, i) => p.type === 'text' ? <Markdown key={i} text={p.text} onNavigate={onNavigate} />
          : p.type === 'pending' ? <Pending key={p.id} id={p.id} active={p === firstPending} />
          : p.type === 'decided' ? <Step key={i} step={p.step} onNavigate={onNavigate} />
          : <Steps key={i} steps={p.steps} busy={quiet && i === parts.length - 1} onNavigate={onNavigate} />)}
        {text && <Words key="words" text={text} writing={live && working} onNavigate={onNavigate} className={skipped ? 'text-muted-foreground' : undefined} />}
        {skipped && <Skipped />}
        {working && !text && !quiet && <Marker role="status" className="text-[13px]"><MarkerIcon className="size-3.5"><Spinner className="size-3.5" /></MarkerIcon><MarkerContent className="shimmer">Thinking</MarkerContent></Marker>}
        {problem && (problem.code === 'stopped' ? <p className="text-[13px] text-muted-foreground">You stopped this.</p> : <AiNotice problem={problem} use="ask questions" onRetry={onRetry} onSwitch={last ? onSwitch : undefined} className="rounded-lg border p-3" />)}
        <MessageFooter className={cn('-mt-1.5 -ml-1.5 h-7 gap-0.5 px-0 transition-opacity', (working || !whole) && 'invisible', !last && 'opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100')}>
          <CopyButton text={whole} size="icon-xs" label="Copy answer" />
          {!working && <ReadAloud text={whole} />}
          {last && <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label="Try again" title="Try again" onClick={onRetry}><RotateCcw /></Button>}
          {note && <span className="ml-1.5 truncate font-normal opacity-0 transition-opacity group-hover/message:opacity-100">{note}</span>}
        </MessageFooter>
      </MessageContent>
    </Message>
  )
})
function Pending({ id, active }: { id: string; active: boolean }) {
  const { data } = useApproval(id)
  return data ? <ApprovalCard approval={data} active={active} /> : <Skeleton className="h-32 rounded-lg" />
}
/** Everything it looked at or did in a row, as one quiet line that opens. */
function Steps({ steps, busy, onNavigate }: { steps: ToolStep[]; busy: boolean; onNavigate: Go }) {
  const [open, setOpen] = useState(false)
  if (steps.length === 1 && !busy) return <Step step={steps[0]} onNavigate={onNavigate} />
  const [Icon, color] = stepIcon(steps)
  return (
    <div className="min-w-0">
      <Marker asChild className="w-fit max-w-full rounded-md py-0.5 text-[13px] outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)}>
          <MarkerIcon className="size-3.5">{busy ? <Spinner className="size-3.5" /> : <Icon className={cn('size-3.5', color)} />}</MarkerIcon>
          <MarkerContent role={busy ? 'status' : undefined} className={cn('truncate', busy && 'shimmer')}>{groupText(steps, busy)}</MarkerContent>
          <ChevronRight className={cn('size-3 shrink-0 opacity-50 transition-transform', open && 'rotate-90')} />
        </button>
      </Marker>
      {open && <div className="mt-1 ml-[7px] space-y-1 border-l pl-3.5">{steps.map((s, i) => <Step key={i} step={s} onNavigate={onNavigate} />)}</div>}
    </div>
  )
}
