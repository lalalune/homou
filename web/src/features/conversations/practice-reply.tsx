import { useMutation } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import type { ContactView, Conversation } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { api, showError } from '@/lib/api'
import { usePref } from '@/lib/queries'

/** Lets the owner play the customer, to watch workflows and AI react before anything is connected. */
export function PracticeReply({ contactId, channel, name }: { contactId: string; channel: 'sms' | 'email'; name: string }) {
  const [open, setOpen] = useState(false)
  const [body, setBody] = useState('')
  const send = useMutation({ mutationFn: () => api.post('/messages/practice-reply', { contactId, channel, body }), onSuccess: () => { setBody(''); setOpen(false) } })
  const submit = () => { if (body.trim() && !send.isPending) send.mutate() }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><button type="button" className="rounded-sm text-brand outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">Reply as {name}</button></PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-80 space-y-3">
        <p className="text-[13px] text-pretty text-muted-foreground">Pretend {name} {channel === 'sms' ? 'texted' : 'emailed'} you, to see what your automations and agents do.</p>
        <Textarea autoFocus rows={3} aria-label={`Message from ${name}`} value={body} onChange={e => setBody(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() } }} />
        <Button size="sm" disabled={!body.trim() || send.isPending} onClick={submit}>Send as {name}</Button>
      </PopoverContent>
    </Popover>
  )
}

/** Where "Reply as" was, for as long as practice mode is on: this person is real by now. Goes away for good once it was read. */
export function NoPracticeReply({ channel, name, samples }: { channel: 'sms' | 'email'; name: string; samples: boolean }) {
  const [read, setRead, loading] = usePref('practice_reply_explained', false), navigate = useNavigate()
  if (read || loading) return null
  const link = 'rounded-sm text-brand outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring'
  const show = async () => {
    try {
      const { rows } = await api.post<{ rows: ContactView[] }>('/contacts/query', { sort: 'lastActivityAt', dir: 'desc', limit: 200 }), someone = rows.find(c => c.sample && (channel === 'email' ? c.email : c.phone))
      if (someone) void navigate(`/conversations/${(await api.get<Conversation>(`/contacts/${someone.id}/conversation`)).id}`)
      else void navigate('/settings/data')
    } catch (err) { showError(err) }
  }
  return (
    <div className="flex items-start gap-2 px-1 pt-1.5 text-xs text-muted-foreground">
      <p className="flex-1 text-pretty">{channel === 'email' ? 'Your mailbox' : 'Your phone number'} is connected, so what you write to {name} really goes out and only {name} can answer. To try things out, {samples ? <button type="button" className={link} onClick={() => void show()}>reply as a sample person</button> : <Link to="/settings/data" className={link}>add the sample people</Link>}.</p>
      <button type="button" aria-label="Got it, do not show this again" title="Got it" onClick={() => setRead(true)} className="rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"><X className="size-3.5" /></button>
    </div>
  )
}
