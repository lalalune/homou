import { arrayMove, useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight, ChevronDown, Copy, Lock, Pencil, Plus, Trash2, UsersRound } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import type { SmartListView } from '@shared/types'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { api, showError } from '@/lib/api'
import { useMay } from '@/features/records/assign'
import { putBack, queryClient, useMe, usePref } from '@/lib/queries'
import { cn } from '@/lib/utils'
import { SortableList } from './sortable'

const KEY = ['lists', 'contact']
/** The order everybody sees belongs to whoever may set things up. The others have one of their own. */
export function useSmartLists() {
  const query = useQuery({ queryKey: KEY, queryFn: () => api.get<SmartListView[]>('/lists?object=contact') }), [order] = usePref<string[]>('list_order', []), own = !useMay()('setup'), at = (id: string) => { const i = order.indexOf(id); return i < 0 ? order.length : i }
  return { ...query, data: own ? query.data?.toSorted((a, b) => at(a.id) - at(b.id)) : query.data }
}
/** Everything a list remembers. */
export type ListContents = Pick<SmartListView, 'filters' | 'columns' | 'sort'>

const TAB = 'relative flex h-10 shrink-0 items-center gap-1 px-2.5 text-sm whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset'
const ACTIVE = 'font-medium text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-brand'

/** The tab next to all contacts, for people who are only here because an automation writes to them. */
export const COLD = 'cold'
export function SmartListTabs({ lists, active, onSelect, contents }: { lists: SmartListView[]; active: string | null; onSelect: (id: string | null) => void; contents: ListContents | null }) {
  const { data: cold } = useQuery({ queryKey: ['contacts', 'cold'], queryFn: () => api.get<{ count: number }>('/contacts/cold') })
  const [renaming, setRenaming] = useState<string | null>(null), me = useMe(), may = useMay(), team = !!me && !me.alone, [, saveOrder] = usePref<string[]>('list_order', [])
  /** Your own ones, and with the right also what is everybody's. */
  const mine = (l: SmartListView) => !team || l.memberId === me.id || (!l.memberId && may('setup'))
  const share = (l: SmartListView, shared: boolean) => void api.patch(`/lists/${l.id}`, { shared }).then(() => toast(shared ? `Your whole team has the list "${l.name}" now` : `Only you have the list "${l.name}" now`), showError)
  const reorder = (ids: string[]) => {
    if (!may('setup')) return saveOrder(ids)
    queryClient.setQueryData<SmartListView[]>(KEY, old => ids.map(id => old?.find(l => l.id === id)).filter(l => l !== undefined))
    api.post('/lists/order', { ids }).catch(putBack('lists'))
  }
  const create = async (body: Partial<SmartListView>) => { const made = await api.post<SmartListView>('/lists', { object: 'contact', ...body }); onSelect(made.id); return made }
  const remove = async (list: SmartListView) => {
    try { await api.del(`/lists/${list.id}`) } catch (err) { return showError(err) }
    onSelect(null)
    const { name, filters, columns, sort, position } = list
    toast(`Deleted the list "${name}"`, { description: 'The people in it are still here.', action: { label: 'Undo', onClick: () => void api.post('/lists', { id: list.id, object: 'contact', name, filters, columns, sort, position, shared: !list.memberId }).then(() => onSelect(list.id), showError) } })
  }
  return (
    <div className="flex shrink-0 items-center overflow-x-auto border-b px-2 [scrollbar-width:none]" role="tablist" aria-label="Smart lists">
      <button type="button" role="tab" aria-selected={!active} className={cn(TAB, !active && ACTIVE)} onClick={() => onSelect(null)}>All contacts</button>
      <button type="button" role="tab" aria-selected={active === COLD} title="People who are only here because an automation writes to them" className={cn(TAB, active === COLD && ACTIVE)} onClick={() => onSelect(COLD)}>Cold leads{!!cold?.count && <span className="font-normal text-muted-foreground tabular-nums">{cold.count.toLocaleString()}</span>}</button>
      <SortableList horizontal ids={lists.map(l => l.id)} onReorder={reorder}>
        {lists.map((l, i) => (
          <ListTab key={l.id} list={l} active={l.id === active} onSelect={() => onSelect(l.id)} renaming={renaming === l.id} onRenamed={name => { setRenaming(null); if (name && name !== l.name) { queryClient.setQueryData<SmartListView[]>(KEY, old => old?.map(x => (x.id === l.id ? { ...x, name } : x))); api.patch(`/lists/${l.id}`, { name }).catch(putBack('lists')) } }}>
            {team && l.memberId && <DropdownMenuLabel className="flex items-center gap-1.5 text-xs font-normal text-muted-foreground"><Lock className="size-3" />Only you</DropdownMenuLabel>}
            {mine(l) && <DropdownMenuItem onSelect={() => setRenaming(l.id)}><Pencil />Rename</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => void create({ name: `${l.name} copy`, filters: l.filters, columns: l.columns, sort: l.sort }).catch(showError)}><Copy />Duplicate</DropdownMenuItem>
            {i > 0 && <DropdownMenuItem onSelect={() => reorder(arrayMove(lists.map(x => x.id), i, i - 1))}><ArrowLeft />Move left</DropdownMenuItem>}
            {i < lists.length - 1 && <DropdownMenuItem onSelect={() => reorder(arrayMove(lists.map(x => x.id), i, i + 1))}><ArrowRight />Move right</DropdownMenuItem>}
            {team && mine(l) && <DropdownMenuItem onSelect={() => share(l, !!l.memberId)}>{l.memberId ? <><UsersRound />Share with the team</> : <><Lock />Keep it for myself</>}</DropdownMenuItem>}
            {mine(l) && <><DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => void remove(l)}><Trash2 />Delete list</DropdownMenuItem></>}
          </ListTab>
        ))}
      </SortableList>
      {active !== COLD && contents && (
        <SaveListPopover onSave={name => create({ name, ...contents })}>
          <Button variant="ghost" size="icon-xs" aria-label="Save this view as a new list" title="Save this view as a new list" className="ml-1 text-muted-foreground"><Plus className="size-3.5" /></Button>
        </SaveListPopover>
      )}
    </div>
  )
}
function ListTab({ list, active, onSelect, renaming, onRenamed, children }: { list: SmartListView; active: boolean; onSelect: () => void; renaming: boolean; onRenamed: (name: string | null) => void; children: ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: list.id, disabled: renaming })
  if (renaming) return <Input autoFocus aria-label="List name" defaultValue={list.name} className="mx-1 h-7 w-40 shrink-0" onFocus={e => e.target.select()} onBlur={e => onRenamed(e.target.value.trim())} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') onRenamed(null) }} />
  return (
    <div ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn('relative flex shrink-0 items-center', active && ACTIVE, isDragging && 'z-10 rounded-md bg-accent')}>
      <button type="button" {...attributes} {...listeners} role="tab" aria-selected={active} className={cn(TAB, active && 'pr-1 text-foreground')} onClick={onSelect}>{list.name}</button>
      {active && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-xs" aria-label={`Options for ${list.name}`} className="mr-1 size-5 text-muted-foreground"><ChevronDown /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start" onCloseAutoFocus={e => e.preventDefault()}>{children}</DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
export function SaveListPopover({ onSave, children, align = 'start' }: { onSave: (name: string) => Promise<unknown>; children: ReactNode; align?: 'start' | 'end' }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(''), [saving, setSaving] = useState(false)
  const save = () => { setSaving(true); onSave(name.trim()).then(() => setOpen(false), showError).finally(() => setSaving(false)) }
  return (
    <Popover open={open} onOpenChange={o => { setOpen(o); setName('') }}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent className="w-72 p-3" align={align}>
        <form className="space-y-2" onSubmit={e => { e.preventDefault(); if (name.trim() && !saving) save() }}>
          <Input autoFocus aria-label="List name" placeholder="Name this list" value={name} onChange={e => setName(e.target.value)} />
          <p className="text-xs text-muted-foreground">Keeps the filters, columns and sorting you see now. People join and leave it by themselves.</p>
          <Button size="sm" type="submit" className="w-full" disabled={!name.trim() || saving}>Save list</Button>
        </form>
      </PopoverContent>
    </Popover>
  )
}
