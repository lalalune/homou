import { Check, ChevronDown, ChevronsUpDown, CircleAlert, Plus } from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { COMPANIES, COMPANY, GOOD_FOR, limitsOf, priceWords, unfit, type CompanyState, type Model, type ModelChoice, type ModelId, type ModelsView, type ModelTier, type ModelUse } from '@shared/models'
import { NEEDS } from '@shared/needs'
import { hasWords } from '@shared/words'
import { BrandLogo } from '@/components/app/brand-logo'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useGo } from '@/features/needs/use-need'
import { dayLabel } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useOwnsAi, useWhyOff } from '@/features/ai/data'
import { connected, resolve, shortName, useModels } from './data'

/** Where an AI is connected, in Settings. */
export const CONNECT_AI = NEEDS.ai.to
const FOLLOWS: Record<ModelTier, { label: string; hint: string }> = {
  smart: { label: 'Default', hint: 'Changes with your settings' },
  fast: { label: 'Quick jobs', hint: 'Fast and cheap' },
  best: { label: 'Best', hint: 'The strongest one of your default company' },
}
/** With this many there is a box to search in. */
const MANY = 8, AT_ONCE = 60

type Look = { id?: string; 'aria-label'?: string; tag?: ReactNode; more?: ReactNode; /** quiet: a word in a row of buttons. field: like any other setting. */ look?: 'field' | 'quiet'; disabled?: boolean; className?: string }
type Props = Look & { value: ModelChoice; onChange: (choice: ModelChoice) => void; /** What it has to be able to do here. */ use?: ModelUse; /** The ones that go along with the settings. */ follows?: ModelTier[] }
/** Which model to use, the same everywhere: every connected company with its models, what they are good for, cost and cannot do. */
export function ModelPicker({ value, onChange, use = 'tools', follows = ['smart'], ...look }: Props) {
  const { data: view } = useModels()
  return <Picker view={view} value={value} use={use} onPick={v => { if (v) onChange(v) }} first={follows.map(tier => ({ value: tier, label: FOLLOWS[tier].label, hint: `${view?.uses[tier] ? `${resolve(view, tier).name} now. ` : ''}${FOLLOWS[tier].hint}` }))} {...look} />
}
/** For the settings themselves: a model, or nothing, and then the CRM picks one. */
export function DefaultPicker({ tier, onPick, ...look }: Look & { tier: 'smart' | 'fast'; onPick: (id: ModelId | null) => void }) {
  const { data: view } = useModels(), hint = tier === 'smart' ? 'A good one for everyday work, from what you have connected' : 'The quick one of your default company'
  return <Picker view={view} value={view?.chosen[tier] ?? null} shown={tier} use={tier === 'smart' ? 'tools' : 'words'} onPick={v => onPick(v as ModelId | null)} first={[{ value: null, label: 'Choose for me', hint }]} {...look} />
}

type Row = { value: ModelChoice | null; label: string; hint: string }
function Picker({ view, value, shown = value ?? 'smart', first, use, onPick, look = 'field', id, disabled, className, tag, more, 'aria-label': label = 'Model' }: Look & { view: ModelsView | undefined; value: ModelChoice | null; /** What the button says when nothing is chosen. */ shown?: ModelChoice; first: Row[]; use: ModelUse; onPick: (v: ModelChoice | null) => void }) {
  const [open, setOpen] = useState(false), [search, setSearch] = useState(''), [all, setAll] = useState<string[]>([])
  const now = resolve(view, shown), on = connected(view), follows = first.find(f => f.value === value), box = useRef<HTMLDivElement>(null), go = useGo(), mine = useOwnsAi(), why = useWhyOff()
  // Whatever is open here waits, and you come back to it.
  if (view && !on.length && !mine) return look === 'quiet' ? null : <p id={id} className={cn('text-[13px] text-pretty text-muted-foreground', className)}>{why}</p>
  if (view && !on.length) return <Button asChild variant={look === 'quiet' ? 'ghost' : 'outline'} size={look === 'quiet' ? 'sm' : 'default'} className={cn(look === 'quiet' ? 'rounded-lg px-2 font-normal text-muted-foreground' : 'w-full justify-start font-normal', className)}><Link id={id} to={CONNECT_AI} onClick={e => { e.preventDefault(); go('ai') }}><Plus />{NEEDS.ai.action}</Link></Button>
  const pick = (v: ModelChoice | null) => { setOpen(false); if (v !== value) onPick(v) }
  const says = now.gone ? `${now.name} is not there any more` : now.state?.problem?.message
  const trigger = (
    <Button id={id} type="button" role="combobox" aria-label={`${label}: ${follows ? `${follows.label}, ` : ''}${now.name}`} title={says ?? undefined} disabled={disabled || !view} variant={look === 'quiet' ? 'ghost' : 'outline'} size={look === 'quiet' ? 'sm' : 'default'}
      onKeyDown={e => { if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true) } }}
      className={cn('min-w-0 font-normal disabled:opacity-100', look === 'quiet' ? 'gap-1.5 rounded-lg px-2 text-muted-foreground' : 'w-full justify-between', className)}>
      <span className="flex min-w-0 items-center gap-2">
        {now.company && <BrandLogo brand={now.company} className="size-4" />}
        <span className={cn('truncate', now.gone && 'text-warning')}>{now.short || <span className="invisible">Sonnet 5.6</span>}</span>
        {says && <CircleAlert className="size-3.5 text-warning" />}
        {tag}
        {look === 'field' && follows && <span className="shrink-0 text-muted-foreground">{follows.label}</span>}
      </span>
      {look === 'quiet' ? <ChevronDown className="opacity-60" /> : <ChevronsUpDown className="opacity-50" />}
    </Button>
  )
  const typed = search.trim(), searching = (view?.models.length ?? 0) > MANY
  const found = (c: CompanyState) => {
    const mine = view!.models.filter(m => m.company === c.key)
    if (typed) return { mine, rows: mine.filter(m => hasWords(`${COMPANY[c.key].name} ${COMPANY[c.key].by} ${shortName(m)} ${m.id} ${lineOf(m)}`, typed)) }
    return { mine, rows: all.includes(c.key) ? mine : mine.filter(m => m.top || m.id === now.id) }
  }
  const groups = on.map(c => ({ c, ...found(c) })).filter(g => !typed || g.rows.length)
  return (
    <Popover open={open} onOpenChange={o => { setOpen(o); if (o) { setSearch(''); setAll([]) } }} modal>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent ref={box} align={look === 'quiet' ? 'end' : 'start'} collisionPadding={8} className="flex max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[min(24rem,calc(100vw-1rem))] flex-col p-0"
        // A phone would bring up its keyboard, over half of the list.
        onOpenAutoFocus={e => { requestAnimationFrame(() => box.current?.querySelector('[aria-checked=true]')?.scrollIntoView({ block: 'center' })); if (!searching || matchMedia('(pointer: coarse)').matches) { e.preventDefault(); box.current?.querySelector<HTMLElement>('[cmdk-root]')?.focus() } }}>
        <Command shouldFilter={false} defaultValue={follows ? String(follows.value) : now.id ?? undefined} className="min-h-0 outline-none" label="Models">
          {searching && <CommandInput placeholder={`Search ${view!.models.length} models`} value={search} onValueChange={setSearch} />}
          <CommandList className="max-h-none min-h-0 flex-1">
            <CommandEmpty>No model like that</CommandEmpty>
            {!typed && first.length > 0 && <><CommandGroup>{first.map(f => <Item key={String(f.value)} value={String(f.value)} on={f.value === value} title={f.label} line={f.hint} onPick={() => pick(f.value)} />)}</CommandGroup><CommandSeparator /></>}
            {!typed && now.gone && <CommandGroup><Item value="gone" on title={now.name} line={now.company && !now.state?.connected ? `${COMPANY[now.company].name} is not connected any more. Choose another one.` : 'It is not offered any more. Choose another one.'} onPick={() => {}} disabled /></CommandGroup>}
            {groups.map(({ c, mine, rows }) => (
              <CommandGroup key={c.key} heading={<Heading c={c} />}>
                {rows.slice(0, AT_ONCE).map(m => { const no = unfit(m, use); return <Item key={m.id} value={m.id} on={!follows && m.id === now.id} title={shortName(m)} line={no ?? lineOf(m)} side={no || c.mode !== 'key' ? undefined : priceWords(m)} disabled={!!no} onPick={() => pick(m.id)} /> })}
                {rows.length > AT_ONCE && <p className="px-2 py-1.5 pl-8 text-xs text-muted-foreground">{rows.length - AT_ONCE} more. Search to find them.</p>}
                {!typed && !all.includes(c.key) && mine.length > rows.length && <CommandItem value={`all ${c.key}`} onSelect={() => setAll(a => [...a, c.key])} className="pl-8 text-[13px] text-muted-foreground">{mine.length - rows.length} more from {COMPANY[c.key].name}</CommandItem>}
                {!mine.length && <p className="px-2 py-1.5 pl-8 text-xs text-pretty text-muted-foreground">{c.key === 'ollama' ? 'No model is installed in Ollama yet.' : 'Its list of models has not come in yet.'}</p>}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
        {more}
        {mine && <div className="flex shrink-0 items-center gap-1 border-t p-1">
          {on.length < COMPANIES.length && <Button asChild variant="ghost" size="sm" className="font-normal text-muted-foreground"><Link to={CONNECT_AI} onClick={() => setOpen(false)}><Plus />Connect another AI</Link></Button>}
          {first.some(f => f.value) && <Button asChild variant="ghost" size="sm" className="ml-auto font-normal text-muted-foreground"><Link to="/settings/ai" onClick={() => setOpen(false)}>Change the default</Link></Button>}
        </div>}
      </PopoverContent>
    </Popover>
  )
}
/** What a model is good for, and what it cannot do. */
export const lineOf = (m: Model) => [m.tier && GOOD_FOR[m.tier], ...limitsOf(m), m.endsOn && `Goes away on ${dayLabel(Date.parse(`${m.endsOn}T12:00`))}`].filter(Boolean).join('. ')

const Heading = ({ c }: { c: CompanyState }) => (
  <span className="flex items-center gap-2 text-foreground"><BrandLogo brand={c.key} className="size-3.5" />{COMPANY[c.key].name}
    <span className={cn('ml-auto truncate font-normal', c.problem ? 'text-warning' : 'text-muted-foreground')}>{c.problem ? PROBLEM[c.problem.code] : c.mode === 'signin' ? `Using your ${COMPANY[c.key].name} plan` : c.mode === 'local' ? 'Free, on this computer' : ''}</span>
  </span>
)
const PROBLEM: Record<NonNullable<CompanyState['problem']>['code'], string> = { plan_limit: 'Limit reached', credits: 'Out of credit', signin: 'Signed out', key: 'Key not accepted', offline: 'Cannot be reached', overloaded: 'Very busy' }

function Item({ value, on, title, line, side, disabled, onPick }: { value: string; on: boolean; title: ReactNode; line: string; side?: string; disabled?: boolean; onPick: () => void }) {
  return (
    <CommandItem value={value} disabled={disabled} aria-checked={on} onSelect={onPick} className="items-start">
      <Check className={cn('mt-0.5 text-foreground', !on && 'opacity-0')} />
      <span className="min-w-0 flex-1"><span className="flex items-baseline gap-2"><span className="min-w-0 flex-1 wrap-anywhere">{title}</span>{side && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{side}</span>}</span>{line && <span className="block text-xs text-pretty text-muted-foreground">{line}</span>}</span>
    </CommandItem>
  )
}
