import { ChevronRight, Inbox } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import type { ApprovalView } from '@shared/ai'
import { ContactAvatar, ContactLink } from '@/components/app/contact'
import { EmptyState, Page } from '@/components/app/page'
import { usePeople } from '@/components/app/person'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Skeleton } from '@/components/ui/skeleton'
import { actionTitle, ActionView } from '@/features/ai/action-view'
import { ApprovalCard, outcome, type CardHandle } from '@/features/ai/approval-card'
import { AgentMark } from '@/features/ai/agent-face'
import { useApprovals, useRun } from '@/features/ai/data'
import { withoutMarks } from '@/features/ai/agent-text'
import { RunSheet } from '@/features/ai/run-view'
import { useContactConversation } from '@/features/conversations/data'
import { keysBusy } from '@/features/contacts/record-table'
import { useSearchParams } from '@/hooks/use-search-params'
import { ago, dateTime, plural, shortWhen } from '@/lib/format'
import { useContact, useMe } from '@/lib/queries'
import { cn } from '@/lib/utils'

const TABS = [['waiting', 'Waiting'], ['history', 'History']] as const

export default function ApprovalsPage() {
  const [params, setParams] = useSearchParams()
  const history = params.get('tab') === 'history', run = params.get('run')
  const { data: pending } = useApprovals('pending')
  const go = (patch: Record<string, string | null>) => setParams(old => { const next = new URLSearchParams(old); for (const [k, v] of Object.entries(patch)) if (v) next.set(k, v); else next.delete(k); return next }, { replace: true })
  return (
    <Page title="For review" count={pending?.length || undefined} flush>
      <div className="px-4 pt-4 pb-16">
        <div className="mb-5 flex items-center gap-1">
          {TABS.map(([key, label]) => { const on = (key === 'history') === history; return <Button key={key} variant="ghost" size="sm" aria-pressed={on} className={cn('font-normal text-muted-foreground', on && 'bg-accent font-medium text-foreground')} onClick={() => go({ tab: key === 'history' ? key : null })}>{label}</Button> })}
          {!history && !!pending?.length && <span className="ml-auto hidden items-center gap-1.5 text-xs text-muted-foreground md:flex"><Kbd>↑</Kbd><Kbd>↓</Kbd>to move</span>}
        </div>
        {history ? <Decided onRun={id => go({ run: id })} /> : <Waiting onRun={id => go({ run: id })} />}
      </div>
      <RunSheet id={run} onClose={() => go({ run: null })} />
    </Page>
  )
}

function Waiting({ onRun }: { onRun: (id: string) => void }) {
  const { data, error, refetch } = useApprovals('pending'), me = useMe()
  /** What could not be done stays in view with the reason until you leave. */
  const [failed, setFailed] = useState<ApprovalView[]>([])
  const [picked, setPicked] = useState<string | null>(null)
  const cards = useRef(new Map<string, CardHandle>()), rows = useRef(new Map<string, HTMLElement>())
  const decidedAt = useRef(0)
  const list = [...(data ?? []), ...failed.filter(f => !data?.some(a => a.id === f.id))]
  // What asks you comes first, what asks somebody else last. Then oldest first, and everything about one person together.
  const turn = (a: ApprovalView) => (!a.askedId ? 1 : a.askedId === me?.id ? 0 : 2)
  const people = [...Map.groupBy(list.toSorted((a, b) => turn(a) - turn(b) || a.createdAt - b.createdAt), a => a.contactId ?? '')]
  const order = people.flatMap(([, items]) => items).filter(a => a.status === 'pending').map(a => a.id)
  const active = picked && order.includes(picked) ? picked : order[0]

  const decided = (after: ApprovalView) => {
    const next = order[order.indexOf(after.id) + 1] ?? order[order.indexOf(after.id) - 1] ?? null
    if (active === after.id) { setPicked(next); follow.current = next ? { from: after.id, to: next } : null }
    if (after.status === 'failed') setFailed(f => [...f, after])
    else if (after.status === 'approved') toast.success(outcome(after), { id: 'review', description: undefined })
    else toast('Skipped', { id: 'review', description: actionTitle({ tool: after.tool, args: after.args, title: after.title, toolLabel: after.toolLabel }, after.contactName) })
  }
  /** The next one comes into view once the answered one is gone. */
  const follow = useRef<{ from: string; to: string } | null>(null)
  useEffect(() => {
    if (!follow.current || order.includes(follow.current.from)) return
    rows.current.get(follow.current.to)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    follow.current = null
  })
  const latest = useRef({ order, active })
  latest.current = { order, active }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || keysBusy(e)) return
      const { order, active } = latest.current
      const step = { ArrowDown: 1, ArrowRight: 1, j: 1, ArrowUp: -1, ArrowLeft: -1, k: -1 }[e.key]
      if (step) {
        const next = order[order.indexOf(active ?? '') + step]
        if (!next) return
        e.preventDefault()
        setPicked(next)
        return rows.current.get(next)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
      const card = active ? cards.current.get(active) : null, key = e.key.toLowerCase()
      if (!card || !['a', 'e', 's'].includes(key)) return
      e.preventDefault()
      // Never answer something that is scrolled out of view. The first press brings it back.
      const row = rows.current.get(active!), { top, bottom } = row!.getBoundingClientRect()
      if (bottom < 140 || top > innerHeight - 80) return row!.scrollIntoView({ block: 'center', behavior: 'smooth' })
      if (key === 'e') return card.edit()
      // A double tap must not say yes to the next one before it has been seen.
      if (Date.now() - decidedAt.current < 600) return
      decidedAt.current = Date.now()
      if (key === 'a') card.approve(); else card.skip()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (error) return <EmptyState icon={Inbox} title="This did not load" description={error.message}><Button variant="outline" onClick={() => void refetch()}>Try again</Button></EmptyState>
  if (!data) return <div className="cols-120 gap-x-8 gap-y-10">{[0, 1].map(i => <div key={i} className="space-y-3"><Skeleton className="h-8 w-48" /><Skeleton className="h-44" /></div>)}</div>
  if (!list.length) return <EmptyState icon={Inbox} title="Nothing needs your yes" description="When an AI agent, an automation or Ask AI wants to text, email or change something that needs your say, it waits here until you decide.">{me?.rights.automations !== false && <Button variant="outline" asChild><Link to="/agents">See your AI agents</Link></Button>}</EmptyState>
  return (
    <div className="cols-120 items-start gap-x-8 gap-y-10">
      {people.map(([contactId, items]) => (
        <section key={contactId} aria-label={items[0].contactName ?? 'Other'}>
          <PersonHead contactId={contactId || null} name={items[0].contactName} count={items.filter(a => a.status === 'pending').length} />
          {contactId && <TheySaid contactId={contactId} />}
          <div className="space-y-5">
            {[...Map.groupBy(items, a => a.runId ?? a.id).values()].map(group => (
              <div key={group[0].id}>
                <Why approval={group[0]} onRun={onRun} />
                <div className="space-y-3">
                  {group.map(a => (
                    // Not on pointer down: the picked card shows its shortcuts, so its buttons would move away under the mouse.
                    <div key={a.id} ref={el => { if (el) rows.current.set(a.id, el); else rows.current.delete(a.id) }} onFocusCapture={e => { if (a.status === 'pending' && e.target.matches(':focus-visible')) setPicked(a.id) }} onClickCapture={() => { if (a.status === 'pending') setPicked(a.id) }} className="scroll-my-24">
                      <ApprovalCard ref={h => { if (h) cards.current.set(a.id, h); else cards.current.delete(a.id) }} approval={a} keys active={a.id === active} onDecided={decided} className={cn(a.id === active && 'border-ring ring-[3px] ring-ring/15')} />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
function PersonHead({ contactId, name, count }: { contactId: string | null; name: string | null; count: number }) {
  const { data: contact } = useContact(contactId)
  return (
    <header className="mb-3 flex items-center gap-2.5">
      {contactId && name ? <><ContactAvatar name={name} /><div className="min-w-0"><h2 className="font-semibold"><ContactLink id={contactId} name={name} /></h2>{contact?.companyName && <p className="truncate text-[13px] text-muted-foreground">{contact.companyName}</p>}</div></> : <h2 className="font-semibold">Not about one person</h2>}
      {count > 1 && <span className="ml-auto text-[13px] text-muted-foreground">{plural(count, 'thing')} waiting</span>}
    </header>
  )
}

/** The message that is still waiting for an answer, because a draft makes no sense without it. */
function TheySaid({ contactId }: { contactId: string }) {
  const { data } = useContactConversation(contactId)
  if (data?.lastDirection !== 'in' || !data.lastPreview || !data.lastInboundAt) return null
  return <Link to={`/conversations/${data.id}`} className="group mb-3 block border-l-2 pl-3 text-[13px] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"><span className="line-clamp-2 text-pretty [overflow-wrap:anywhere] underline-offset-4 group-hover:underline">{data.lastPreview}</span><span className="text-muted-foreground">Their last message, {ago(data.lastInboundAt)}</span></Link>
}

/** Who wants this and why, in their own words. */
function Why({ approval: a, onRun }: { approval: ApprovalView; onRun?: (id: string) => void }) {
  const { data: run } = useRun(a.runId), { me, nameOf } = usePeople(), other = a.askedId && a.askedId !== me?.id ? nameOf(a.askedId) : null
  const [all, setAll] = useState(false)
  const from = a.agentName ?? (a.runId ? 'You, in Ask AI' : a.workflow?.name ?? (a.status === 'pending' ? 'An app with an API token' : 'An app or an automation'))
  const link = a.agentId ? `/agents/${a.agentId}` : a.workflow && `/workflows/${a.workflow.id}?tab=people&run=${a.workflow.runId}`
  const why = run?.kind === 'assistant' ? run.prompt : run?.status === 'running' ? null : run?.output && withoutMarks(run.output)
  return (
    <div className="mb-2.5 text-[13px] text-muted-foreground">
      <p className="flex flex-wrap items-center gap-x-1.5">{a.agentId && <AgentMark id={a.agentId} className="size-5" />}<span>{link ? <Link to={link} className="font-medium text-foreground underline-offset-4 hover:underline">{from}</Link> : <span className="font-medium text-foreground">{from}</span>}, {ago(a.createdAt)}{other && `. Asked: ${other}`}</span>{a.runId && onRun && run?.kind === 'agent' && <button type="button" onClick={() => onRun(a.runId!)} className="underline-offset-4 hover:text-foreground hover:underline">See every step</button>}</p>
      {why && <button type="button" onClick={() => setAll(v => !v)} aria-expanded={all} className={cn('mt-0.5 block max-w-full text-left text-pretty', !all && 'line-clamp-2')}>{why}</button>}
    </div>
  )
}

const RESULT: Record<string, [string, string]> = { approved: ['Approved', 'bg-success'], denied: ['Skipped', 'bg-muted-foreground/40'], failed: ['Did not work', 'bg-destructive'], expired: ['Expired', 'bg-muted-foreground/40'] }
function Decided({ onRun }: { onRun: (id: string) => void }) {
  const { data } = useApprovals()
  if (!data) return <div className="space-y-2">{[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-12" />)}</div>
  const rows = data.filter(a => a.status !== 'pending').sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))
  if (!rows.length) return <EmptyState icon={Inbox} title="No decisions yet" description="Everything you approve or skip is listed here, with what came of it." />
  return <ul className="divide-y rounded-lg border">{rows.map(a => <DecidedRow key={a.id} approval={a} onRun={onRun} />)}</ul>
}
function DecidedRow({ approval: a, onRun }: { approval: ApprovalView; onRun: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const [label, color] = RESULT[a.status] ?? RESULT.expired, { callIt } = usePeople(), by = callIt(a.decidedId).replace(/^You$/, 'you')
  const call = { tool: a.tool, args: a.args, title: a.title, toolLabel: a.toolLabel, contactId: a.contactId, from: a.from }
  return (
    <li>
      <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset">
        <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', color)} />
        <span className="min-w-0 flex-1"><span className="block truncate">{actionTitle(call, a.contactName)}</span><span className="block truncate text-[13px] text-muted-foreground">{label}{by && ` by ${by}`}{a.agentName ?? a.workflow?.name ? `, asked by ${a.agentName ?? a.workflow?.name}` : ''}</span></span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{shortWhen(a.decidedAt ?? a.createdAt)}</span>
        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="space-y-3 px-3 pb-3 pl-[1.875rem]">
          <ActionView call={call} />
          {a.result && a.status !== 'denied' && <p className={cn('text-[13px]', a.status === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>{a.status === 'approved' ? outcome(a) : a.result}{a.decidedAt ? `, ${dateTime(a.decidedAt).replace(/^To/, 'to').replace(/^Yes/, 'yes')}` : ''}</p>}
          <Why approval={a} onRun={onRun} />
        </div>
      )}
    </li>
  )
}
