import { Hono } from 'hono'
import { projectInput } from '../../shared/inputs.ts'
import type { Project } from '../../shared/types.ts'
import { asSeen } from '../lib/bus.ts'
import { body } from '../lib/http.ts'
import { usersOf } from '../services/fields.ts'
import { bringBackProject, createProject, deleteProject, getProject, listProjects, updateProject } from '../services/projects.ts'

export const projectRoutes = new Hono()

projectRoutes.get('/', c => {
  const status = c.req.query('status') as Project['status'] | undefined
  const search = c.req.query('search')
  return c.json(listProjects({ status, search }))
})
projectRoutes.post('/', async c => c.json(createProject(await body(c, projectInput.required({ name: true }))), 201))
projectRoutes.get('/:id', c => c.json(getProject(c.req.param('id'))))
projectRoutes.patch('/:id', async c => c.json(updateProject(c.req.param('id'), await body(c, projectInput))))
projectRoutes.post('/:id/back', c => c.json(bringBackProject(c.req.param('id'))))
projectRoutes.delete('/:id', c => {
  const id = c.req.param('id')
  deleteProject(id)
  return c.json({ ok: true, usedBy: asSeen(() => usersOf(id)) })
})
