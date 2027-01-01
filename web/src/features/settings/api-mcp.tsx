import { useMutation, useQuery } from '@tanstack/react-query'
import { KeyRound, Plus } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useConfirm } from '@/components/app/confirm'
import { EmptyState } from '@/components/app/page'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { api } from '@/lib/api'
import { ago } from '@/lib/format'
import { at } from '@/lib/place'
import { putBack, queryClient, useMe } from '@/lib/queries'
import { signsIn } from './sections'
import { CopyText } from './widget-install'

type Mode = 'always_ask' | 'follow_user'
type Token = { id: string; name: string; outboundMode: Mode; lastUsedAt: number | null; revokedAt: number | null }
type Made = Token & { token: string }

const MODES: Record<Mode, { name: string; about: string; short: string }> = {
  follow_user: { name: 'Work without asking', about: 'It can text and email people, start automations and delete things in your name. Nobody is asked first.', short: 'Works without asking' },
  always_ask: { name: 'Ask me first', about: 'It can look things up, add and edit contacts, companies, opportunities, tasks, notes, projects and segments, prepare automations that are off, lock contacts and add to your never-email list. Anything else, such as a text or an email, waits under For review until you say yes.', short: 'Asks you first' },
}

export function ApiMcpSettings() {
  const { data, error, refetch } = useQuery({ queryKey: ['tokens'], queryFn: () => api.get<Token[]>('/tokens') }), confirm = useConfirm(), me = useMe()
  const [making, setMaking] = useState(false), tokens = data?.filter(t => !t.revokedAt)
  const revoke = async (t: Token) => {
    if (!await confirm({ title: `Revoke "${t.name}"?`, description: 'Whatever uses this token is cut off at once. To let it back in, create a new one.', action: 'Revoke', destructive: true })) return
    queryClient.setQueryData<Token[]>(['tokens'], old => old?.filter(x => x.id !== t.id))
    api.del(`/tokens/${t.id}`).catch(putBack('tokens'))
  }
  if (error && !tokens) return <div className="flex items-center gap-3"><p className="flex-1 text-muted-foreground">{error.message}</p><Button size="sm" variant="outline" onClick={() => void refetch()}>Try again</Button></div>
  if (!tokens) return <div className="max-w-2xl space-y-2"><Skeleton className="h-9 w-32" /><Skeleton className="h-28" /></div>
  const create = <Button onClick={() => setMaking(true)}><Plus />Create token</Button>
  return (
    <div className="max-w-2xl space-y-4">
      {tokens.length ? (
        <>
          {create}
          <ul className="divide-y rounded-lg border">
            {tokens.map(t => (
              <li key={t.id} className="flex items-center gap-3 px-4 py-2.5">
                <span className="min-w-0 flex-1"><span className="block truncate font-medium">{t.name}</span><span className="block text-[13px] text-muted-foreground">{MODES[t.outboundMode].short}, {t.lastUsedAt ? `last used ${ago(t.lastUsedAt)}` : 'not used yet'}</span></span>
                <Button variant="ghost" size="sm" aria-label={`Revoke ${t.name}`} className="text-muted-foreground" onClick={() => void revoke(t)}>Revoke</Button>
              </li>
            ))}
          </ul>
          {signsIn(me) && <p className="text-[13px] text-pretty text-muted-foreground">All of them end when you choose a new password or sign out everywhere else.</p>}
        </>
      ) : <EmptyState icon={KeyRound} title="Nothing is connected yet" description="Give an AI app such as Claude or Cursor, or a script of your own, a token. It works like a key that you can take back at any time.">{create}</EmptyState>}
      <Dialog open={making} onOpenChange={setMaking}>{making && <NewToken onDone={() => setMaking(false)} />}</Dialog>
    </div>
  )
}

function NewToken({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState(''), [mode, setMode] = useState<Mode>('follow_user')
  const create = useMutation({ mutationFn: () => api.post<Made>('/tokens', { name: name.trim(), outboundMode: mode }) }), made = create.data
  const submit = (e: FormEvent) => { e.preventDefault(); if (name.trim() && !create.isPending) create.mutate() }
  if (made) return <Connect made={made} onDone={onDone} />
  return (
    <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
      <DialogHeader><DialogTitle>Create a token</DialogTitle><DialogDescription>Give every app its own, so you can cut off one without the others.</DialogDescription></DialogHeader>
      <form onSubmit={submit} className="space-y-4">
        <div><label htmlFor="token-name" className="mb-1.5 block text-[13px] font-medium">Name</label><Input id="token-name" autoFocus maxLength={120} placeholder="Claude on my laptop" value={name} onChange={e => setName(e.target.value)} /></div>
        <div>
          <p id="token-mode" className="mb-1.5 text-[13px] font-medium">What it may do</p>
          <RadioGroup value={mode} onValueChange={v => setMode(v as Mode)} aria-labelledby="token-mode" className="grid gap-2">
            {(Object.keys(MODES) as Mode[]).map(m => (
              <label key={m} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3.5 transition-colors hover:bg-muted/40 has-data-[state=checked]:border-brand has-data-[state=checked]:bg-brand-soft/50">
                <span className="min-w-0 flex-1"><span className="block font-medium">{MODES[m].name}</span><span className="mt-0.5 block text-[13px] text-pretty text-muted-foreground">{MODES[m].about}</span></span>
                <RadioGroupItem value={m} className="mt-0.5" />
              </label>
            ))}
          </RadioGroup>
          <p className="mt-2 text-[13px] text-pretty text-muted-foreground">It only ever sees what you see. Neither kind can buy anything, change a password or change your team.</p>
        </div>
        <DialogFooter><Button type="button" variant="outline" onClick={onDone}>Cancel</Button><Button type="submit" disabled={!name.trim() || create.isPending}>{create.isPending && <Spinner />}Create token</Button></DialogFooter>
      </form>
    </DialogContent>
  )
}

const json = (value: unknown) => JSON.stringify(value, null, 2)
const APPS: { key: string; label: string; how: string; text: (address: string, header: string) => string }[] = [
  { key: 'claude', label: 'Claude Code', how: 'Open a terminal, paste this line and press Enter. Claude Code knows Homou from the next time you start it.', text: (address, header) => `claude mcp add --scope user --transport http homou ${address} --header "Authorization: ${header}"` },
  { key: 'codex', label: 'Codex', how: 'In your home folder, open the file config.toml in the folder .codex. Add this at its end, save it and start Codex again.', text: (address, header) => `[mcp_servers.homou]\nurl = "${address}"\nhttp_headers = { "Authorization" = "${header}" }` },
  { key: 'cursor', label: 'Cursor', how: 'In the settings of Cursor, look for MCP and add a new server. Paste this into the file that opens and save it. If other servers are in it already, add only the part called homou.', text: (address, header) => json({ mcpServers: { homou: { url: address, headers: { Authorization: header } } } }) },
  { key: 'vscode', label: 'VS Code', how: 'Open the Command Palette and choose "MCP: Open User Configuration". Paste this into the file that opens and save it. If other servers are in it already, add only the part called homou.', text: (address, header) => json({ servers: { homou: { type: 'http', url: address, headers: { Authorization: header } } } }) },
  { key: 'other', label: 'Another app or a script', how: 'An app needs the address of the MCP server and a header. A script sends the same header to every address under /api.', text: (address, header) => `${address}\nAuthorization: ${header}` },
]
function Connect({ made, onDone }: { made: Made; onDone: () => void }) {
  const [key, setKey] = useState('claude'), app = APPS.find(a => a.key === key)!, address = location.origin.replace('//localhost', '//127.0.0.1') + at('/api/mcp'), text = app.text(address, `Bearer ${made.token}`)
  return (
    <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg" onInteractOutside={e => e.preventDefault()}>
      <DialogHeader><DialogTitle>Connect "{made.name}"</DialogTitle><DialogDescription>The token is in the text below. It is only shown now, so copy it before you close this.</DialogDescription></DialogHeader>
      <div className="min-w-0 space-y-3">
        <Select value={key} onValueChange={setKey}><SelectTrigger aria-label="App" className="w-full"><SelectValue /></SelectTrigger><SelectContent>{APPS.map(a => <SelectItem key={a.key} value={a.key}>{a.label}</SelectItem>)}</SelectContent></Select>
        <p className="text-pretty text-muted-foreground">{app.how}</p>
        <pre className="rounded-lg border bg-muted/50 px-3.5 py-3 font-mono text-[13px] leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</pre>
        {address.includes('//127.0.0.1') && <p className="text-[13px] text-pretty text-muted-foreground">This works for apps on this computer, while Homou is open.</p>}
      </div>
      <DialogFooter><Button variant="outline" onClick={onDone}>Done</Button><CopyText key={key} text={text} variant="default" size="default" /></DialogFooter>
    </DialogContent>
  )
}
