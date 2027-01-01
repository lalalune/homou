import { Plus } from 'lucide-react'
import { useState } from 'react'
import { FIRST_ID } from '@shared/team'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { AccountRow, useOpenRow } from '@/features/settings/google-account'
import { useHost } from '@/features/settings/online-going'
import { useMailboxes } from '@/lib/queries'
import { MailLogin, ResendReplies } from './mail-login'

export function MailSettings({ provider }: { provider: 'resend' | 'smtp' }) {
  const { data } = useMailboxes(), { data: at } = useHost(), [adding, setAdding] = useState(false), boxes = data?.filter(m => m.provider === provider && (!m.memberId || m.memberId === FIRST_ID)), [open, setOpen] = useOpenRow(m => m.provider === provider)
  if (!boxes) return <Skeleton className="h-40" />
  const away = provider === 'smtp' && at?.online && at.host?.key === 'cloudflare'
  return (
    <div className="space-y-4">
      {boxes.length > 0 && <ul className="divide-y rounded-lg border">{boxes.map(m => <AccountRow key={m.id} account={m} several main={m.main} open={open === m.id} onOpen={() => setOpen(open === m.id ? null : m.id)} />)}</ul>}
      {provider === 'resend' && boxes.map(m => <section key={m.id} aria-label={`Replies to ${m.email}`} className="space-y-2"><h5 className="font-medium wrap-anywhere">Replies and bounces of {m.email}</h5><ResendReplies mailbox={m} /></section>)}
      {away ? <p className="text-[13px] text-pretty text-muted-foreground">Cloudflare opens no connection to a mail server, so these mailboxes do not work while your CRM runs there. Connect Google or Resend instead.</p>
        : adding || !boxes.length ? <MailLogin provider={provider} onDone={() => setAdding(false)} onCancel={boxes.length ? () => setAdding(false) : undefined} />
          : <Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus />Add another</Button>}
    </div>
  )
}
