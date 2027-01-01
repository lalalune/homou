import { asc, eq } from 'drizzle-orm'
import type { Stale } from '../../shared/team.ts'
import type { ListSort, SmartList, SmartListView, Template } from '../../shared/types.ts'
import { db, smartLists, templates } from '../db/index.ts'
import { changed, currentActor } from '../lib/bus.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { getSetting, setSetting } from '../lib/settings.ts'
import { acting, assertOwn, nameOf } from './members.ts'
import { inOrder } from './search.ts'

/** Whoever makes a list or a template has it for themselves, and only they change it. What is everybody's needs the right to set things up. The door asks that too, but AI finds a list by its name. */
const askFirst = (row: { memberId: string | null } | undefined) => { if (row) assertOwn(row) }

const sorts = () => getSetting<Record<string, ListSort>>('list_sorts') ?? {}
export function listSmartLists(object?: SmartList['object']): SmartListView[] {
  const saved = sorts()
  return db.select().from(smartLists).where(object ? eq(smartLists.object, object) : undefined).orderBy(asc(smartLists.position), asc(smartLists.createdAt)).all().map(l => ({ ...l, sort: saved[l.id] ?? null }))
}
export function saveSmartList(input: Partial<SmartListView> & { id?: string }): SmartListView {
  const { sort, id, ...values } = input
  if (!id && !values.name?.trim()) throw new AppError('List needs a name')
  // An unknown id with everything in it is a deleted list coming back through Undo, so workflows that run on it still find it.
  const old = id ? db.select().from(smartLists).where(eq(smartLists.id, id)).get() : undefined, back = !!id && !!values.name && !!values.filters && !old
  askFirst(old)
  const row = !id || back
    ? db.insert(smartLists).values({ position: listSmartLists().length, memberId: currentActor().by, ...values, ...(back && { id }), name: values.name!, filters: values.filters ?? { match: 'all', conditions: [] } }).returning().get()
    : Object.keys(values).length ? db.update(smartLists).set(values).where(eq(smartLists.id, id)).returning().get() : old
  if (!row) throw notFound('List')
  if (sort !== undefined) { const { [row.id]: _old, ...rest } = sorts(); setSetting('list_sorts', sort ? { ...rest, [row.id]: sort } : rest) }
  changed('lists', 'tags', 'projects', 'segments')
  return { ...row, sort: sorts()[row.id] ?? null }
}
export function orderSmartLists(ids: string[]) {
  db.transaction(tx => ids.forEach((id, position) => tx.update(smartLists).set({ position }).where(eq(smartLists.id, id)).run()))
  changed('lists')
}
export function deleteSmartList(id: string) {
  askFirst(db.select({ memberId: smartLists.memberId }).from(smartLists).where(eq(smartLists.id, id)).get())
  db.delete(smartLists).where(eq(smartLists.id, id)).run()
  const { [id]: _gone, ...rest } = sorts()
  setSetting('list_sorts', rest)
  changed('lists', 'tags', 'projects', 'segments')
}

export const listTemplates = (channel?: Template['channel']) => db.select().from(templates).where(channel ? eq(templates.channel, channel) : undefined).orderBy(inOrder(templates.name)).all()
/**
 * For what is saved as a whole. Whoever has an older one open is asked first, or one of the two would lose their work without a word. `row`: how it is now. The same
 * person in two windows is not asked, and neither is anybody while there is no team.
 */
export function assertFresh(row: { editedId: string | null; editedAt: number | null }, openedAt: number | undefined) {
  const me = acting()
  if (me && openedAt && row.editedAt && row.editedAt > openedAt && row.editedId !== me.id) throw new AppError(`${nameOf(row.editedId)} changed this since you opened it`, { status: 409, code: 'stale', data: { by: nameOf(row.editedId), at: row.editedAt } satisfies Stale })
}
/** Written down with every save of the whole. Nothing while there is no team. */
export const edited = () => { const { by } = currentActor(); return by ? { editedId: by, editedAt: Date.now() } : {} }
const templateBy = (id: string) => db.select({ memberId: templates.memberId, editedId: templates.editedId, editedAt: templates.editedAt }).from(templates).where(eq(templates.id, id)).get()
export function saveTemplate({ openedAt, ...input }: Partial<Template> & { id?: string; openedAt?: number }) {
  if (!input.id && (!input.name?.trim() || !input.channel)) throw new AppError('Template needs a name')
  const old = input.id ? templateBy(input.id) : undefined
  askFirst(old)
  if (old) assertFresh(old, openedAt)
  const row = input.id
    ? db.update(templates).set({ ...input, ...edited() }).where(eq(templates.id, input.id)).returning().get()
    : db.insert(templates).values({ memberId: currentActor().by, ...input, name: input.name!, channel: input.channel! }).returning().get()
  if (!row) throw notFound('Template')
  changed('templates')
  return row
}
export function deleteTemplate(id: string) { askFirst(templateBy(id)); db.delete(templates).where(eq(templates.id, id)).run(); changed('templates') }
