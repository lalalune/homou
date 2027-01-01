import { useQuery } from '@tanstack/react-query'
import { Building2, Ellipsis, KanbanSquare, Trash2, UserRoundPlus } from 'lucide-react'
import { useDeferredValue } from 'react'
import type { CompanyView } from '@shared/types'
import { EmptyState } from '@/components/app/page'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ActivityList } from '@/features/contacts/activity-list'
import { PanelSkeleton } from '@/features/contacts/contact-panel'
import { Section } from '@/features/contacts/contact-sections'
import { bringBack } from '@/features/deleted/data'
import { WasDeleted, wasDeleted } from '@/features/deleted/was-deleted'
import { NOT_SAID, useAssignKey, useGoneWords, useMay } from '@/features/records/assign'
import { useDraft } from '@/features/records/draft'
import { AddFoot, SheetFoot, SheetHead, useAdd } from '@/features/records/sheet'
import { useSheet } from '@/features/records/sheets'
import { api, qs } from '@/lib/api'
import { plural } from '@/lib/format'
import { useActiveProject } from '@/lib/queries'
import { CompanyDetails } from './company-details'
import { CompanySections } from './company-sections'
import { deleteCompany, useCompany, type CompanyPatch } from './data'
import { CompanyPeople } from './people'

const EMPTY: CompanyView = { id: '', name: '', website: null, domain: null, phone: null, email: null, industry: null, description: null, address1: null, city: null, state: null, postalCode: null, country: null, projectId: null, segmentId: null, assignedId: NOT_SAID, custom: {}, createdAt: 0, updatedAt: 0, contactCount: 0, openValueCents: 0 }

/** Everything about one company in the side sheet. With the id "new" it is the same sheet, empty and ready to type in. */
export default function CompanySheet({ id }: { id: string }) {
  const isNew = id === 'new', { tab, close, open, add: start } = useSheet()
  const { data, isError, error } = useCompany(isNew ? null : id)
  const draft = useDraft<CompanyPatch>('company'), { projectId } = useActiveProject(), may = useMay(), gone = useGoneWords()('company')
  useAssignKey(() => (isNew || tab !== 'details' ? null : `company:${id}`))
  const c = isNew ? { ...EMPTY, projectId, ...draft.values, custom: draft.values.custom ?? {} } as CompanyView : data
  const name = useDeferredValue(isNew ? draft.values.name?.trim() ?? '' : ''), website = isNew ? draft.values.website ?? '' : ''
  const { data: existing = [] } = useQuery({ queryKey: ['companies', 'existing', name, website], queryFn: () => api.get<(CompanyView & { deleted?: true })[]>(`/companies/existing${qs({ name, website })}`), enabled: name.length > 1 || !!website, placeholderData: prev => prev })
  const matches = name.length > 1 || website ? existing : []
  const add = useAdd<CompanyView>('company', 'companies', draft, () => Object.fromEntries(Object.entries(draft.read()).filter(([k, v]) => k === 'assignedId' || k === 'projectId' || (v !== '' && v != null))), !!draft.values.name?.trim())
  if (isError && !c) return <><SheetHead kind="company" id={id} title="Company" />{wasDeleted(error) ? <WasDeleted id={id} what="company" className="m-auto" /> : <EmptyState icon={Building2} className="m-auto" title={(error as { code?: string }).code === 'not_found' ? gone.title : 'Could not load this company'} description={(error as { code?: string }).code === 'not_found' ? gone.description : error.message}><Button variant="outline" onClick={close}>Close</Button></EmptyState>}</>
  return (
    <>
      <SheetHead kind="company" id={id} title={isNew ? 'New company' : c?.name ?? 'Company'} tabs={isNew ? undefined : ['details', 'activity']} page={isNew ? undefined : `/companies/${id}`} menu={c && !isNew && may('delete') && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="More actions" title="More"><Ellipsis /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end"><DropdownMenuItem variant="destructive" onSelect={() => void deleteCompany(c).then(ok => { if (ok) close() })}><Trash2 />Delete company</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
      )} />
      <div className="@container min-h-0 flex-1 overflow-y-auto" onKeyDown={add.onKeyDown}>
        {!c ? <PanelSkeleton /> : tab === 'activity' && !isNew ? <div className="p-4"><ActivityList companyId={id} /></div> : (
          <>
            <div className="border-b p-4 last:border-b-0"><CompanyDetails company={c} draft={isNew ? draft.change : undefined} onEnter={() => add.submit()} /></div>
            {!isNew && <><Section id="people" title="People" count={c.contactCount}><CompanyPeople company={c} /></Section><CompanySections companyId={id} /></>}
          </>
        )}
      </div>
      {isNew ? (
        <AddFoot kind="company" label="Add company" add={add} kept={draft.kept} notice={!!matches.length && (
          <div role="status" className="space-y-1 border-b bg-muted/40 px-4 py-2.5">
            <p className="text-[13px] text-muted-foreground">{matches[0].deleted ? 'You deleted this one. It can come back, with everything there was' : 'Already in your companies'}</p>
            {matches.map(m => (
              <div key={m.id} className="flex items-center gap-2.5 py-1">
                <span className="grid size-8 shrink-0 place-items-center rounded-md border bg-background text-muted-foreground"><Building2 className="size-4" /></span>
                <span className="min-w-0 flex-1"><span className="block truncate font-medium">{m.name}</span><span className="block truncate text-xs text-muted-foreground">{[m.website, plural(m.contactCount, 'person', 'people')].filter(Boolean).join(' · ')}</span></span>
                {m.deleted ? <Button size="sm" variant="outline" onClick={() => void bringBack([m.id]).then(ok => { if (ok) open('company', m.id) })}>Bring back</Button> : <Button size="sm" variant="outline" onClick={() => open('company', m.id)}>Open</Button>}
              </div>
            ))}
          </div>
        )} />
      ) : c && may('write') && (
        <SheetFoot>
          <Button variant="outline" size="sm" onClick={() => start('contact', { companyId: id, companyName: c.name })}><UserRoundPlus />Add person</Button>
          <Button variant="outline" size="sm" onClick={() => start('deal', { companyId: id, companyName: c.name })}><KanbanSquare />Add opportunity</Button>
        </SheetFoot>
      )}
    </>
  )
}
