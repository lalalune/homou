import { Hono } from 'hono'
import { segmentInput, segmentStatusInput } from '../../shared/inputs.ts'
import type { Segment } from '../../shared/types.ts'
import { asSeen } from '../lib/bus.ts'
import { body } from '../lib/http.ts'
import { usersOf } from '../services/fields.ts'
import { bringBackSegment, createSegment, deleteSegment, getSegment, listSegments, setSegmentStatus, updateSegment } from '../services/segments.ts'

export const segmentRoutes = new Hono()

segmentRoutes.get('/', c => {
  const status = c.req.query('status') as Segment['status'] | undefined
  return c.json(listSegments({
    projectId: c.req.query('projectId') || undefined,
    pipelineId: c.req.query('pipelineId') || undefined,
    status,
    includeIgnored: c.req.query('includeIgnored') === 'true',
    search: c.req.query('search') || undefined,
  }))
})
segmentRoutes.post('/', async c => c.json(createSegment(await body(c, segmentInput.required({ name: true }))), 201))
segmentRoutes.get('/:id', c => c.json(getSegment(c.req.param('id'))))
segmentRoutes.patch('/:id', async c => c.json(updateSegment(c.req.param('id'), await body(c, segmentInput))))
segmentRoutes.post('/:id/status', async c => c.json(setSegmentStatus(c.req.param('id'), await body(c, segmentStatusInput))))
segmentRoutes.post('/:id/back', c => c.json(bringBackSegment(c.req.param('id'))))
segmentRoutes.delete('/:id', c => {
  const id = c.req.param('id')
  deleteSegment(id)
  return c.json({ ok: true, usedBy: asSeen(() => usersOf(id)) })
})
