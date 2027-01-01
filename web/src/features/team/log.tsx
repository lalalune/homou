import { useInfiniteQuery } from '@tanstack/react-query'
import { format } from 'date-fns'
import { Download } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { itemsText, rightLabel, ROLES, SEES } from '@shared/people'
import { FIRST_ID, MEMBER_RIGHTS, type Right, type Role, type Sees, type TeamLogLine } from '@shared/team'
import type { ActivityView } from '@shared/types'
import { ContactLink } from '@/components/app/contact'
import { PersonAvatar, PersonPicker, usePeople } from '@/components/app/person'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { linkOf, useChanges, useDetail } from '@/features/contacts/activity-list'
import { save } from '@/features/dashboards/sheets'
import { api, qs, showError } from '@/lib/api'
import { dateTime, plural } from '@/lib/format'

const KINDS = {
  all: ['Everything', ''], in: ['Signing in', 'signed_in,signed_out,wrong_password,wrong_code,joined,password_changed,code_on,code_off,token_made,token_ended,not_me'], may: ['Roles and links', 'added,link_made,link_ended,changed,paused,resumed,left,back,looked_as,settings'],
  given: ['Given to somebody', 'given'], work: ['Changes and messages', ''],
} as const
const PAGE = 100

type Change = { from: unknown; to: unknown }
/** What an admin changed about somebody, in words. */
function changeText(detail: Record<string, unknown>): string {
  const c = detail as Partial<Record<'role' | 'sees' | 'rights' | 'email' | 'ringPhone' | 'aiCapUsd', Change>>, all: string[] = []
  if (c.role) all.push(`role from ${ROLES[c.role.from as Role]} to ${ROLES[c.role.to as Role]}`)
  if (c.sees) all.push(`sees "${SEES[c.sees.to as Sees]}" instead of "${SEES[c.sees.from as Sees]}"`)
  if (c.rights) {
    const has = (r: unknown, k: Right) => (r as Partial<Record<Right, boolean>>)[k] ?? MEMBER_RIGHTS.includes(k), keys = [...new Set([...Object.keys(c.rights.from as object), ...Object.keys(c.rights.to as object)])] as Right[], moved = keys.filter(k => has(c.rights!.from, k) !== has(c.rights!.to, k))
    const list = (on: boolean) => moved.filter(k => has(c.rights!.to, k) === on).map(k => `"${rightLabel(k)}"`).join(', ')
    if (list(true)) all.push(`may now ${list(true)}`)
    if (list(false)) all.push(`may not ${list(false)} any more`)
  }
  if (c.email) all.push(`email from ${c.email.from ?? 'none'} to ${c.email.to ?? 'none'}`)
  if (c.aiCapUsd) all.push(c.aiCapUsd.to === null ? 'no AI limit any more' : `AI limit $${c.aiCapUsd.to} a month`)
  if (c.ringPhone) all.push(c.ringPhone.to ? 'calls ring their own phone too' : 'calls do not ring their own phone')
  return all.join(', ')
}
/** One line as a sentence. `who` stands in front of it. */
function say({ what, detail: d, about }: TeamLogLine, name: (id: string | null) => string): string {
  const whom = name(about) || String(d?.name ?? 'somebody'), device = d?.device && d.device !== true ? ` with ${String(d.device)}` : ''
  switch (what) {
    case 'signed_in': return `signed in${device}${d?.spare !== undefined ? `, with a code for a lost phone. ${String(d.spare)} left` : ''}`
    case 'signed_out': return d?.device ? 'signed out another device' : 'signed out'
    case 'wrong_password': return 'was tried with a wrong password'
    case 'wrong_code': return 'was tried with a wrong code'
    case 'joined': return `joined${device}`
    case 'password_changed': return `chose a new password${d?.link ? ' with a link' : ''}`
    case 'code_on': return 'turned on the six-digit code'
    case 'code_off': return 'turned off the six-digit code'
    case 'token_made': return `made the API token "${String(d?.name ?? '')}"`
    case 'token_ended': return `revoked the API token "${String(d?.name ?? '')}"`
    case 'not_me': return `said that somebody else joined as ${whom}`
    case 'added': return `added ${whom}`
    case 'link_made': return `made a new link for ${whom}`
    case 'link_ended': return `took back the invitation of ${whom}`
    case 'changed': return `changed ${whom}: ${changeText(d ?? {})}`
    case 'paused': return `paused ${whom}`
    case 'resumed': return `let ${whom} back in`
    case 'left': return `took ${whom} out of the team`
    case 'back': return `brought ${whom} back`
    case 'looked_as': return `looked at the CRM as ${whom}`
    case 'given': return `gave ${itemsText((d?.counts ?? {}) as object) || 'something'} to ${about ? whom : 'several people, or nobody'}${d?.why === 'away' ? `, while ${name(d.fromId as string)} was away` : d?.why === 'leaving' ? `, when ${name(d.fromId as string)} left` : ''}`
    case 'deleted': return `deleted ${d?.text ? String(d.text) : 'something'}`
    case 'erased': return `deleted ${d?.text ? String(d.text) : 'something'} for good`
    case 'exported': return `exported ${d?.text ? String(d.text) : 'a list'}`
    case 'connected': return `connected ${String(d?.name ?? 'an account')}`
    case 'disconnected': return `disconnected ${String(d?.name ?? 'an account')}`
    case 'moved': return d?.to ? `started moving the CRM to ${String(d.to)}` : d?.copy ? 'went on with a copy that was downloaded' : d?.gone ? 'went on at the computer without the online copy' : 'brought the CRM back to the computer'
    case 'settings': return 'changed where new contacts go'
    default: return what.replaceAll('_', ' ')
  }
}

type Kind = keyof typeof KINDS
type Line = { id: string; at: number; who: string | null; team?: TeamLogLine; work?: ActivityView }
/** `skip`: how many from that very moment were there already, because a change to many is written down in one. */
type Next = { before: number; skip: number }
/** Nobody of the team did these, or the line "gave 4 contacts to Kim" says it already. */
const told = (a: ActivityView, kind: Kind) => (a.type === 'call' && /^(Missed|Voicemail)/.test(a.title)) || (a.type === 'assigned' && kind === 'all')
/** The team has one log and the work on contacts another. One page holds both, as far back as the shorter of the two reaches. */
async function load(kind: Kind, by: string | null, from?: Next): Promise<{ lines: Line[]; next?: Next }> {
  const [team, work] = await Promise.all([
    kind === 'work' ? [] : api.get<TeamLogLine[]>(`/team/log${qs({ who: by, what: KINDS[kind][1], before: from?.before })}`),
    kind === 'all' || kind === 'work' ? api.get<ActivityView[]>(`/activities${qs({ hand: true, by, limit: PAGE, ...from })}`) : [],
  ])
  const ends = [...(team.length < PAGE ? [] : [team.at(-1)!.at]), ...(work.length < PAGE ? [] : [work.at(-1)!.createdAt])], until = Math.max(0, ...ends), shown = work.filter(a => a.createdAt >= until)
  return {
    lines: [...team.filter(l => l.at >= until).map((l): Line => ({ id: l.id, at: l.at, who: l.who?.id ?? null, team: l })), ...shown.filter(a => !told(a, kind)).map((a): Line => ({ id: a.id, at: a.createdAt, who: a.memberId ?? FIRST_ID, work: a }))].sort((a, b) => b.at - a.at),
    ...(ends.length && { next: { before: until, skip: shown.filter(a => a.createdAt === until).length + (from?.before === until ? from.skip : 0) } }),
  }
}
/** The same thing done to many people at once is one line. */
const together = (lines: Line[]) => lines.reduce<(Line & { n: number })[]>((out, l) => {
  const last = out.at(-1)
  if (last?.work && l.work && last.who === l.who && last.work.title === l.work.title && last.work.contactId !== l.work.contactId && !l.work.meta.changes && last.at - l.at < 1000) last.n++; else out.push({ ...l, n: 1 })
  return out
}, [])

/** Who did what: sign-ins, roles, links, what was given away or deleted, and the work on contacts and opportunities. */
export function TeamLog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onOpenChange={o => { if (!o) onClose() }}>
      <SheetContent className="w-full gap-0 sm:max-w-lg"><Log /></SheetContent>
    </Sheet>
  )
}
/** More than anybody reads, and still quick. */
const MOST = 10_000
function Log() {
  const [kind, setKind] = useState<Kind>('all'), [by, setBy] = useState<string | null>(null), [saving, setSaving] = useState(false), { callIt, nameOf } = usePeople(), changesOf = useChanges()
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, refetch } = useInfiniteQuery({
    queryKey: ['team', 'log', kind, by], initialPageParam: undefined as Next | undefined, queryFn: ({ pageParam }) => load(kind, by, pageParam), getNextPageParam: page => page.next, refetchOnMount: 'always',
  })
  const lines = data && together(data.pages.flatMap(p => p.lines)), undo = (id: string) => api.post<{ back: number; left: number }>(`/assign/${id}/undo`).then(r => { toast(r.left ? `${r.back} went back. ${r.left} stay, because somebody changed them since.` : `${r.back} went back`); void refetch() }, showError)
  const saveAll = async () => {
    setSaving(true)
    try {
      const all: Line[] = []
      for (let next: Next | undefined, first = true; (first || next) && all.length < MOST; first = false) { const page = await load(kind, by, next); all.push(...page.lines); next = page.next }
      const who = (l: Line) => nameOf(l.who) || 'Somebody unknown', what = (l: Line) => (l.work ? l.work.title : l.who ? say(l.team!, nameOf) : 'tried an email nobody here has').replace(/^./, c => c.toUpperCase())
      const more = (l: Line) => (l.work ? changesOf(l.work).map(c => `${c.label} from ${c.from || 'nothing'} to ${c.to || 'nothing'}`).join(', ') : typeof l.team!.detail?.ip === 'string' ? l.team!.detail.ip : '')
      save(`log ${by ? nameOf(by) : ''} ${format(Date.now(), 'yyyy-MM-dd')}`, [['When', 'Who', 'What', 'Contact', 'Details'], ...all.slice(0, MOST).map(l => [format(l.at, 'yyyy-MM-dd HH:mm'), who(l), what(l), l.work?.contactName ?? '', more(l)])])
      toast(all.length < MOST ? `Saved ${plural(all.length, 'line')}` : `Saved the newest ${MOST.toLocaleString()} lines`)
    } catch (err) { showError(err) }
    setSaving(false)
  }
  return (
    <>
      <SheetHeader className="gap-2 border-b py-3"><SheetTitle>Log</SheetTitle><SheetDescription className="sr-only">Who did what in your team, newest first</SheetDescription>
        <div className="flex items-center gap-2">
          <PersonPicker aria-label="Whose" value={by} onChange={setBy} nobody="Everybody" past className="h-8 min-w-0 flex-1" />
          <Select value={kind} onValueChange={v => setKind(v as Kind)}><SelectTrigger size="sm" aria-label="What to show" className="min-w-0 flex-1"><SelectValue /></SelectTrigger><SelectContent align="end">{Object.entries(KINDS).map(([k, [label]]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}</SelectContent></Select>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Save as a spreadsheet" title="Save as a spreadsheet" disabled={saving || !lines?.length} onClick={() => void saveAll()}>{saving ? <Spinner /> : <Download />}</Button>
        </div>
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!lines ? <div className="space-y-3 p-4">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-9" />)}</div> : !lines.length && !hasNextPage ? <p className="p-8 text-center text-muted-foreground">Nothing yet</p> : (
          <ul className="divide-y">
            {lines.map(({ team: l, work, n, ...line }) => (
              <li key={line.id} className="flex items-start gap-3 px-4 py-2.5">
                <PersonAvatar id={line.who} className="mt-0.5" />
                {work ? <Work activity={work} n={n} name={callIt(line.who)} /> : l && <div className="min-w-0 flex-1"><p className="text-pretty wrap-anywhere"><span className="font-medium">{l.who ? callIt(l.who.id) : 'Somebody unknown'}</span> {l.who ? say(l, id => (callIt(id) === 'You' ? 'you' : nameOf(id))) : 'tried an email nobody here has'}</p><p className="text-xs text-muted-foreground tabular-nums">{dateTime(l.at)}{typeof l.detail?.ip === 'string' && l.detail.ip !== '127.0.0.1' && ` · ${l.detail.ip}`}{l.detail?.undone === true && ' · Taken back'}</p></div>}
                {l?.undoId && <Button variant="ghost" size="xs" className="shrink-0" onClick={() => void undo(l.undoId!)}>Undo</Button>}
              </li>
            ))}
          </ul>
        )}
        {hasNextPage && <div className="p-4 text-center"><Button variant="outline" size="sm" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>Show older</Button></div>}
      </div>
    </>
  )
}
/** Something done with a contact, a company or an opportunity, with what it said before and says now. */
function Work({ activity: a, n, name }: { activity: ActivityView; n: number; name: string }) {
  const link = linkOf(a), detail = useDetail(a)
  return (
    <div className="min-w-0 flex-1">
      <p className="text-pretty wrap-anywhere"><span className="font-medium">{name}</span> <span className="text-muted-foreground">·</span> {link ? <Link to={link} className="underline-offset-4 hover:underline">{a.title}</Link> : a.title}</p>
      {n === 1 && detail && <div className="text-[13px] text-muted-foreground">{detail}</div>}
      <p className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">{n > 1 ? `${n.toLocaleString()} contacts · ` : a.contactId && <><ContactLink id={a.contactId} name={a.contactName} className="text-foreground" /> · </>}{dateTime(a.createdAt)}</p>
    </div>
  )
}
