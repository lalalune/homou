import { and, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import type { WorkflowPerson } from '../../shared/campaigns.ts'
import type { WaitFor, Workflow, WorkflowGraph, WorkflowLog, WorkflowRun, WorkflowStep } from '../../shared/types.ts'
import type { WorkflowRunView } from '../../shared/views.ts'
import { emailSteps, stepDef, teamTitle, titleOfStep, triggerDef } from '../../shared/workflows.ts'
import { aiRuns, approvals, db, emailSends, seesDeleted, withDeleted, workflowLogs, workflowPeople, workflowRuns, workflows, workflowVersions } from '../db/index.ts'
import { ai } from '../lib/ai-hooks.ts'
import { changed, currentActor } from '../lib/bus.ts'
import { notFound } from '../lib/errors.ts'
import { getSetting, setSetting } from '../lib/settings.ts'
import { notify } from '../services/activity.ts'
import { contactsById, findContact } from '../services/contacts.ts'
import { buildContext } from '../services/context.ts'
import { locate } from './graph.ts'
import { keepers } from './team.ts'
import { sayDuration } from './time.ts'

/** What a run remembers between steps. */
export type Vars = {
  steps?: Record<string, Record<string, unknown>>
  /** The message merge tags read from: the one that started the run, then the latest reply it waited for. */
  messageId?: string | null
  /** Kept here as well because deleting an appointment clears it from the run. */
  appointmentId?: string | null
  /** A deleted appointment's details, so a cancellation text can still name the time. */
  snapshot?: Record<string, any>
  /** What the current step wrote down while it waits. Cleared when the run moves on. */
  state?: Record<string, any>
  /** Saved just before something leaves the CRM. Still here after a restart means nobody knows whether it went out. `again`: asking for it again is safe, because Sent is looked at first. */
  started?: { stepId: string; at: number; id: string; again?: boolean }
  /** When this run last wrote to the contact. */
  sentAt?: number
  /** Replies up to here were already used by an earlier step. */
  seen?: number
  /** Skip messages until the next wait. */
  mute?: boolean
  /** Steps in a row without waiting, and jumps in total. Both stop a loop that never ends. */
  burst?: number
  jumps?: number
  /** How often it went to another step. An email in a loop is a new one every time, so unlike the two above it never starts over. */
  laps?: number
  /** Changes a test run would have made, by path, so its later conditions see them. */
  pretend?: Record<string, unknown>
}
export const varsOf = (run: WorkflowRun) => run.vars as Vars
/** The deal that started this run. Its goals are about that one only, because another deal has a run of its own. */
export const dealOf = (run: WorkflowRun) => (triggerDef(String(run.trigger.type))?.scopes.includes('opportunity') ? run.opportunityId : null)
export const GOING = ['active', 'waiting'] as const
/** For services, which the engine needs itself. Filled in by engine.ts and answers.ts. */
export const engine = { recover: (_which: SQL) => {}, asksToStop: (_text: string) => false, stopFor: (_contactId: string, _reason: string) => {} }

/** Looked up at every step of every run, so each of these is only put together once. */
const workflowBy = db.select().from(workflows).where(eq(workflows.id, sql.placeholder('id'))).prepare(), versionBy = db.select().from(workflowVersions).where(eq(workflowVersions.id, sql.placeholder('id'))).prepare()
/** Whether a question also finds what is deleted is settled when it is put together, so for these there are two. */
const twice = <T>(put: () => T) => { const usual = put(), all = withDeleted(put); return () => (seesDeleted() ? all : usual) }
const runBy = twice(() => db.select().from(workflowRuns).where(eq(workflowRuns.id, sql.placeholder('id'))).prepare())
const personBy = twice(() => db.select().from(workflowPeople).where(and(eq(workflowPeople.workflowId, sql.placeholder('workflowId')), eq(workflowPeople.contactId, sql.placeholder('contactId')))).prepare())
export const findWorkflow = (id: string) => workflowBy.get({ id })
export const getWorkflow = (id: string): Workflow => { const row = findWorkflow(id); if (!row) throw notFound('Automation'); return row }
/** What the CRM writes down by itself. The list is sorted by what the owner changed last, so this does not count as a change. */
export function setWorkflow(id: string, patch: Partial<Workflow>) { db.update(workflows).set({ updatedAt: sql`${workflows.updatedAt}`, ...patch }).where(eq(workflows.id, id)).run(); changed('workflows') }
/** The steps people go through now. Before it is turned on, that is the draft. */
export const liveGraph = (w: Workflow): WorkflowGraph => (w.versionId && getVersion(w.versionId)?.graph) || w.draft
export const getVersion = (id: string) => versionBy.get({ id })
export const getRun = (id: string) => runBy().get({ id })

/** Whom a run is about, as a person of its automation. */
export const findPerson = (workflowId: string, contactId: string | null | undefined): WorkflowPerson | undefined => (contactId ? personBy().get({ workflowId, contactId }) : undefined)
export const setPerson = (id: string, patch: Partial<WorkflowPerson>) => { if (db.update(workflowPeople).set(patch).where(eq(workflowPeople.id, id)).run().changes) changed('workflows') }
/** They were added, by hand, from a list or by another automation, and their emails go out a few at a time. Whoever a trigger brings gets everything right away. */
export const isPaced = (w: Pick<Workflow, 'settings'>, run: Pick<WorkflowRun, 'trigger'>) => !!w.settings.sending && ['manual', 'workflow'].includes(String(run.trigger.type))

/** Only touches a run that is still going, so stopping or deleting it in the meantime always wins. False means it was. Whoever is not put in line here is not in line. */
export function saveRun(id: string, patch: Partial<WorkflowRun>) {
  const { changes } = db.update(workflowRuns).set({ turnAt: null, ...patch }).where(and(eq(workflowRuns.id, id), inArray(workflowRuns.status, [...GOING]))).run()
  if (changes) changed('workflow-runs', 'workflows')
  if (changes && patch.status && !GOING.some(s => s === patch.status)) goOnWithOther(id)
  return changes > 0
}
/** One run is over. Every appointment has one of its own, and as long as another one goes on, that is where they are. */
function goOnWithOther(id: string) {
  // Not there any more when this step has just deleted them.
  const { contactId, workflowId, test } = getRun(id) ?? {}
  if (test || !contactId || !workflowId) return
  const other = db.select({ id: workflowRuns.id }).from(workflowRuns).where(and(eq(workflowRuns.workflowId, workflowId), eq(workflowRuns.contactId, contactId), eq(workflowRuns.test, false), inArray(workflowRuns.status, [...GOING]))).orderBy(desc(workflowRuns.createdAt), sql`rowid desc`).limit(1).get()
  if (other) db.update(workflowPeople).set({ runId: other.id }).where(and(eq(workflowPeople.workflowId, workflowId), eq(workflowPeople.contactId, contactId), eq(workflowPeople.runId, id))).run()
}
export const wait = (run: WorkflowRun, vars: Vars, resumeAt: number | null, waitFor: WaitFor = { type: 'time' }, turnAt: number | null = null) => saveRun(run.id, { status: 'waiting', resumeAt, waitFor, turnAt, vars })
export function finish(run: WorkflowRun, status: 'completed' | 'removed' | 'failed', reason: string | null) {
  const latest = getRun(run.id)
  if (!saveRun(run.id, { status, reason, resumeAt: null, waitFor: null, finishedAt: Date.now() })) return false
  dropApproval(varsOf(latest ?? run).state)
  return true
}
/** Nobody should be asked about a message the workflow no longer wants to send, or about what its agent wanted to do. */
export function dropApproval(state: Vars['state']) {
  const asked = state?.approvalId ? eq(approvals.id, state.approvalId) : state?.aiRunId ? eq(approvals.runId, state.aiRunId) : null
  const open = asked ? db.select({ id: approvals.id }).from(approvals).where(and(asked, eq(approvals.status, 'pending'))).all() : []
  for (const a of open) ai.withdraw(a.id, 'The automation moved on')
  // Also one that is carrying on after a yes, or it would ask or send something after all. Unless this came of what it did itself: then it may finish.
  if (state?.aiRunId && currentActor().runId !== state.aiRunId && db.select({ id: aiRuns.id }).from(aiRuns).where(and(eq(aiRuns.id, state.aiRunId), inArray(aiRuns.status, ['running', 'needs_approval']))).get()) ai.stopRun(state.aiRunId)
}

export const stepName = (step: WorkflowStep) => step.name || teamTitle(step) || stepDef(step.type)?.label || step.type
/** What its card says: "Email 2", "Wait 3 days". */
export const stepTitle = (step: WorkflowStep, graph: WorkflowGraph, emails = emailSteps(graph)) => (step.type === 'wait' && !step.name && step.config.mode === 'duration' ? `Wait ${sayDuration(step.config.duration)}` : titleOfStep(step, emails))
/** A step that was going on while its contact was deleted still says how it ended, for when they are brought back. */
export const log = (run: WorkflowRun, step: WorkflowStep, status: WorkflowLog['status'], detail: string, output?: unknown) => withDeleted(() => {
  if (!getRun(run.id)) return
  const last = db.select().from(workflowLogs).where(eq(workflowLogs.runId, run.id)).orderBy(sql`rowid desc`).limit(1).get()
  // A wait that is checked many times is still one line.
  if (status === 'waiting' && last?.status === 'waiting' && last.stepId === step.id) db.update(workflowLogs).set({ detail, output }).where(eq(workflowLogs.id, last.id)).run()
  else db.insert(workflowLogs).values({ runId: run.id, workflowId: run.workflowId, stepId: step.id, type: step.type, name: stepName(step), status, detail: detail.slice(0, 5_000), output }).run()
})
export const logsOf = (runId: string) => db.select().from(workflowLogs).where(eq(workflowLogs.runId, runId)).orderBy(sql`rowid`).all()

const HOUR = 3_600_000
/** Says something once, then stays quiet about it for a while. */
export function alertOnce(key: string, quietFor: number, title: string, opts: Parameters<typeof notify>[1]) {
  const now = Date.now(), sent = getSetting<Record<string, number>>('workflow_alerts') ?? {}
  if (now - (sent[key] ?? 0) < quietFor) return
  notify(title, opts)
  setSetting('workflow_alerts', { ...Object.fromEntries(Object.entries(sent).filter(([, at]) => now - at < 7 * 24 * HOUR)), [key]: now })
}
export function clearAlert(key: string) {
  const { [key]: sent, ...rest } = getSetting<Record<string, number>>('workflow_alerts') ?? {}
  if (sent) setSetting('workflow_alerts', rest)
}
export function failRun(run: WorkflowRun, step: WorkflowStep, reason: string) {
  if (!finish(run, 'failed', reason)) return
  log(run, step, 'failed', reason)
  if (run.test) return
  const who = findContact(run.contactId)?.name
  alertOnce(`fail:${run.workflowId}:${reason}`, HOUR, `"${getWorkflow(run.workflowId).name}" stopped${who ? ` for ${who}` : ''}`, { body: `${stepTitle(step, getVersion(run.versionId)!.graph)}: ${reason}`, link: `/workflows/${run.workflowId}?run=${run.id}`, to: keepers(getWorkflow(run.workflowId)), about: run.contactId })
}

/** What became of the emails of this run, by step, for conditions such as "They opened Email 1". What a mail scanner did does not count. */
function emailsOf(runId: string) {
  const out: Record<string, { sent: boolean; opened: boolean; clicked: boolean; answered: boolean }> = {}
  for (const s of db.select({ stepId: emailSends.stepId, opened: emailSends.openedAt, clicked: emailSends.clickedAt, answered: emailSends.repliedAt }).from(emailSends).where(and(eq(emailSends.runId, runId), sql`${emailSends.sentAt} > 0`)).all()) {
    const e = (out[s.stepId ?? ''] ??= { sent: true, opened: false, clicked: false, answered: false })
    e.opened ||= s.opened != null; e.clicked ||= s.clicked != null; e.answered ||= s.answered != null
  }
  return out
}
/** Everything merge tags and conditions can read at this point of the run. */
export function contextOf(run: WorkflowRun): Record<string, any> {
  const vars = varsOf(run)
  const ctx = buildContext({ contactId: run.contactId, opportunityId: run.opportunityId, appointmentId: run.appointmentId, messageId: vars.messageId })
  if (!run.appointmentId && vars.snapshot) Object.assign(ctx, vars.snapshot)
  ctx.steps = vars.steps ?? {}
  ctx.lead = findPerson(run.workflowId, run.contactId)?.vars ?? {}
  ctx.emails = emailsOf(run.id)
  for (const [path, value] of Object.entries(vars.pretend ?? {})) { const [object, key] = path.split('.'); ctx[object] = { ...ctx[object], [key]: value } }
  return ctx
}

export function runViews(rows: WorkflowRun[]): WorkflowRunView[] {
  const people = contactsById([...new Set(rows.flatMap(r => r.contactId ?? []))])
  const names = new Map(db.select({ id: workflows.id, name: workflows.name }).from(workflows).all().map(w => [w.id, w.name]))
  const graphs = new Map<string, WorkflowGraph | undefined>()
  return rows.map(r => {
    if (!graphs.has(r.versionId)) graphs.set(r.versionId, getVersion(r.versionId)?.graph)
    const step = r.stepId ? locate(graphs.get(r.versionId)!, r.stepId)?.step : null
    return { ...r, workflowName: names.get(r.workflowId) ?? '', contactName: people.get(r.contactId ?? '')?.name ?? null, stepName: step ? stepTitle(step, graphs.get(r.versionId)!) : null }
  })
}
export function runWithLogs(id: string) {
  const run = getRun(id)
  if (!run) throw notFound('Run')
  return { ...runViews([run])[0], logs: logsOf(id) }
}
/** `stepId` narrows it to people who are at that step, or, when they have moved on or finished, who did it. */
export const listRuns = (workflowId: string, status?: WorkflowRun['status'], stepId?: string) =>
  runViews(db.select().from(workflowRuns).where(and(eq(workflowRuns.workflowId, workflowId), eq(workflowRuns.test, false), status ? eq(workflowRuns.status, status) : undefined, stepId ? or(eq(workflowRuns.stepId, stepId), status === 'waiting' || status === 'failed' ? undefined : inArray(workflowRuns.id, db.select({ id: workflowLogs.runId }).from(workflowLogs).where(and(eq(workflowLogs.workflowId, workflowId), eq(workflowLogs.stepId, stepId), eq(workflowLogs.status, 'done'))))) : undefined)).orderBy(desc(workflowRuns.createdAt), sql`rowid desc`).limit(200).all())
export const contactRuns = (contactId: string) =>
  runViews(db.select().from(workflowRuns).where(and(eq(workflowRuns.contactId, contactId), eq(workflowRuns.test, false))).orderBy(sql`${workflowRuns.status} not in ('active', 'waiting')`, desc(workflowRuns.createdAt), sql`rowid desc`).limit(200).all())
