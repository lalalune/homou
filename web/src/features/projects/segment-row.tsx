import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DetailRow } from '@/features/contacts/detail-fields'
import { useSegments } from '@/lib/queries'

const NONE = '__none__'

export function SegmentRow({ value, projectId, onChange }: { value: string | null | undefined; projectId?: string | null; onChange: (segmentId: string | null) => void }) {
  const { data: segments = [] } = useSegments({ projectId: projectId ?? undefined, includeIgnored: true })
  if (!segments.length && !value) return null
  return (
    <DetailRow label="Segment" empty={!value}>
      <Select value={value ?? NONE} onValueChange={v => onChange(v === NONE ? null : v)}>
        <SelectTrigger aria-label="Segment" className="w-full">
          <SelectValue placeholder="None" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>None</SelectItem>
          {segments.map(s => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
        </SelectContent>
      </Select>
    </DetailRow>
  )
}

export function SegmentFilter({ value, projectId, onChange }: { value: string | null; projectId?: string | null; onChange: (segmentId: string | null) => void }) {
  const { data: segments = [] } = useSegments({ projectId: projectId ?? undefined })
  if (!segments.length && !value) return null
  const current = segments.find(s => s.id === value)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="font-normal">
          <span className="text-muted-foreground">Segment</span>
          <span>{current?.name ?? 'All'}</span>
          <ChevronDown className="opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={value ?? NONE} onValueChange={v => onChange(v === NONE ? null : v)}>
          <DropdownMenuRadioItem value={NONE}>All segments</DropdownMenuRadioItem>
          {segments.map(s => <DropdownMenuRadioItem key={s.id} value={s.id}>{s.name}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
