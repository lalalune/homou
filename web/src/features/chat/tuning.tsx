import { Gauge, Zap } from 'lucide-react'
import { EFFORT_NAMES, type Effort, type Model } from '@shared/models'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { usePref } from '@/lib/queries'
import { EFFORT_PREF, RUSH_PREF, tuned } from './store'

export function useTuning(model: Model | undefined) {
  const [effort, setEffort] = usePref<Effort | null>(EFFORT_PREF, null), [rush, setRush] = usePref(RUSH_PREF, false)
  return { ...tuned(model, effort, rush), setEffort, setRush, usual: model?.tier === 'best' ? 'medium' as const : 'low' as const }
}

export function Tuning({ model }: { model: Model }) {
  const { effort, rush, usual, setEffort, setRush } = useTuning(model), levels = model.efforts ?? []
  if (levels.length < 2 && !model.rush) return null
  return (
    <div className="shrink-0 space-y-2.5 border-t px-3 py-2.5">
      {levels.length > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <span className="text-[13px]">Thinking</span>
          <ToggleGroup type="single" variant="outline" size="sm" value={effort ?? usual} onValueChange={v => { if (v) setEffort(v === usual ? null : v as Effort) }} aria-label="How much it thinks">
            {levels.map(level => <ToggleGroupItem key={level} value={level} className="px-2.5 text-xs font-normal data-[state=on]:font-medium">{EFFORT_NAMES[level]}</ToggleGroupItem>)}
          </ToggleGroup>
        </div>
      )}
      {model.rush && (
        <label className="flex items-center justify-between gap-3">
          <span className="text-[13px]">Faster answers<span className="block text-xs text-muted-foreground">Costs twice as much</span></span>
          <Switch size="sm" checked={rush} onCheckedChange={setRush} />
        </label>
      )}
    </div>
  )
}

export function TuningTag({ model }: { model: Model }) {
  const { effort, rush, usual } = useTuning(model), level = effort !== usual && effort, says = [level && `${EFFORT_NAMES[level]} thinking`, rush && 'Faster answers'].filter(Boolean).join(', ')
  if (!says) return null
  return <span data-tuned role="img" aria-label={says} title={says} className="flex shrink-0 items-center gap-1 text-foreground">{level && <Gauge className="size-3.5" />}{rush && <Zap className="size-3.5" />}</span>
}
