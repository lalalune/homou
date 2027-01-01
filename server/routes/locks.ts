import { Hono } from 'hono'
import { lockAcquireInput, lockReleaseInput, lockRenewInput } from '../../shared/inputs.ts'
import { body } from '../lib/http.ts'
import { acquireLock, listLocks, releaseLock, renewLock } from '../services/locks.ts'

export const lockRoutes = new Hono()

lockRoutes.get('/', c => c.json(listLocks({ targetKey: c.req.query('targetKey'), ownerId: c.req.query('ownerId') })))
lockRoutes.post('/acquire', async c => c.json(acquireLock(await body(c, lockAcquireInput))))
lockRoutes.post('/renew', async c => c.json(renewLock(await body(c, lockRenewInput))))
lockRoutes.post('/release', async c => c.json(releaseLock(await body(c, lockReleaseInput))))
