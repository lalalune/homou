import { Hono } from 'hono'
import { lockAcquireInput, lockReleaseInput, lockRenewInput } from '../../shared/inputs.ts'
import { visitorOf } from '../lib/door.ts'
import { body } from '../lib/http.ts'
import { acquireLock, listLocks, releaseLock, renewLock } from '../services/locks.ts'

export const lockRoutes = new Hono()

lockRoutes.get('/', c => c.json(listLocks({ targetKey: c.req.query('targetKey'), ownerId: c.req.query('ownerId') })))
lockRoutes.post('/acquire', async c => {
  const input = await body(c, lockAcquireInput)
  return c.json(acquireLock({ ...input, ownerId: input.ownerId ?? visitorOf(c).person.id }))
})
lockRoutes.post('/renew', async c => {
  const input = await body(c, lockRenewInput)
  return c.json(renewLock({ ...input, ownerId: input.ownerId ?? visitorOf(c).person.id }))
})
lockRoutes.post('/release', async c => {
  const input = await body(c, lockReleaseInput)
  return c.json(releaseLock(input))
})
