import { z } from 'zod'

export type ApiCallResult = {
  ok: boolean
  status: number
  data: unknown
  text?: string
}

export type ApiCaller = (req: {
  method: string
  path: string
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  contentType?: string
  headers?: Record<string, string>
}) => Promise<ApiCallResult>

export type McpToolDef = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run: (args: Record<string, unknown>, call: ApiCaller) => Promise<ApiCallResult>
}

export type McpResourceDef = {
  uri: string
  name: string
  description: string
  mimeType: string
  read: (call: ApiCaller, listRoutes: () => { method: string; path: string }[]) => Promise<unknown>
}

const enc = (id: unknown) => encodeURIComponent(String(id ?? ''))
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
const queryOf = (args: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.flatMap(k => (args[k] !== undefined && args[k] !== null && args[k] !== '' ? [[k, args[k] as string | number | boolean]] : [])))

function reqId(args: Record<string, unknown>, key = 'id'): string {
  const v = str(args[key])
  if (!v) throw new Error(`Missing required field "${key}"`)
  return v
}

const opSchema = (ops: string[], props: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: {
    op: { type: 'string', enum: ops, description: 'Operation to perform' },
    ...props,
  },
  required: ['op'],
})

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'homou_companies',
    description: 'List, search, deduplicate by domain or name, create, update, delete, and CSV import/export companies.',
    inputSchema: opSchema(['list', 'query', 'get', 'existing', 'create', 'update', 'delete', 'import_csv', 'export_csv'], {
      id: { type: 'string', description: 'Company id' },
      search: { type: 'string' },
      name: { type: 'string' },
      website: { type: 'string' },
      domain: { type: 'string' },
      projectId: { type: 'string' },
      segmentId: { type: 'string' },
      limit: { type: 'integer' },
      offset: { type: 'integer' },
      data: { type: 'object', description: 'Company fields for create, update, or query' },
      csv: { type: 'string', description: 'Raw CSV text for import_csv' },
      updateExisting: { type: 'boolean' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list': return call({ method: 'GET', path: '/companies', query: queryOf(args, ['search', 'projectId', 'segmentId', 'limit']) })
        case 'query': return call({ method: 'POST', path: '/companies/query', body: { ...obj(args.data), ...queryOf(args, ['search', 'projectId', 'segmentId', 'limit', 'offset']) } })
        case 'get': return call({ method: 'GET', path: `/companies/${enc(reqId(args))}` })
        case 'existing': return call({ method: 'GET', path: '/companies/existing', query: queryOf(args, ['name', 'website', 'domain']) })
        case 'create': return call({ method: 'POST', path: '/companies', body: { ...queryOf(args, ['projectId', 'segmentId']), ...obj(args.data) } })
        case 'update': return call({ method: 'PATCH', path: `/companies/${enc(reqId(args))}`, body: { ...queryOf(args, ['projectId', 'segmentId']), ...obj(args.data) } })
        case 'delete': return call({ method: 'DELETE', path: `/companies/${enc(reqId(args))}` })
        case 'import_csv': return call({ method: 'POST', path: '/companies/import-csv', body: { csv: String(args.csv ?? ''), updateExisting: args.updateExisting === true } })
        case 'export_csv': return call({ method: 'GET', path: '/companies/export.csv', query: queryOf(args, ['search', 'projectId', 'segmentId']) })
        default: throw new Error(`Unknown company op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_contacts',
    description: 'List, query, deduplicate, create, update, delete, merge, tag, and CSV import/export contacts.',
    inputSchema: opSchema(['list', 'query', 'get', 'existing', 'duplicates', 'create', 'update', 'delete', 'merge', 'tag', 'import', 'import_csv', 'export_csv'], {
      id: { type: 'string', description: 'Contact id' },
      ids: { type: 'array', items: { type: 'string' } },
      otherId: { type: 'string', description: 'Secondary contact id for merge' },
      search: { type: 'string' },
      companyId: { type: 'string' },
      projectId: { type: 'string' },
      segmentId: { type: 'string' },
      email: { type: 'string' },
      phone: { type: 'string' },
      name: { type: 'string' },
      limit: { type: 'integer' },
      offset: { type: 'integer' },
      data: { type: 'object', description: 'Contact fields or query filters' },
      add: { type: 'array', items: { type: 'string' } },
      remove: { type: 'array', items: { type: 'string' } },
      csv: { type: 'string' },
      updateExisting: { type: 'boolean' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list': return call({ method: 'GET', path: '/contacts', query: queryOf(args, ['search', 'companyId', 'projectId', 'segmentId', 'limit']) })
        case 'query': return call({ method: 'POST', path: '/contacts/query', body: { ...obj(args.data), ...queryOf(args, ['search', 'companyId', 'projectId', 'segmentId', 'limit', 'offset']) } })
        case 'get': return call({ method: 'GET', path: `/contacts/${enc(reqId(args))}` })
        case 'existing': return call({ method: 'GET', path: '/contacts/existing', query: queryOf(args, ['email', 'phone', 'name']) })
        case 'duplicates': return call({ method: 'GET', path: '/contacts/duplicates' })
        case 'create': return call({ method: 'POST', path: '/contacts', body: { ...queryOf(args, ['projectId', 'segmentId']), ...obj(args.data) } })
        case 'update': return call({ method: 'PATCH', path: `/contacts/${enc(reqId(args))}`, body: { ...queryOf(args, ['projectId', 'segmentId']), ...obj(args.data) } })
        case 'delete': return call({ method: 'POST', path: '/contacts/delete', body: { ids: Array.isArray(args.ids) ? args.ids : [reqId(args)] } })
        case 'merge': return call({ method: 'POST', path: `/contacts/${enc(reqId(args))}/merge`, body: { otherId: reqId(args, 'otherId'), ...obj(args.data) } })
        case 'tag': return call({ method: 'POST', path: '/contacts/tags', body: { ids: Array.isArray(args.ids) ? args.ids : [reqId(args)], add: args.add ?? [], remove: args.remove ?? [] } })
        case 'import': return call({ method: 'POST', path: '/contacts/import', body: obj(args.data) })
        case 'import_csv': return call({ method: 'POST', path: '/contacts/import-csv', body: { csv: String(args.csv ?? ''), updateExisting: args.updateExisting === true, ...obj(args.data) } })
        case 'export_csv': return call({ method: 'GET', path: '/contacts/export.csv', query: queryOf(args, ['search', 'companyId', 'projectId', 'segmentId']) })
        default: throw new Error(`Unknown contact op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_deals',
    description: 'Manage pipelines, stages, and opportunities with paginated queries and fast SQL counts.',
    inputSchema: opSchema(['list_pipelines', 'create_pipeline', 'update_pipeline', 'delete_pipeline', 'query', 'list', 'counts', 'get', 'create', 'update', 'move_stage', 'delete', 'lost_reasons'], {
      id: { type: 'string', description: 'Pipeline or opportunity id' },
      pipelineId: { type: 'string' },
      stageId: { type: 'string' },
      contactId: { type: 'string' },
      companyId: { type: 'string' },
      projectId: { type: 'string' },
      segmentId: { type: 'string' },
      status: { type: 'string', enum: ['open', 'won', 'lost', 'abandoned'] },
      search: { type: 'string' },
      limit: { type: 'integer' },
      offset: { type: 'integer' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list_pipelines': return call({ method: 'GET', path: '/pipelines', query: queryOf(args, ['projectId']) })
        case 'create_pipeline': return call({ method: 'POST', path: '/pipelines', body: { ...queryOf(args, ['projectId']), ...obj(args.data) } })
        case 'update_pipeline': return call({ method: 'PATCH', path: `/pipelines/${enc(reqId(args))}`, body: { ...queryOf(args, ['projectId']), ...obj(args.data) } })
        case 'delete_pipeline': return call({ method: 'DELETE', path: `/pipelines/${enc(reqId(args))}`, query: queryOf(args, ['moveTo']) })
        case 'list': return call({ method: 'GET', path: '/opportunities', query: queryOf(args, ['pipelineId', 'contactId', 'companyId', 'projectId', 'segmentId', 'status', 'search', 'limit', 'offset']) })
        case 'query': return call({ method: 'POST', path: '/opportunities/query', body: { ...obj(args.data), ...queryOf(args, ['pipelineId', 'contactId', 'companyId', 'projectId', 'segmentId', 'status', 'search', 'limit', 'offset']) } })
        case 'counts': return call({ method: 'POST', path: '/opportunities/counts', body: { ...obj(args.data), ...queryOf(args, ['status', 'projectId', 'segmentId']) } })
        case 'get': return call({ method: 'GET', path: `/opportunities/${enc(reqId(args))}` })
        case 'create': return call({ method: 'POST', path: '/opportunities', body: { ...queryOf(args, ['projectId', 'segmentId']), ...obj(args.data) } })
        case 'update': return call({ method: 'PATCH', path: `/opportunities/${enc(reqId(args))}`, body: { ...queryOf(args, ['projectId', 'segmentId']), ...obj(args.data) } })
        case 'move_stage': return call({ method: 'PATCH', path: `/opportunities/${enc(reqId(args))}`, body: { stageId: reqId(args, 'stageId'), ...(args.pipelineId ? { pipelineId: args.pipelineId } : {}), ...obj(args.data) } })
        case 'delete': return call({ method: 'DELETE', path: `/opportunities/${enc(reqId(args))}` })
        case 'lost_reasons': return call({ method: 'GET', path: '/opportunities/lost-reasons' })
        default: throw new Error(`Unknown deals op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_projects_segments',
    description: 'Manage projects and target segments (status lifecycle: active, testing, paused, ignored) with pipeline and record counts.',
    inputSchema: opSchema(['list_projects', 'get_project', 'create_project', 'update_project', 'delete_project', 'list_segments', 'get_segment', 'create_segment', 'update_segment', 'set_segment_status', 'delete_segment'], {
      id: { type: 'string', description: 'Project or segment id' },
      projectId: { type: 'string' },
      pipelineId: { type: 'string' },
      status: { type: 'string' },
      ignoredReason: { type: 'string' },
      includeIgnored: { type: 'boolean' },
      search: { type: 'string' },
      data: { type: 'object', description: 'Project or segment fields for create or update' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list_projects':
        case 'projects_list': return call({ method: 'GET', path: '/projects', query: queryOf(args, ['status', 'search']) })
        case 'get_project':
        case 'projects_get': return call({ method: 'GET', path: `/projects/${enc(reqId(args))}` })
        case 'create_project':
        case 'projects_create': return call({ method: 'POST', path: '/projects', body: obj(args.data) })
        case 'update_project':
        case 'projects_update': return call({ method: 'PATCH', path: `/projects/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_project':
        case 'projects_delete': return call({ method: 'DELETE', path: `/projects/${enc(reqId(args))}` })
        case 'list_segments':
        case 'segments_list': return call({ method: 'GET', path: '/segments', query: queryOf(args, ['projectId', 'pipelineId', 'status', 'includeIgnored', 'search']) })
        case 'get_segment':
        case 'segments_get': return call({ method: 'GET', path: `/segments/${enc(reqId(args))}` })
        case 'create_segment':
        case 'segments_create': return call({ method: 'POST', path: '/segments', body: { ...queryOf(args, ['projectId', 'pipelineId']), ...obj(args.data) } })
        case 'update_segment':
        case 'segments_update': return call({ method: 'PATCH', path: `/segments/${enc(reqId(args))}`, body: { ...queryOf(args, ['projectId', 'pipelineId']), ...obj(args.data) } })
        case 'set_segment_status':
        case 'segments_set_status': return call({ method: 'POST', path: `/segments/${enc(reqId(args))}/status`, body: { status: args.status ?? obj(args.data).status, ignoredReason: args.ignoredReason ?? obj(args.data).ignoredReason } })
        case 'delete_segment':
        case 'segments_delete': return call({ method: 'DELETE', path: `/segments/${enc(reqId(args))}` })
        default: throw new Error(`Unknown projects/segments op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_inbox',
    description: 'Read conversations and messages, mark threads read, add internal comments, or stage outbound messages for human approval.',
    inputSchema: opSchema(['list_conversations', 'get_conversation', 'counts', 'unread', 'mark_read', 'update_conversation', 'list_messages', 'get_message', 'list_scheduled', 'stage_send', 'add_comment'], {
      id: { type: 'string', description: 'Conversation or message id' },
      conversationId: { type: 'string' },
      contactId: { type: 'string' },
      view: { type: 'string' },
      channel: { type: 'string', enum: ['email', 'sms'] },
      search: { type: 'string' },
      subject: { type: 'string' },
      body: { type: 'string' },
      summary: { type: 'string' },
      limit: { type: 'integer' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list_conversations': return call({ method: 'GET', path: '/conversations', query: queryOf(args, ['view', 'channel', 'search', 'limit']) })
        case 'get_conversation': return call({ method: 'GET', path: `/conversations/${enc(reqId(args))}` })
        case 'counts': return call({ method: 'GET', path: '/conversations/counts' })
        case 'unread': return call({ method: 'GET', path: '/conversations/unread' })
        case 'mark_read': return call({ method: 'PATCH', path: `/conversations/${enc(reqId(args))}`, body: { unread: 0 } })
        case 'update_conversation': return call({ method: 'PATCH', path: `/conversations/${enc(reqId(args))}`, body: obj(args.data) })
        case 'list_messages': return call({ method: 'GET', path: '/messages', query: queryOf(args, ['conversationId', 'contactId', 'limit']) })
        case 'get_message': return call({ method: 'GET', path: `/messages/${enc(reqId(args))}` })
        case 'list_scheduled': return call({ method: 'GET', path: '/messages/scheduled', query: queryOf(args, ['contactId']) })
        case 'add_comment': return call({ method: 'POST', path: '/messages', body: { contactId: reqId(args, 'contactId'), channel: 'comment', body: String(args.body ?? ''), ...obj(args.data) } })
        case 'stage_send': {
          const channel = args.channel === 'sms' ? 'sms' : 'email'
          const contactId = reqId(args, 'contactId')
          const tool = channel === 'sms' ? 'send_sms' : 'send_email'
          const input = channel === 'sms'
            ? { contactId, body: String(args.body ?? ''), ...obj(args.data) }
            : { contactId, subject: String(args.subject ?? '(no subject)'), body: String(args.body ?? ''), ...obj(args.data) }
          return call({ method: 'POST', path: '/ai/approvals', body: { tool, input, summary: str(args.summary) ?? `Draft ${channel} message`, contactId } })
        }
        default: throw new Error(`Unknown inbox op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_automations',
    description: 'List, create, update, add people to, pause, resume, inspect runs, and view stats for automations.',
    inputSchema: opSchema(['list', 'get', 'create', 'update', 'delete', 'duplicate', 'check', 'add_people', 'enroll', 'list_people', 'update_people', 'remove_people', 'pause', 'resume', 'publish', 'stats', 'runs'], {
      id: { type: 'string', description: 'Automation id' },
      data: { type: 'object' },
      range: { type: 'string' },
      status: { type: 'string' },
      show: { type: 'string' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list': return call({ method: 'GET', path: '/workflows' })
        case 'get': return call({ method: 'GET', path: `/workflows/${enc(reqId(args))}` })
        case 'create': return call({ method: 'POST', path: '/workflows', body: obj(args.data) })
        case 'update': return call({ method: 'PATCH', path: `/workflows/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete': return call({ method: 'DELETE', path: `/workflows/${enc(reqId(args))}` })
        case 'duplicate': return call({ method: 'POST', path: `/workflows/${enc(reqId(args))}/duplicate` })
        case 'check': return call({ method: 'GET', path: `/workflows/${enc(reqId(args))}/check` })
        case 'add_people':
        case 'enroll': return call({ method: 'POST', path: `/workflows/${enc(reqId(args))}/people`, body: obj(args.data) })
        case 'list_people': return call({ method: 'GET', path: `/workflows/${enc(reqId(args))}/people`, query: queryOf(args, ['show']) })
        case 'update_people': return call({ method: 'POST', path: `/workflows/${enc(reqId(args))}/people/update`, body: obj(args.data) })
        case 'remove_people': return call({ method: 'POST', path: `/workflows/${enc(reqId(args))}/people/remove`, body: obj(args.data) })
        case 'pause': return call({ method: 'POST', path: `/workflows/${enc(reqId(args))}/pause` })
        case 'resume':
        case 'publish': return call({ method: 'POST', path: `/workflows/${enc(reqId(args))}/publish`, body: obj(args.data) })
        case 'stats': return call({ method: 'GET', path: `/workflows/${enc(reqId(args))}/stats`, query: queryOf(args, ['range']) })
        case 'runs': return call({ method: 'GET', path: `/workflows/${enc(reqId(args))}/runs`, query: queryOf(args, ['status']) })
        default: throw new Error(`Unknown automations op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_mailboxes',
    description: 'Inspect connected mailboxes, SPF/DKIM/DMARC/MX DNS health, sending limits, and deliverability stats.',
    inputSchema: opSchema(['list', 'update', 'check_dns', 'today', 'protection', 'email_stats'], {
      id: { type: 'string', description: 'Mailbox id' },
      range: { type: 'string' },
      kind: { type: 'string' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list': return call({ method: 'GET', path: '/mailboxes' })
        case 'update': return call({ method: 'PATCH', path: `/mailboxes/${enc(reqId(args))}`, body: obj(args.data) })
        case 'check_dns': return call({ method: 'POST', path: `/mailboxes/${enc(reqId(args))}/check` })
        case 'today': return call({ method: 'GET', path: '/mailboxes/today' })
        case 'protection': return call({ method: 'GET', path: '/mailboxes/protection' })
        case 'email_stats': return call({ method: 'GET', path: '/workflows/email-stats', query: queryOf(args, ['kind', 'range']) })
        default: throw new Error(`Unknown mailboxes op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_tasks_notes',
    description: 'Manage tasks, pinned account dossiers and notes, call logs, and activity timelines.',
    inputSchema: opSchema(['list_tasks', 'create_task', 'update_task', 'delete_task', 'list_notes', 'create_note', 'update_note', 'delete_note', 'list_calls', 'get_call', 'activities'], {
      id: { type: 'string' },
      contactId: { type: 'string' },
      companyId: { type: 'string' },
      opportunityId: { type: 'string' },
      done: { type: 'boolean' },
      limit: { type: 'integer' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list_tasks': return call({ method: 'GET', path: '/tasks', query: queryOf(args, ['contactId', 'companyId', 'opportunityId', 'done']) })
        case 'create_task': return call({ method: 'POST', path: '/tasks', body: obj(args.data) })
        case 'update_task': return call({ method: 'PATCH', path: `/tasks/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_task': return call({ method: 'DELETE', path: `/tasks/${enc(reqId(args))}` })
        case 'list_notes': return call({ method: 'GET', path: '/notes', query: queryOf(args, ['contactId', 'companyId', 'opportunityId']) })
        case 'create_note': return call({ method: 'POST', path: '/notes', body: obj(args.data) })
        case 'update_note': return call({ method: 'PATCH', path: `/notes/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_note': return call({ method: 'DELETE', path: `/notes/${enc(reqId(args))}` })
        case 'list_calls': return call({ method: 'GET', path: '/phone/calls', query: queryOf(args, ['contactId', 'limit']) })
        case 'get_call': return call({ method: 'GET', path: `/phone/calls/${enc(reqId(args))}` })
        case 'activities': return call({ method: 'GET', path: '/activities', query: queryOf(args, ['contactId', 'companyId', 'opportunityId', 'limit']) })
        default: throw new Error(`Unknown tasks/notes op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_lists_fields',
    description: 'Manage tags, custom fields, custom values, saved smart lists, and global CRM search.',
    inputSchema: opSchema(['list_tags', 'create_tag', 'update_tag', 'delete_tag', 'list_fields', 'create_field', 'update_field', 'delete_field', 'list_values', 'create_value', 'list_smart_lists', 'save_smart_list', 'delete_smart_list', 'search'], {
      id: { type: 'string' },
      object: { type: 'string', enum: ['contact', 'company', 'opportunity'] },
      q: { type: 'string' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list_tags': return call({ method: 'GET', path: '/tags' })
        case 'create_tag': return call({ method: 'POST', path: '/tags', body: obj(args.data) })
        case 'update_tag': return call({ method: 'PATCH', path: `/tags/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_tag': return call({ method: 'DELETE', path: `/tags/${enc(reqId(args))}` })
        case 'list_fields': return call({ method: 'GET', path: '/fields' })
        case 'create_field': return call({ method: 'POST', path: '/fields', body: obj(args.data) })
        case 'update_field': return call({ method: 'PATCH', path: `/fields/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_field': return call({ method: 'DELETE', path: `/fields/${enc(reqId(args))}` })
        case 'list_values': return call({ method: 'GET', path: '/values' })
        case 'create_value': return call({ method: 'POST', path: '/values', body: obj(args.data) })
        case 'list_smart_lists': return call({ method: 'GET', path: '/lists', query: queryOf(args, ['object']) })
        case 'save_smart_list': return args.id ? call({ method: 'PATCH', path: `/lists/${enc(args.id)}`, body: obj(args.data) }) : call({ method: 'POST', path: '/lists', body: obj(args.data) })
        case 'delete_smart_list': return call({ method: 'DELETE', path: `/lists/${enc(reqId(args))}` })
        case 'search': return call({ method: 'GET', path: '/search', query: { q: String(args.q ?? '') } })
        default: throw new Error(`Unknown lists/fields op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_calendars',
    description: 'Manage booking calendars, free slots, booking links, and appointments.',
    inputSchema: opSchema(['list_calendars', 'create_calendar', 'update_calendar', 'delete_calendar', 'free_slots', 'booking_link', 'list_appointments', 'get_appointment', 'book_appointment', 'update_appointment', 'delete_appointment'], {
      id: { type: 'string' },
      contactId: { type: 'string' },
      calendarId: { type: 'string' },
      from: { type: 'integer' },
      to: { type: 'integer' },
      upcoming: { type: 'boolean' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list_calendars': return call({ method: 'GET', path: '/calendars' })
        case 'create_calendar': return call({ method: 'POST', path: '/calendars', body: obj(args.data) })
        case 'update_calendar': return call({ method: 'PATCH', path: `/calendars/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_calendar': return call({ method: 'DELETE', path: `/calendars/${enc(reqId(args))}` })
        case 'free_slots': return call({ method: 'GET', path: `/calendars/${enc(reqId(args))}/slots`, query: queryOf(args, ['from', 'to']) })
        case 'booking_link': return call({ method: 'GET', path: `/calendars/${enc(reqId(args))}/link`, query: queryOf(args, ['contactId']) })
        case 'list_appointments': return call({ method: 'GET', path: '/appointments', query: queryOf(args, ['contactId', 'calendarId', 'from', 'to', 'upcoming']) })
        case 'get_appointment': return call({ method: 'GET', path: `/appointments/${enc(reqId(args))}` })
        case 'book_appointment': return call({ method: 'POST', path: '/appointments', body: obj(args.data) })
        case 'update_appointment': return call({ method: 'PATCH', path: `/appointments/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_appointment': return call({ method: 'DELETE', path: `/appointments/${enc(reqId(args))}` })
        default: throw new Error(`Unknown calendars op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_knowledge_files',
    description: 'Search and manage knowledge notes/sources and CRM file attachments.',
    inputSchema: opSchema(['list_knowledge', 'search_knowledge', 'create_knowledge', 'update_knowledge', 'delete_knowledge', 'list_files', 'update_file', 'delete_file'], {
      id: { type: 'string' },
      q: { type: 'string' },
      contactId: { type: 'string' },
      companyId: { type: 'string' },
      opportunityId: { type: 'string' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list_knowledge': return call({ method: 'GET', path: '/knowledge' })
        case 'search_knowledge': return call({ method: 'GET', path: '/knowledge/search', query: { q: String(args.q ?? '') } })
        case 'create_knowledge': return call({ method: 'POST', path: '/knowledge', body: obj(args.data) })
        case 'update_knowledge': return call({ method: 'PATCH', path: `/knowledge/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_knowledge': return call({ method: 'DELETE', path: `/knowledge/${enc(reqId(args))}` })
        case 'list_files': return call({ method: 'GET', path: '/files', query: queryOf(args, ['contactId', 'companyId', 'opportunityId']) })
        case 'update_file': return call({ method: 'PATCH', path: `/files/${enc(reqId(args))}`, body: obj(args.data) })
        case 'delete_file': return call({ method: 'DELETE', path: `/files/${enc(reqId(args))}` })
        default: throw new Error(`Unknown knowledge/files op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_approvals',
    description: 'List, stage, edit, deny, or approve pending requests. Tokens set to always_ask cannot self-approve.',
    inputSchema: opSchema(['list', 'count', 'get', 'stage', 'edit', 'approve', 'deny'], {
      id: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'approved', 'denied', 'failed', 'expired'] },
      tool: { type: 'string' },
      input: { type: 'object' },
      summary: { type: 'string' },
      contactId: { type: 'string' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list': return call({ method: 'GET', path: '/ai/approvals', query: queryOf(args, ['status']) })
        case 'count': return call({ method: 'GET', path: '/ai/approvals/count' })
        case 'get': return call({ method: 'GET', path: `/ai/approvals/${enc(reqId(args))}` })
        case 'stage': return call({ method: 'POST', path: '/ai/approvals', body: { tool: args.tool, input: args.input ?? obj(args.data), summary: args.summary, contactId: args.contactId } })
        case 'edit': return call({ method: 'PATCH', path: `/ai/approvals/${enc(reqId(args))}`, body: { args: args.input ?? obj(args.data) } })
        case 'approve': return call({ method: 'POST', path: `/ai/approvals/${enc(reqId(args))}/approve`, body: obj(args.data) })
        case 'deny': return call({ method: 'POST', path: `/ai/approvals/${enc(reqId(args))}/deny` })
        default: throw new Error(`Unknown approvals op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_locks_blocklist',
    description: 'Acquire, renew, and release short-lived contact locks, and inspect or add never-email entries including permanent SHA-256 digests.',
    inputSchema: opSchema(['list_locks', 'acquire_lock', 'renew_lock', 'release_lock', 'list_blocked', 'add_blocked', 'remove_blocked'], {
      id: { type: 'string', description: 'Never-email entry id' },
      targetKey: { type: 'string', description: 'Lock key such as contact:<id>' },
      ownerId: { type: 'string' },
      fencingToken: { type: 'integer' },
      ttlSeconds: { type: 'integer' },
      values: { type: 'array', items: { type: 'string' } },
      digests: { type: 'array', items: { type: 'string' } },
      digest: { type: 'string' },
      reason: { type: 'string', enum: ['unsubscribed', 'bounced', 'manual', 'competitor_conflict'] },
      sticky: { type: 'boolean' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'list_locks': return call({ method: 'GET', path: '/locks', query: queryOf(args, ['targetKey', 'ownerId']) })
        case 'acquire_lock': return call({ method: 'POST', path: '/locks/acquire', body: { targetKey: reqId(args, 'targetKey'), ownerId: args.ownerId, ttlSeconds: args.ttlSeconds } })
        case 'renew_lock': return call({ method: 'POST', path: '/locks/renew', body: { targetKey: reqId(args, 'targetKey'), ownerId: args.ownerId, fencingToken: args.fencingToken, ttlSeconds: args.ttlSeconds } })
        case 'release_lock': return call({ method: 'POST', path: '/locks/release', body: { targetKey: reqId(args, 'targetKey'), ownerId: args.ownerId, fencingToken: args.fencingToken } })
        case 'list_blocked': return call({ method: 'GET', path: '/blocklist' })
        case 'add_blocked': return call({ method: 'POST', path: '/blocklist', body: { values: args.values, digests: args.digests, digest: args.digest, reason: args.reason, sticky: args.sticky } })
        case 'remove_blocked': return call({ method: 'DELETE', path: `/blocklist/${enc(reqId(args))}` })
        default: throw new Error(`Unknown locks/never-email op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_admin',
    description: 'Inspect health, account, today brief, reports, dashboards, trash, backups, personal API tokens, team, and inbound hooks.',
    inputSchema: opSchema(['health', 'account', 'today', 'overview', 'connections', 'list_dashboards', 'run_dashboard', 'list_trash', 'restore_trash', 'list_backups', 'create_backup', 'list_tokens', 'create_token', 'revoke_token', 'list_team', 'trigger_hook'], {
      id: { type: 'string' },
      ids: { type: 'array', items: { type: 'string' } },
      range: { type: 'string' },
      data: { type: 'object' },
    }),
    async run(args, call) {
      switch (args.op) {
        case 'health': return call({ method: 'GET', path: '/health' })
        case 'account': return call({ method: 'GET', path: '/account' })
        case 'today': return call({ method: 'GET', path: '/reports/today' })
        case 'overview': return call({ method: 'GET', path: '/reports/overview', query: queryOf(args, ['range']) })
        case 'connections': return call({ method: 'GET', path: '/connections' })
        case 'list_dashboards': return call({ method: 'GET', path: '/dashboards' })
        case 'run_dashboard': return call({ method: 'POST', path: '/dashboards/run', body: obj(args.data) })
        case 'list_trash': return call({ method: 'GET', path: '/trash' })
        case 'restore_trash': return call({ method: 'POST', path: '/trash/back', body: { ids: Array.isArray(args.ids) ? args.ids : [reqId(args)] } })
        case 'list_backups': return call({ method: 'GET', path: '/backups' })
        case 'create_backup': return call({ method: 'POST', path: '/backups' })
        case 'list_tokens': return call({ method: 'GET', path: '/tokens' })
        case 'create_token': return call({ method: 'POST', path: '/tokens', body: obj(args.data) })
        case 'revoke_token': return call({ method: 'DELETE', path: `/tokens/${enc(reqId(args))}` })
        case 'list_team': return call({ method: 'GET', path: '/team' })
        case 'trigger_hook': return call({ method: 'POST', path: `/hooks/${enc(reqId(args))}`, body: obj(args.data) })
        default: throw new Error(`Unknown admin op "${String(args.op)}"`)
      }
    },
  },
  {
    name: 'homou_request',
    description: 'Call any Homou /api/* route directly with full authentication, rights, row visibility, and approval enforcement.',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], description: 'HTTP method' },
        path: { type: 'string', description: 'Route path under /api, such as /contacts or /reports/today' },
        query: { type: 'object', description: 'Optional query parameters' },
        body: { description: 'Optional JSON body or raw text body' },
        contentType: { type: 'string', description: 'Optional Content-Type header (defaults to application/json)' },
      },
      required: ['method', 'path'],
    },
    async run(args, call) {
      const parsed = z.object({
        method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']),
        path: z.string().trim().min(1).max(2000),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        body: z.unknown().optional(),
        contentType: z.string().max(200).optional(),
      }).parse(args)
      const normalized = parsed.path.startsWith('/api/') ? parsed.path.slice(4) : parsed.path.startsWith('/') ? parsed.path : `/${parsed.path}`
      if (normalized === '/mcp' || normalized.startsWith('/mcp/')) throw new Error('Recursive /api/mcp calls are not allowed')
      return call({ method: parsed.method, path: normalized, query: parsed.query, body: parsed.body, contentType: parsed.contentType })
    },
  },
]

export const MCP_RESOURCES: McpResourceDef[] = [
  {
    uri: 'homou://schema/routes',
    name: 'Homou API routes',
    description: 'All available /api/* HTTP routes exposed by this Homou server.',
    mimeType: 'application/json',
    async read(call, listRoutes) {
      const local = listRoutes()
      if (local.length) return { routes: local }
      const res = await call({ method: 'GET', path: '/mcp', query: { routes: 1 } })
      const routes = (res.data as { routes?: { method: string; path: string }[] } | null)?.routes ?? []
      return { routes }
    },
  },
  {
    uri: 'homou://account/summary',
    name: 'Homou account summary',
    description: 'Current account details, today overview, pending approvals count, and connection status.',
    mimeType: 'application/json',
    async read(call) {
      const [account, today, approvals, connections] = await Promise.all([
        call({ method: 'GET', path: '/account' }),
        call({ method: 'GET', path: '/reports/today' }),
        call({ method: 'GET', path: '/ai/approvals/count' }),
        call({ method: 'GET', path: '/connections' }),
      ])
      return {
        account: account.data,
        today: today.data,
        pendingApprovals: approvals.data,
        connections: connections.data,
      }
    },
  },
]
