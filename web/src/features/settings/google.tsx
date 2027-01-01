import { useQuery } from '@tanstack/react-query'
import { Check, ChevronRight, Circle, Plus } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { isOwn, type MailboxView } from '@shared/campaigns'
import { MY_ACCOUNT } from '@shared/connections'
import type { GoogleStatus } from '@shared/views'
import { GoogleLogo } from '@/components/app/brand-logo'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Skeleton } from '@/components/ui/skeleton'
import { ByItself } from '@/features/needs/by-itself'
import { useNow } from '@/hooks/use-now'
import { api, showError } from '@/lib/api'
import { queryClient as qc, useMe } from '@/lib/queries'
import { AccountRow, Choice, MyMailboxes, PublishApp, TeamAddress, useOpenRow } from './google-account'
import { GoogleSetup, NewSecret } from './google-setup'
import { CopyLine, openGoogle, SignInStatus, WorkspaceDialog, useGoogle } from './google-sign-in'

/** What there is once for the whole business. Everybody's own account stands under My profile. `here`: in the opening there is no other page to go to, so it is connected right here. */
export function GoogleSettings({ here }: { here?: boolean }) {
  const { data: google, error, refetch } = useGoogle(), { data: accounts } = useQuery({ queryKey: ['mailboxes', 'list'], queryFn: () => api.get<MailboxView[]>('/mailboxes'), refetchInterval: 60_000, select: all => all.filter(m => m.provider === 'google') })
  const [replacing, setReplacing] = useState(false), ready = google?.app.ready, was = useRef(ready), next = useRef<HTMLDivElement>(null)
  // The file is here and all steps have folded up, so what comes next is brought to where the eyes are.
  useEffect(() => { if (was.current === false && ready) next.current?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); was.current = ready }, [ready])
  if (error && !google) return <div className="flex items-center gap-3"><p className="flex-1 text-muted-foreground">{error.message}</p><Button size="sm" variant="outline" onClick={() => void refetch()}>Try again</Button></div>
  if (!google || !accounts) return <Skeleton className="h-40" />
  const { app } = google, broken = !app.ready && accounts.length > 0
  return (
    <div className="space-y-5">
      {broken && !replacing && <NewSecret app={app} onReplace={() => setReplacing(true)} />}
      {!here && !app.ready && !accounts.length && <p className="text-pretty text-muted-foreground">Here you set up Google once for the whole business. Your own email and calendar stand under <Link to={MY_ACCOUNT} className="text-foreground underline-offset-4 hover:underline">My profile</Link>.</p>}
      {replacing ? <GoogleSetup app={app} replace onDone={() => setReplacing(false)} onCancel={() => setReplacing(false)} />
        : !accounts.length ? (
          <GoogleSetup key={app.clientId} app={app}>
            <div ref={next} className="space-y-4">
              {here ? <MyMailboxes /> : <p className="text-pretty text-muted-foreground">Google lets your Homou in now. Your own email and calendar are next, under My profile.</p>}
              <div className="flex flex-wrap gap-2">{!here && <ConnectOwn />}<Button type="button" size="sm" variant="ghost" onClick={() => setReplacing(true)}>Use another app</Button></div>
            </div>
          </GoogleSetup>
        ) : <Business google={google} accounts={accounts} onReplace={() => setReplacing(true)} />}
      <ByItself by="email" />
    </div>
  )
}
const ConnectOwn = () => <Button asChild size="sm"><Link to={MY_ACCOUNT}><GoogleLogo className="size-4" />Connect your own account</Link></Button>

/** How many of the inboxes are in view before somebody asks for the rest. */
const FEW = 3
function Business({ google, accounts, onReplace }: { google: GoogleStatus; accounts: MailboxView[]; onReplace: () => void }) {
  useNow()
  const me = useMe(), team = !!me && !me.alone, { app } = google, mine = me ? accounts.filter(m => isOwn(m, me)) : []
  const shared = accounts.filter(m => !m.memberId && !mine.includes(m)), [all, setAll] = useState(false), shown = all ? shared : shared.filter((m, i) => i < FEW || m.problem || m.asksWhose), more = shared.length - shown.length
  const [open, setOpen] = useOpenRow(m => shared.includes(m)), [allow, setAllow] = useState(false)
  const set = (patch: Partial<Pick<GoogleStatus, 'signatureFromCrm' | 'inviteGuests'>>) => {
    qc.setQueryData<GoogleStatus>(['google', 'status'], old => old && { ...old, ...patch })
    api.patch('/google/settings', patch).catch(err => { showError(err); void qc.invalidateQueries({ queryKey: ['google', 'status'] }) })
  }
  return (
    <>
      <ul className="divide-y rounded-lg border">
        <Half there={app.ready && app.done.published !== false} title="The Google app" text={!app.ready ? 'It needs a new secret.' : app.done.published === false ? 'Not published yet, so Google signs every account out after 7 days. Publish it, then sign in once more.' : app.personal ? 'Lets in the one account that made it.' : 'Made once for the whole business. Every account signs in with it.'}>
          {app.ready && app.done.published === false && <PublishApp />}
        </Half>
        <Half there={mine.length > 0 && !mine.some(m => m.fix === 'sign_in')} title="Your own account" text={mine.length ? `${new Intl.ListFormat('en').format(mine.map(m => m.email))}. ${team ? 'Everybody connects their own under My profile.' : 'You change it under My profile.'}` : 'Not connected yet. Your email and calendar come in with it.'}>
          {mine.length ? <Button asChild size="sm" variant="outline"><Link to={MY_ACCOUNT}>Open My profile</Link></Button> : app.ready && <ConnectOwn />}
        </Half>
      </ul>
      {(team || app.redirectUri === google.teamUri?.url) && <TeamAddress />}
      <section aria-labelledby="shared-inboxes" className="space-y-3">
        <div><h5 id="shared-inboxes" className="font-medium">Shared inboxes</h5><p className="text-[13px] text-pretty text-muted-foreground">Addresses of the business, such as info@example.com. {team ? 'Everybody in the team can write from them.' : 'Once you have a team, everybody can write from them.'} Automations send from them too.</p></div>
        {shown.length > 0 && (
          <ul className="divide-y rounded-lg border">
            {shown.map(m => <AccountRow key={m.id} account={m} several main={m.main} open={open === m.id} onOpen={() => setOpen(open === m.id ? null : m.id)} />)}
            {more > 0 && <li><button type="button" onClick={() => setAll(true)} className="w-full rounded-b-lg px-3.5 py-2.5 text-left text-[13px] text-muted-foreground outline-none hover:bg-muted/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">Show {more} more</button></li>}
          </ul>
        )}
        <SignInStatus />
        {app.ready && (app.personal
          ? <div className="flex flex-wrap items-center gap-x-4 gap-y-2"><p className="min-w-56 flex-1 text-[13px] text-pretty text-muted-foreground">Your Google app only lets in the account that made it. For more inboxes, make one that lets everyone in.</p><Button size="sm" variant="outline" onClick={onReplace}>Make another app</Button></div>
          : <div className="flex flex-wrap items-center gap-2"><Button size="sm" variant="outline" onClick={() => openGoogle()}><Plus />Add a shared inbox</Button><Button asChild size="sm" variant="ghost" className="text-muted-foreground"><Link to="/workflows?tab=mailboxes">Mailboxes for automations</Link></Button></div>)}
      </section>
      <Collapsible className="border-t pt-4">
        <CollapsibleTrigger className="group -mx-1 flex items-center gap-1 rounded-md px-1 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"><ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />More options</CollapsibleTrigger>
        <CollapsibleContent className="space-y-4 pt-4">
          <Choice label="Add my signature" hint={<>Goes under every email you send from here, unless a mailbox has its own. <Link to="/settings/profile#signature" className="text-foreground underline-offset-4 hover:underline">Edit signature</Link></>} checked={google.signatureFromCrm} onChange={signatureFromCrm => set({ signatureFromCrm })} />
          <Choice label="Email calendar invitations" hint="Google emails people when you book, move or cancel their appointment. They never see your notes. Your own reminders work either way." checked={google.inviteGuests} disabled={!google.syncCalendar} onChange={inviteGuests => set({ inviteGuests })} />
          {app.clientId && (
            <div className="space-y-2.5">
              <div><p className="font-medium">Your Google app</p><p className="text-[13px] text-pretty text-muted-foreground">Every account signs in with it. {app.personal ? 'It is in Personal mode, for one account.' : 'A Workspace that blocks it has to allow this client ID once.'}</p><CopyLine text={app.clientId} label="Copy the client ID" /></div>
              <div className="flex flex-wrap gap-2">{!app.personal && <Button size="sm" variant="outline" onClick={() => setAllow(true)}>Allow it in a Workspace</Button>}<Button size="sm" variant="ghost" onClick={onReplace}>Use another app</Button></div>
            </div>
          )}
        </CollapsibleContent>
      </Collapsible>
      <WorkspaceDialog open={allow} onOpenChange={setAllow} />
    </>
  )
}
/** One of the two halves that have to be there before email and calendar work. */
function Half({ there, title, text, children }: { there: boolean; title: string; text: string; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-3">
      {there ? <Check aria-label="There" className="size-4 shrink-0 text-success" /> : <Circle aria-label="Missing" className="size-4 shrink-0 text-muted-foreground/60" />}
      <div className="min-w-48 flex-1"><p className="font-medium">{title}</p><p className="text-[13px] text-pretty wrap-anywhere text-muted-foreground">{text}</p></div>
      {children}
    </li>
  )
}
