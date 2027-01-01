import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FileUp, ShieldBan, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { blockAgain, blockedName, isHashed, type Blocked } from '@shared/campaigns'
import { decodeCsv, readCsv } from '@shared/csv'
import { EmptyState } from '@/components/app/page'
import { SearchInput } from '@/components/app/search-input'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { toBlock } from '@/features/workflows/email-text'
import { api, showError } from '@/lib/api'
import { dayLabel, plural } from '@/lib/format'
import { putBack } from '@/lib/queries'

const WHY: Record<Blocked['reason'], string> = { unsubscribed: 'Asked to stop', bounced: 'Address does not work', manual: 'Added by you', competitor_conflict: 'Competitor conflict' }
const SHOWN = 200, KEY = ['workflows', 'never-email']
export const useNeverEmail = () => useQuery({ queryKey: KEY, queryFn: () => api.get<Blocked[]>('/blocklist') })
/** "3 addresses and 2 whole companies". */
export const sayBlock = (values: string[]) => { const people = values.filter(v => v.includes('@')).length, domains = values.length - people; return [people && plural(people, 'address', 'addresses'), domains && plural(domains, 'whole company', 'whole companies')].filter(Boolean).join(' and ') }
/** Who nothing automatic may write to: single addresses and whole companies. */
export function NeverEmail() {
  const { data: rows, error, refetch } = useNeverEmail(), qc = useQueryClient()
  const [text, setText] = useState(''), [search, setSearch] = useState('')
  const values = [...new Set(text.toLowerCase().split(/[\s,;]+/).map(v => v.replace(/^(https?:\/\/(www\.)?|www\.|@)|\/.*$/g, '')).filter(Boolean))], good = values.filter(v => /^([^\s@]+@)?[a-z\d-]+(\.[a-z\d-]+)+$/.test(v))
  const add = useMutation({ mutationFn: (list: string[]) => api.post<Blocked[]>('/blocklist', { values: list }), onSuccess: (all, list) => { qc.setQueryData(KEY, all); setText(''); setFile(null); toast.success(`${plural(list.length, 'entry', 'entries')} blocked`) } })
  const [file, setFile] = useState<{ name: string; values: string[] } | null>(null), input = useRef<HTMLInputElement>(null)
  const read = async (picked: File) => {
    let values: string[] = []
    try { const { headers, rows } = readCsv(decodeCsv(await picked.arrayBuffer())); values = toBlock([headers, ...rows]) } catch { /* said below */ }
    if (values.length) setFile({ name: picked.name, values })
    else toast.error(`No addresses or domains in "${picked.name}"`, { description: 'Pick a CSV or text file with one of them in each row.' })
  }
  const remove = (b: Blocked) => {
    qc.setQueryData<Blocked[]>(KEY, old => old?.filter(x => x.id !== b.id))
    api.del(`/blocklist/${b.id}`).then(() => toast(`${blockedName(b)} can be written to again`, { action: { label: 'Undo', onClick: () => void api.post('/blocklist', blockAgain(b)).catch(showError) } }), putBack('workflows'))
  }
  const needle = search.trim().toLowerCase(), found = rows?.filter(b => blockedName(b).toLowerCase().includes(needle))
  return (
    <div className="grid items-start gap-x-10 gap-y-6 @4xl:grid-cols-[22rem_minmax(0,1fr)]">
      <div className="space-y-6">
        <form className="space-y-2" onSubmit={e => { e.preventDefault(); if (good.length) add.mutate(good) }}>
          <label htmlFor="block" className="block font-medium">Never write to</label>
          <p className="text-[13px] text-pretty text-muted-foreground">An address blocks one person. A domain like example.com blocks everyone there. People who unsubscribe or bounce are added by themselves. Automations and agents never write to them, except to answer someone who just wrote to you and never unsubscribed.</p>
          <Textarea id="block" rows={2} value={text} placeholder="dana@example.com, example.org" onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !text.includes('\n')) && !e.shiftKey) { e.preventDefault(); if (good.length) add.mutate(good) } }} />
          <div className="flex items-center gap-3"><p className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">{values.length > good.length ? `Not an address or domain: ${values.filter(v => !good.includes(v)).slice(0, 3).join(', ')}` : ''}</p><input ref={input} type="file" accept=".csv,.txt,.tsv,text/csv,text/plain" className="hidden" aria-label="A file with addresses or domains" onChange={e => { const [picked] = e.target.files ?? []; e.target.value = ''; if (picked) void read(picked) }} /><Button type="button" size="sm" variant="ghost" onClick={() => input.current?.click()}><FileUp />Import a list</Button><Button size="sm" variant="outline" disabled={!good.length || add.isPending}>Block{good.length > 1 && ` ${good.length.toLocaleString()}`}</Button></div>
        </form>
        {file && (
          <section aria-label="From your file" className="flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3">
            <div className="min-w-48 flex-1"><p className="truncate font-medium" title={file.name}>{sayBlock(file.values)} in {file.name}</p><p className="truncate text-[13px] text-muted-foreground">{file.values.slice(0, 5).join(', ')}</p></div>
            <div className="flex gap-2"><Button size="sm" variant="ghost" onClick={() => setFile(null)}>Cancel</Button><Button size="sm" disabled={add.isPending} onClick={() => add.mutate(file.values)}>Block {file.values.length === 1 ? 'it' : 'them'}</Button></div>
          </section>
        )}
      </div>
      {error && !rows ? <EmptyState icon={ShieldBan} title="The never-email list did not load" description={error.message}><Button variant="outline" onClick={() => void refetch()}>Try again</Button></EmptyState>
        : !rows || !found ? <div className="space-y-2"><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
        : !rows.length ? <EmptyState icon={ShieldBan} title="Nobody is blocked" description="Add your current customers here if they should never get a cold email." /> : (
          <section aria-label="Blocked" className="space-y-2">
            <div className="flex items-center justify-between gap-3"><h3 className="font-medium">Blocked <span className="font-normal text-muted-foreground tabular-nums">{rows.length.toLocaleString()}</span></h3>{rows.length > 8 && <SearchInput placeholder="Search" value={search} onChange={setSearch} className="sm:w-52" />}</div>
            {!found.length ? <p className="py-6 text-center text-[13px] text-muted-foreground">Nothing matches "{search}".</p> : (
              <ul className="divide-y rounded-lg border">
                {found.slice(0, SHOWN).map(b => (
                  <li key={b.id} className="flex items-center gap-3 py-2 pr-2 pl-3">
                    <span className="min-w-0 flex-1 truncate">{blockedName(b)}{!isHashed(b) && !b.value.includes('@') && <span className="text-muted-foreground">, everyone there</span>}</span>
                    <span className="shrink-0 text-[13px] text-muted-foreground max-sm:hidden">{WHY[b.reason]}, {dayLabel(b.createdAt).replace(/^To|^Ye/, t => t.toLowerCase())}</span>
                    {b.sticky ? <span className="shrink-0 pr-1 text-[13px] text-muted-foreground">Permanent</span> : <Button variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={`Unblock ${blockedName(b)}`} title="Unblock" onClick={() => remove(b)}><X /></Button>}
                  </li>
                ))}
              </ul>
            )}
            {found.length > SHOWN && <p className="text-center text-[13px] text-muted-foreground">Showing the first {SHOWN}. Search to find the others.</p>}
          </section>
        )}
    </div>
  )
}
