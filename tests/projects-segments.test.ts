import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { app } from '../server/app.ts'
import { companies, contacts, db, opportunities, pipelines, projects, segments } from '../server/db/index.ts'
import { onTopics } from '../server/lib/bus.ts'
import { createCompany } from '../server/services/companies.ts'
import { createContact } from '../server/services/contacts.ts'
import { createOpportunity, createPipeline } from '../server/services/opportunities.ts'

const req = (method: string, path: string, body?: unknown) =>
  app.request(`http://localhost:4747${path}`, {
    method,
    headers: {
      host: 'localhost:4747',
      ...(method !== 'GET' && method !== 'HEAD' ? { 'x-crm': '1' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }, { door: 'home' })

beforeEach(() => {
  db.delete(segments).run()
  db.delete(projects).run()
})

describe('Multi-project and multi-segment support', () => {
  it('creates, updates, counts, filters, and deletes projects and segments via REST API', async () => {
    const p1Res = await req('POST', '/api/projects', { name: 'Alpha Compute', domain: 'https://www.alpha-compute.example.com', description: 'GPU cloud' })
    expect(p1Res.status).toBe(201)
    const p1 = await p1Res.json() as { id: string; slug: string; domain: string; status: string }
    expect(p1.slug).toBe('alpha-compute')
    expect(p1.domain).toBe('alpha-compute.example.com')
    expect(p1.status).toBe('active')

    const p2Res = await req('POST', '/api/projects', { name: 'Harbor Health', domain: 'harbor.example.org' })
    expect(p2Res.status).toBe(201)
    const p2 = await p2Res.json() as { id: string; slug: string }

    const pipe1 = createPipeline({ name: 'Alpha Outbound', projectId: p1.id, stages: [{ name: 'Lead' }, { name: 'Demo' }] })
    const pipe2 = createPipeline({ name: 'Harbor Sales', projectId: p2.id, stages: [{ name: 'Lead' }] })

    const s1Res = await req('POST', '/api/segments', {
      name: 'AI Labs',
      projectId: p1.id,
      pipelineId: pipe1.id,
      status: 'active',
      icpSummary: 'Series A-C AI teams training models',
      disqualifiers: 'Agencies and pre-revenue teams',
      demandScore: 88,
      aeoScore: 72,
    })
    expect(s1Res.status).toBe(201)
    const s1 = await s1Res.json() as { id: string; slug: string; status: string; disqualifiers: string; projectName: string; pipelineName: string }
    expect(s1).toMatchObject({
      slug: 'ai-labs',
      status: 'active',
      disqualifiers: 'Agencies and pre-revenue teams',
      projectName: 'Alpha Compute',
      pipelineName: 'Alpha Outbound',
    })

    const s2Res = await req('POST', '/api/segments', {
      name: 'Gaming Studios',
      projectId: p1.id,
      pipelineId: pipe1.id,
      status: 'testing',
      demandScore: 55,
    })
    expect(s2Res.status).toBe(201)
    const s2 = await s2Res.json() as { id: string }

    const co1 = createCompany({ name: 'Tensor Foundry', website: 'https://tensor.example.com', projectId: p1.id, segmentId: s1.id })
    const co2 = createCompany({ name: 'Harbor Clinic', website: 'https://clinic.example.org', projectId: p2.id })
    const ct1 = createContact({ firstName: 'Dana', lastName: 'Kim', email: 'dana-proj@example.com', companyId: co1.id, projectId: p1.id, segmentId: s1.id })
    const ct2 = createContact({ firstName: 'Alex', lastName: 'Rivera', email: 'alex-proj@example.com', companyId: co2.id, projectId: p2.id })
    const opp1 = createOpportunity({ name: 'Tensor Cluster Deal', pipelineId: pipe1.id, stageId: pipe1.stages[0].id, companyId: co1.id, contactId: ct1.id, projectId: p1.id, segmentId: s1.id, valueCents: 250_000 })
    const opp2 = createOpportunity({ name: 'Harbor Annual', pipelineId: pipe2.id, stageId: pipe2.stages[0].id, companyId: co2.id, contactId: ct2.id, projectId: p2.id, valueCents: 100_000 })

    const p1Detail = await (await req('GET', `/api/projects/${p1.id}`)).json() as {
      pipelineCount: number; segmentCount: number; activeSegmentCount: number; companyCount: number; contactCount: number; opportunityCount: number
    }
    expect(p1Detail).toMatchObject({ pipelineCount: 1, segmentCount: 2, activeSegmentCount: 1, companyCount: 1, contactCount: 1, opportunityCount: 1 })

    const p1Companies = await (await req('POST', '/api/companies/query', { projectId: p1.id })).json() as { rows: { id: string }[] }
    expect(p1Companies.rows.map(r => r.id)).toEqual([co1.id])

    const s1Contacts = await (await req('POST', '/api/contacts/query', { projectId: p1.id, segmentId: s1.id })).json() as { rows: { id: string }[] }
    expect(s1Contacts.rows.map(r => r.id)).toEqual([ct1.id])

    const p1Pipelines = await (await req('GET', `/api/pipelines?projectId=${p1.id}`)).json() as { id: string }[]
    expect(p1Pipelines.map(p => p.id)).toEqual([pipe1.id])

    const p1Opps = await (await req('POST', '/api/opportunities/query', { projectId: p1.id, segmentId: s1.id })).json() as { id: string }[]
    expect(p1Opps.map(o => o.id)).toEqual([opp1.id])
    expect(p1Opps.map(o => o.id)).not.toContain(opp2.id)

    const ignRes = await req('POST', `/api/segments/${s2.id}/status`, { status: 'ignored', ignoredReason: 'Long sales cycles' })
    expect(ignRes.status).toBe(200)
    expect(await ignRes.json()).toMatchObject({ status: 'ignored', ignoredReason: 'Long sales cycles' })

    const defaultSegments = await (await req('GET', `/api/segments?projectId=${p1.id}`)).json() as { id: string }[]
    expect(defaultSegments.map(s => s.id)).toEqual([s1.id])

    const allSegments = await (await req('GET', `/api/segments?projectId=${p1.id}&includeIgnored=true`)).json() as { id: string }[]
    expect(allSegments.map(s => s.id).sort()).toEqual([s1.id, s2.id].sort())

    const restoreRes = await req('POST', `/api/segments/${s2.id}/status`, { status: 'active' })
    expect(restoreRes.status).toBe(200)
    expect(await restoreRes.json()).toMatchObject({ status: 'active', ignoredReason: null })

    const delSegment = await req('DELETE', `/api/segments/${s1.id}`)
    expect(delSegment.status).toBe(200)
    expect(db.select().from(companies).where(eq(companies.id, co1.id)).get()?.segmentId).toBeNull()
    expect(db.select().from(contacts).where(eq(contacts.id, ct1.id)).get()?.segmentId).toBeNull()
    expect(db.select().from(opportunities).where(eq(opportunities.id, opp1.id)).get()?.segmentId).toBeNull()

    const delProject = await req('DELETE', `/api/projects/${p1.id}`)
    expect(delProject.status).toBe(200)
    expect(db.select().from(companies).where(eq(companies.id, co1.id)).get()?.projectId).toBeNull()
    expect(db.select().from(pipelines).where(eq(pipelines.id, pipe1.id)).get()?.projectId).toBeNull()
  })

  it('exposes homou_projects_segments via MCP and fires SSE changed topics on mutations', async () => {
    const seenTopics: string[] = []
    onTopics(topics => { seenTopics.push(...topics) })

    const createProj = await (await req('POST', '/api/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'homou_projects_segments', arguments: { op: 'create_project', data: { name: 'MCP Project', domain: 'mcp.example.com' } } },
    })).json() as any
    expect(createProj.result.isError).toBe(false)
    const proj = JSON.parse(createProj.result.content[0].text) as { id: string; slug: string }
    expect(proj.slug).toBe('mcp-project')

    const createSeg = await (await req('POST', '/api/mcp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'homou_projects_segments', arguments: { op: 'create_segment', projectId: proj.id, data: { name: 'DevOps Teams', status: 'testing' } } },
    })).json() as any
    expect(createSeg.result.isError).toBe(false)
    const seg = JSON.parse(createSeg.result.content[0].text) as { id: string }

    const activateSeg = await (await req('POST', '/api/mcp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'homou_projects_segments', arguments: { op: 'set_segment_status', id: seg.id, status: 'active' } },
    })).json() as any
    expect(activateSeg.result.isError).toBe(false)
    expect(JSON.parse(activateSeg.result.content[0].text).status).toBe('active')

    await new Promise(resolve => setTimeout(resolve, 80))
    expect(seenTopics).toContain('projects')
    expect(seenTopics).toContain('segments')
  })
})
