import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Lock, LockOpen } from 'lucide-react'
import { toast } from 'sonner'
import type { ContactLockView } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { api, qs } from '@/lib/api'
import { dateTime } from '@/lib/format'
import { useMe } from '@/lib/queries'
import { cn } from '@/lib/utils'

const MANUAL_LOCK_SECONDS = 86_400

export function lockUntilText(lock: ContactLockView): string {
  return `Locked by ${lock.ownerName} until ${dateTime(lock.expiresAt).replace(/^To/, 'to')}`
}

export function useContactLock(contactId: string | undefined, enabled = true) {
  const qc = useQueryClient(), me = useMe()
  const targetKey = contactId ? `contact:${contactId}` : ''
  const query = useQuery({
    queryKey: ['locks', targetKey],
    queryFn: () => api.get<ContactLockView[]>(`/locks${qs({ targetKey })}`).then(rows => rows[0] ?? null),
    enabled: enabled && !!contactId,
  })
  const lock = query.data && query.data.expiresAt > Date.now() ? query.data : null
  const canUnlock = !lock || !me || me.alone || me.role === 'owner' || me.role === 'admin' || lock.ownerId === me.id
  const invalidate = () => void qc.invalidateQueries({ queryKey: ['locks'] })
  const acquire = useMutation({
    mutationFn: (ttlSeconds: number) => api.post<ContactLockView>('/locks/acquire', { targetKey, ttlSeconds }),
    onSuccess: next => { qc.setQueryData(['locks', targetKey], next); invalidate(); toast.success('Contact locked') },
  })
  const release = useMutation({
    mutationFn: () => api.post<{ ok: true; released: boolean }>('/locks/release', { targetKey }),
    onSuccess: () => { qc.setQueryData(['locks', targetKey], null); invalidate(); toast.success('Contact unlocked') },
  })
  const toggle = (on: boolean) => {
    if (!contactId) return
    if (on) acquire.mutate(MANUAL_LOCK_SECONDS)
    else if (canUnlock) release.mutate()
  }
  return { lock, canUnlock, pending: acquire.isPending || release.isPending, toggle }
}

export function ContactLockRow({ contactId }: { contactId: string }) {
  const { lock, canUnlock, pending, toggle } = useContactLock(contactId)
  return (
    <div className="space-y-1 pt-2">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={`contact-lock-${contactId}`} className={cn('flex items-center gap-1.5 text-[13px] font-medium', lock && 'text-warning')}>
          {lock ? <Lock className="size-3.5" /> : <LockOpen className="size-3.5 text-muted-foreground" />}
          Contact lock
        </label>
        <Switch id={`contact-lock-${contactId}`} size="sm" checked={!!lock} disabled={pending || (!!lock && !canUnlock)} onCheckedChange={toggle} />
      </div>
      <p className="text-xs text-muted-foreground">
        {lock ? lockUntilText(lock) : 'Stops automations, AI, and planned messages for 24 hours.'}
      </p>
    </div>
  )
}

export function ConversationLockButton({ contactId }: { contactId: string }) {
  const { lock, canUnlock, pending, toggle } = useContactLock(contactId)
  const title = lock ? `${lockUntilText(lock)}${canUnlock ? '. Click to unlock' : ''}` : 'Lock contact for 24 hours'
  return (
    <Button variant="ghost" size="icon-sm" aria-label={lock ? 'Unlock contact' : 'Lock contact'} aria-pressed={!!lock} title={title} disabled={pending || (!!lock && !canUnlock)} className={cn(lock && 'text-warning')} onClick={() => toggle(!lock)}>
      {lock ? <Lock /> : <LockOpen />}
    </Button>
  )
}
