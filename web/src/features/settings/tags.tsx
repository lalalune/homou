import { useMutation } from '@tanstack/react-query'
import { Ellipsis, Merge, Plus, Tag as TagIcon, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import type { Tag } from '@shared/types'
import { useConfirm } from '@/components/app/confirm'
import { EmptyState } from '@/components/app/page'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { NameInput } from '@/features/contacts/name-input'
import { api, showError, type ApiError } from '@/lib/api'
import { plural, usesText } from '@/lib/format'
import { queryClient, useTags } from '@/lib/queries'
import { cn } from '@/lib/utils'

type Row = Tag & { contactCount: number; workflowCount?: number; listCount?: number }
const COLORS: [string, string][] = [['#64748b', 'Grey'], ['#ef4444', 'Red'], ['#f97316', 'Orange'], ['#eab308', 'Yellow'], ['#22c55e', 'Green'], ['#14b8a6', 'Teal'], ['#3b82f6', 'Blue'], ['#6366f1', 'Indigo'], ['#a855f7', 'Purple'], ['#ec4899', 'Pink']]
/** Who has this tag, as the contacts list understands it. */
const listUrl = (id: string) => `/contacts?filters=${encodeURIComponent(JSON.stringify({ match: 'all', conditions: [{ field: 'contact.tag_ids', op: 'includes_any', value: [id] }] }))}`

export function TagSettings() {
  const { data, isPending } = useTags()
  const tags = data as Row[] | undefined
  const confirm = useConfirm()
  const [search, setSearch] = useState('')
  const [merging, setMerging] = useState<Row | null>(null)
  const create = useMutation({ mutationFn: (n: string) => api.post<Tag>('/tags', { name: n }), onSuccess: () => setSearch('') })
  const merge = async (from: Row, into: Row) => {
    setMerging(null)
    if (!(await confirm({ title: `Merge "${from.name}" into "${into.name}"?`, description: `${plural(from.contactCount, 'person', 'people')} with "${from.name}" will have "${into.name}" instead. Lists and automations follow along. This cannot be undone.`, action: 'Merge' }))) return
    api.post(`/tags/${from.id}/merge`, { intoId: into.id }).catch(showError)
  }
  const patch = (tag: Row, body: Partial<Tag>) => {
    const before = queryClient.getQueryData<Row[]>(['tags'])
    queryClient.setQueryData<Row[]>(['tags'], old => old?.map(t => (t.id === tag.id ? { ...t, ...body } : t)))
    api.patch(`/tags/${tag.id}`, body).catch((err: ApiError) => {
      queryClient.setQueryData(['tags'], before)
      const other = err.code === 'tag_exists' && before?.find(t => t.id === err.data.tagId)
      if (other) void merge(tag, other)
      else showError(err)
    })
  }
  const remove = async (tag: Row) => {
    const uses = [tag.contactCount && `It comes off ${plural(tag.contactCount, 'person', 'people')}.`, usesText(tag)].filter(Boolean).join(' ')
    if (!(await confirm({ title: `Delete the tag "${tag.name}"?`, description: `${uses || 'Nobody has it.'} This cannot be undone.`, action: 'Delete', destructive: true }))) return
    api.del(`/tags/${tag.id}`).catch(showError)
  }
  const typed = search.trim()
  const taken = tags?.some(t => t.name.toLowerCase() === typed.toLowerCase())
  const add = (e: FormEvent) => { e.preventDefault(); if (typed && !taken) create.mutate(typed) }
  if (isPending) return <div className="cols-104 gap-2">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-11" />)}</div>
  const shown = tags!.filter(t => t.name.toLowerCase().includes(typed.toLowerCase()))
  return (
    <div className="space-y-4">
      <form onSubmit={add} className="flex max-w-2xl gap-2">
        <Input aria-label="Find or add a tag" placeholder={tags!.length ? 'Find a tag, or type a new one' : 'New tag, like VIP or Newsletter'} value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setSearch('') }} />
        <Button type="submit" variant="outline" disabled={!typed || taken || create.isPending}><Plus />Add tag</Button>
      </form>
      {!tags!.length ? <EmptyState icon={TagIcon} title="No tags yet" description="Tags group people any way you like. Lists and automations can then use them." /> : !shown.length ? <p className="py-6 text-center text-muted-foreground">No tag called "{typed}" yet. Press Enter to add it.</p> : (
        <ul className="cols-104 overflow-hidden rounded-lg border *:-mr-px *:-mb-px *:border-r *:border-b">
          {shown.map(t => (
            <li key={t.id} className="flex h-11 items-center gap-1 px-2">
              <ColorPicker name={t.name} value={t.color} onChange={color => patch(t, { color })} />
              <NameInput value={t.name} label={`Name of ${t.name}`} onSave={n => patch(t, { name: n })} />
              {!!t.workflowCount && <span className="shrink-0 px-2 text-xs text-muted-foreground max-sm:hidden">{plural(t.workflowCount, 'automation')}</span>}
              {t.contactCount ? <Link to={listUrl(t.id)} className="shrink-0 px-2 text-xs text-muted-foreground tabular-nums underline-offset-4 hover:text-foreground hover:underline">{plural(t.contactCount, 'person', 'people')}</Link> : <span className="shrink-0 px-2 text-xs text-muted-foreground">Nobody</span>}
              <DropdownMenu>
                <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-xs" aria-label={`Options for ${t.name}`} className="text-muted-foreground"><Ellipsis /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem disabled={tags!.length < 2} onSelect={() => setMerging(t)}><Merge />Merge into another tag</DropdownMenuItem><DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => void remove(t)}><Trash2 />Delete tag</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={!!merging} onOpenChange={o => { if (!o) setMerging(null) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Merge "{merging?.name}" into</DialogTitle><DialogDescription>Everyone who has it gets the tag you pick.</DialogDescription></DialogHeader>
          <Command className="rounded-md border"><CommandInput placeholder="Find a tag" /><CommandList><CommandEmpty>No tag found</CommandEmpty><CommandGroup>{tags!.filter(t => t.id !== merging?.id).map(t => <CommandItem key={t.id} value={t.name} onSelect={() => void merge(merging!, t)}><span className="size-2 rounded-full" style={{ background: t.color }} /><span className="truncate">{t.name}</span><span className="ml-auto text-xs text-muted-foreground tabular-nums">{t.contactCount}</span></CommandItem>)}</CommandGroup></CommandList></Command>
        </DialogContent>
      </Dialog>
    </div>
  )
}
function ColorPicker({ name, value, onChange }: { name: string; value: string; onChange: (color: string) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><Button variant="ghost" size="icon-xs" aria-label={`Color of ${name}`}><span className="size-3 rounded-full" style={{ background: value }} /></Button></PopoverTrigger>
      <PopoverContent align="start" className="grid w-auto grid-cols-5 gap-1 p-2">
        {COLORS.map(([hex, label]) => <button key={hex} type="button" aria-label={label} title={label} aria-pressed={value === hex} onClick={() => { onChange(hex); setOpen(false) }} className={cn('grid size-7 place-items-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50', value === hex && 'bg-accent ring-1 ring-border')}><span className="size-4 rounded-full" style={{ background: hex }} /></button>)}
      </PopoverContent>
    </Popover>
  )
}
