import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Lock, LockOpen } from 'lucide-react'
import { useEffect } from 'react'
import { toast } from 'sonner'
import type { ContactLockView } from '@shared/types'
import { Switch } from '@/components/ui/switch'
import { useMay } from '@/features/records/assign'
import { api, qs } from '@/lib/api'
import { dateTime } from '@/lib/format'

const MANUAL_LOCK_SECONDS = 86_400

export const lockUntilText = (lock: ContactLockView) => `Locked by ${lock.ownerName} until ${dateTime(lock.expiresAt).replace(/^To/, 'to')}`

export function useContactLock(contactId: string) {
  const qc = useQueryClient(), may = useMay()('write'), targetKey = `contact:${contactId}`
  const { data } = useQuery({ queryKey: ['locks', targetKey], queryFn: () => api.get<ContactLockView[]>(`/locks${qs({ targetKey })}`).then(rows => rows[0] ?? null) })
  const lock = data && data.expiresAt > Date.now() ? data : null, show = (next: ContactLockView | null) => qc.setQueryData(['locks', targetKey], next)
  useEffect(() => {
    if (!lock) return
    const over = setTimeout(() => qc.setQueryData(['locks', targetKey], null), lock.expiresAt - Date.now())
    return () => clearTimeout(over)
  }, [lock?.expiresAt, targetKey, qc])
  const acquire = useMutation({
    mutationFn: () => api.post<ContactLockView>('/locks/acquire', { targetKey, ttlSeconds: MANUAL_LOCK_SECONDS }),
    onSuccess: next => { show(next); toast.success('Contact locked') },
  })
  const release = useMutation({
    mutationFn: () => api.post<{ ok: true; released: boolean }>('/locks/release', { targetKey }),
    onSuccess: () => { show(null); toast.success('Contact unlocked') },
  })
  return { lock, off: !may || acquire.isPending || release.isPending || lock?.canUnlock === false, toggle: (on: boolean) => (on ? acquire : release).mutate() }
}

export function ContactLockRow({ contactId }: { contactId: string }) {
  const { lock, off, toggle } = useContactLock(contactId)
  return (
    <div className="space-y-1 pt-2">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={`contact-lock-${contactId}`} className="flex items-center gap-1.5 text-[13px] font-medium">
          {lock ? <Lock className="size-3.5" /> : <LockOpen className="size-3.5 text-muted-foreground" />}
          Contact lock
        </label>
        <Switch id={`contact-lock-${contactId}`} size="sm" checked={!!lock} disabled={off} onCheckedChange={toggle} />
      </div>
      <p className="text-xs text-muted-foreground">
        {lock ? `${lockUntilText(lock)}. ` : 'For 24 hours, only you write to them. '}Automations wait, AI does not write, and a planned message that comes due is not sent.
      </p>
    </div>
  )
}
