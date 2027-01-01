import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isSameDay } from 'date-fns'
import { ChevronDown, MailCheck } from 'lucide-react'
import { useState } from 'react'
import type { LeftOut, LeftOutView } from '@shared/views'
import { EmptyState } from '@/components/app/page'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { dayLabel, plural, timeLabel } from '@/lib/format'
import { cn } from '@/lib/utils'
import { notice, useMailboxes } from './data'

export const useLeftOut = () => useQuery({ queryKey: ['left-out'], queryFn: () => api.get<LeftOutView>('/conversations/left-out') })

const WHY: Record<LeftOut['why'], (detail?: string) => string> = {
  newsletter: () => 'Newsletter or list', automatic: () => 'Automatic', calendar: () => 'Calendar notice', tab: tab => `In the ${tab} tab`, warmup: () => 'Warm-up', word: word => `Contains "${word}"`, not_contact: () => 'Not a contact',
}

function Row({ e, to, onPick, picking }: { e: LeftOut; to?: string; onPick: () => void; picking: boolean }) {
  return (
    <li className="flex items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-2"><span className="min-w-0 truncate font-medium" title={e.from}>{e.name || e.from}</span><span className="shrink-0 text-xs text-muted-foreground tabular-nums">{timeLabel(e.at)}</span></p>
        <p className="truncate text-[13px] text-muted-foreground">{e.subject || '(no subject)'}</p>
        <p className="truncate text-xs text-muted-foreground">{[WHY[e.why](e.detail), e.name && e.from, to && `to ${to}`].filter(Boolean).join(' · ')}</p>
      </div>
      <Button variant="ghost" size="sm" className="-mr-2.5 shrink-0 text-muted-foreground hover:text-foreground" disabled={picking} aria-label={`${e.name || e.from} is a person`} onClick={onPick}>This is a person</Button>
    </li>
  )
}
function Days({ list, ...row }: { list: LeftOut[] } & Omit<Parameters<typeof Row>[0], 'e' | 'onPick' | 'to'> & { onPick: (e: LeftOut) => void; to: (e: LeftOut) => string | undefined }) {
  return list.map((e, i) => (
    <div key={e.id}>
      {(i === 0 || !isSameDay(list[i - 1].at, e.at)) && <h3 className={cn('pb-1 text-xs font-medium text-muted-foreground', i > 0 && 'pt-4')}>{dayLabel(e.at)}</h3>}
      <ul><Row e={e} to={row.to(e)} picking={row.picking} onPick={() => row.onPick(e)} /></ul>
    </div>
  ))
}

/** What did not come in during the last week, and the way in for what should have. */
export function LeftOutDialog({ open, onOpenChange, onOpen }: { open: boolean; onOpenChange: (open: boolean) => void; onOpen: (conversationId: string) => void }) {
  const { data, error } = useLeftOut(), { data: mailboxes = [] } = useMailboxes(open), qc = useQueryClient()
  const [warmup, setWarmup] = useState(false)
  const pick = useMutation({
    mutationFn: (e: LeftOut) => api.post<{ conversationId: string }>('/conversations/left-out/person', { id: e.id }),
    onSuccess: ({ conversationId }, e) => { onOpenChange(false); onOpen(conversationId); notice(`Email from ${e.name || e.from} comes in from now on`) },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['left-out'] }),
  })
  const ofTools = data?.list.filter(e => e.why === 'warmup') ?? [], rest = data?.list.filter(e => e.why !== 'warmup') ?? []
  const connected = mailboxes.filter(m => m.connected && m.syncMail && m.readsMail), known = connected.filter(m => !m.newContactsFromMail), unlisted = connected.filter(m => m.provider !== 'google' && m.newContactsFromMail)
  const elsewhere = unlisted.length > 0 && (unlisted.length === 1 ? `What ${unlisted[0].email} leaves out is not listed here. Look for it in your mail app.` : `What ${unlisted.length} mailboxes outside Google leave out is not listed here. Look for it in your mail app.`)
  const rows = { picking: pick.isPending, onPick: (e: LeftOut) => pick.mutate(e), to: (e: LeftOut) => (connected.length > 1 ? mailboxes.find(m => m.id === e.mailbox)?.email : undefined) }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85svh] flex-col gap-0 p-0 sm:max-w-lg">
        <DialogHeader className="border-b px-5 py-4"><DialogTitle>Left out this week</DialogTitle><DialogDescription>Emails no person seems to have written, such as newsletters, receipts and warm-up mail. All of them are still in {connected.every(m => m.provider === 'google') ? 'Gmail' : 'your mailbox'}.</DialogDescription></DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {error && !data ? <EmptyState icon={MailCheck} title="The list did not load" description={error.message} />
            : !data ? <div className="space-y-4 py-1">{[0, 1, 2, 3].map(i => <div key={i} className="space-y-2"><Skeleton className="h-3.5 w-2/5" /><Skeleton className="h-3 w-4/5" /></div>)}</div>
              : !data.list.length ? <EmptyState icon={MailCheck} title={elsewhere ? 'Nothing to show here' : 'Nothing was left out'} description={elsewhere || (connected.length > known.length ? 'Every email of the last week is in your conversations.' : 'Only mailboxes that bring in everyone leave something out.')} />
                : <>
                  <Days list={rest} {...rows} />
                  {ofTools.length > 0 && (
                    <div className={cn(rest.length > 0 && 'mt-3 border-t pt-2')}>
                      <button type="button" aria-expanded={warmup} className="flex w-full items-center gap-1.5 rounded-md py-1.5 text-left text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50" onClick={() => setWarmup(!warmup)}><ChevronDown className={cn('size-3.5 -rotate-90 transition-transform', warmup && 'rotate-0')} />{plural(ofTools.length, 'warm-up email')}</button>
                      {warmup && <Days list={ofTools} {...rows} />}
                    </div>
                  )}
                </>}
        </div>
        {known.length > 0 && !!data && <p className="border-t px-5 py-3 text-xs text-pretty text-muted-foreground">{known.length === 1 ? `${known[0].email} only brings in people who are in your CRM, so its other email is not listed here.` : `${plural(known.length, 'mailbox', 'mailboxes')} only bring in people who are in your CRM, so their other email is not listed here.`}</p>}
        {elsewhere && !!data?.list.length && <p className="border-t px-5 py-3 text-xs text-pretty text-muted-foreground">{elsewhere}</p>}
      </DialogContent>
    </Dialog>
  )
}
