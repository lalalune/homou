import { useId } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import type { MailboxView } from '@shared/campaigns'
import { Button } from '@/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useMailboxes, useMe } from '@/lib/queries'
import { cn } from '@/lib/utils'
import { mayEdit, patchMailbox, placeOf } from './data'

/** Whose emails a mailbox brings in. Asked once right after it is connected, and changed at the account in the same words. */
const RULES = [
  { value: 'known', label: 'Only people in my contacts', text: 'Everybody else stays in Gmail. Add somebody as a contact, and their email comes in too.', done: 'Only email with people in your contacts comes in' },
  { value: 'all', label: 'Everybody who writes to me', text: 'From now on, everybody you email with becomes a contact. Newsletters are always skipped.', done: 'Email from everybody who writes to you comes in' },
] as const
const textOf = ({ text }: (typeof RULES)[number], boxes: MailboxView[]) => (boxes.every(m => m.provider === 'google') ? text : text.replace('stays in Gmail', 'stays out'))
const QUESTION = 'Whose emails come into Homou?'

/** Right after connecting. One click answers it, for all that still ask. */
export function AskWhose({ boxes, className }: { boxes: MailboxView[]; className?: string }) {
  const id = useId()
  if (!boxes.length) return null
  const answer = (rule: (typeof RULES)[number]) => { for (const m of boxes) void patchMailbox(m.id, { newContactsFromMail: rule.value === 'all', asksWhose: false }); toast.success(rule.done) }
  return (
    <section aria-labelledby={id} className={cn('rounded-lg border border-brand/40 bg-brand-soft/50 p-3.5', className)}>
      <h4 id={id} className="font-medium">{QUESTION}</h4>
      <p className="mb-3 text-[13px] text-pretty wrap-anywhere text-muted-foreground">From {boxes.length > 3 ? `these ${boxes.length} inboxes` : new Intl.ListFormat('en').format(boxes.map(m => m.email))}. You can change it at any time.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {RULES.map(r => <Button key={r.value} type="button" variant="outline" onClick={() => answer(r)} className="h-auto flex-col items-start justify-start gap-0.5 px-3 py-2.5 text-left whitespace-normal"><span>{r.label}</span><span className="text-[13px] font-normal text-pretty text-muted-foreground">{textOf(r, boxes)}</span></Button>)}
      </div>
    </section>
  )
}
/** The same at the account, for later. */
export function WhoseMail({ account: m }: { account: MailboxView }) {
  const id = useId()
  return (
    <div className={cn(!m.syncMail && 'opacity-50')}>
      <p id={id} className="mb-2 font-medium">{QUESTION}</p>
      <RadioGroup aria-labelledby={id} disabled={!m.syncMail} value={m.newContactsFromMail ? 'all' : 'known'} onValueChange={v => void patchMailbox(m.id, { newContactsFromMail: v === 'all' })} className="gap-2.5">
        {RULES.map(r => <label key={r.value} className="flex items-start gap-2.5"><RadioGroupItem value={r.value} className="mt-0.5" /><span className="min-w-0 flex-1">{r.label}<span className="block text-[13px] text-pretty text-muted-foreground">{textOf(r, [m])}</span></span></label>)}
      </RadioGroup>
    </div>
  )
}

/** What the inbox says as long as no email has come in: whose would, and where to change that. */
export function ComesIn() {
  const me = useMe(), { data: all = [] } = useMailboxes(), boxes = all.filter(m => m.connected && (!me || me.alone || !m.memberId || m.memberId === me.id)), on = boxes.filter(m => m.syncMail)
  if (!me || !boxes.length) return null
  const known = on.filter(m => !m.newContactsFromMail), at = known.find(m => mayEdit(me, m)) ?? known[0] ?? boxes[0], from = boxes.length > 1 ? `your ${boxes.length} mailboxes` : boxes[0].email
  return <>{!on.length ? `No email comes in from ${from}, because that is switched off.` : !known.length ? `Email from everybody who writes to ${from} comes in. Newsletters are skipped.` : known.length === on.length ? `Only email with people in your contacts comes in from ${from}.` : `Some of ${from} only bring in email with people in your contacts.`}{mayEdit(me, at) && <> <Link to={placeOf(me, at)} className="font-medium text-foreground underline-offset-4 hover:underline">Change</Link></>}</>
}
