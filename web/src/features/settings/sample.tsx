import { FlaskConical } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { useConfirm } from '@/components/app/confirm'
import { api, showError } from '@/lib/api'
import { useAccount } from '@/lib/queries'
import { useIsOwner } from './sections'

export function useSample() {
  const confirm = useConfirm(), [busy, setBusy] = useState(false)
  const run = async (change: () => Promise<unknown>, done: string) => { setBusy(true); try { await change(); toast.success(done) } catch (err) { showError(err) } setBusy(false) }
  const load = () => run(() => api.post('/account/sample'), 'Sample data loaded')
  const remove = async () => {
    if (await confirm({ title: 'Remove the sample data?', description: 'The sample contacts, companies and automations go, along with their messages, opportunities, tasks and appointments, also those you added to them. Your own contacts stay.', action: 'Remove', destructive: true })) await run(() => api.del('/account/sample'), 'Sample data removed')
  }
  return { busy, load, remove }
}

export function SampleNotice() {
  const { busy, remove } = useSample(), loaded = useAccount().data?.sampleLoaded, owner = useIsOwner()
  if (!loaded || !owner) return null
  return (
    <p className="mt-3 w-fit rounded-md bg-muted px-2 py-1 text-xs leading-relaxed text-muted-foreground">
      <FlaskConical className="mr-1.5 inline size-3.5 -translate-y-px" />You are looking at sample data. <button type="button" disabled={busy} onClick={() => void remove()} className="rounded-sm font-medium text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50">Remove sample data</button>
    </p>
  )
}
