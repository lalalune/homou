import { isOwn, type MailboxView } from '@shared/campaigns'
import { MY_ACCOUNT } from '@shared/connections'
import type { Me } from '@shared/team'
import { api } from '@/lib/api'
import { putBack, queryClient as qc, useMailboxes, useMe } from '@/lib/queries'

export const LIST = ['mailboxes', 'list']
let changes = 0
/** Shows it first and saves it. An older answer never takes back what was changed after it. */
export const patchMailbox = async (id: string, patch: Partial<MailboxView>) => {
  const mine = ++changes
  await qc.cancelQueries({ queryKey: LIST })
  qc.setQueryData<MailboxView[]>(LIST, old => old?.map(m => (m.id === id ? { ...m, ...patch } : patch.main ? { ...m, main: false } : m)))
  api.patch<MailboxView>(`/mailboxes/${id}`, patch).then(saved => { if (mine === changes) qc.setQueryData<MailboxView[]>(LIST, old => old?.map(m => (m.id === id ? saved : m))) }, putBack('mailboxes'))
}
/** Somebody's own is only theirs to open, connect and take off, and the team's is for owners and admins. */
export const mayEdit = (me: Me | undefined, m: MailboxView) => !me || me.alone || m.memberId === me.id || (!m.memberId && me.role !== 'member')
/** Where it is looked after: your own under My profile, the others in the list of mailboxes. */
export const placeOf = (me: Me, m: MailboxView) => (isOwn(m, me) ? MY_ACCOUNT : `/workflows?tab=mailboxes&box=${m.id}`)
export const isLookedInto = (m: Pick<MailboxView, 'provider' | 'readsMail'>) => m.provider !== 'resend' && m.readsMail
/** The mailboxes nobody has said yet whose emails come in from, right after they were connected. Only those that are yours to change. */
export function useAsking(enabled = true) { const me = useMe(), { data } = useMailboxes(enabled); return data?.filter(m => m.asksWhose && m.syncMail && mayEdit(me, m)) ?? [] }
