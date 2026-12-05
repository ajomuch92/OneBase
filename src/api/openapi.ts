import type { FieldDefinition } from '../core/db.ts'

const JSON_TYPES: Record<FieldDefinition['type'], Record<string, unknown>> = {
  string: { type: 'string' }, text: { type: 'string' }, number: { type: 'number' },
  boolean: { type: 'boolean' }, date: { type: 'string', format: 'date' },
  datetime: { type: 'string', format: 'date-time' }, json: {},
  relation: { type: 'string', description: 'Record id' }, file: { type: 'string', description: 'File URL' },
}

function fieldSchema(f: FieldDefinition): Record<string, unknown> {
  if (f.type === 'relation' && f.multiple) return { type: 'array', items: { type: 'string' }, description: `Ids of ${f.collection} records` }
  const s: Record<string, unknown> = { ...JSON_TYPES[f.type] }
  const text = f.type === 'string' || f.type === 'text'
  if (f.min !== undefined) s[text ? 'minLength' : 'minimum'] = f.min
  if (f.max !== undefined) s[text ? 'maxLength' : 'maximum'] = f.max
  if (f.pattern) s.pattern = f.pattern
  if (f.enum)    s.enum    = f.enum
  if (f.default !== undefined) s.default = f.default
  if (f.type === 'relation' && f.collection) s.description = `Id of a ${f.collection} record`
  return s
}

const ref  = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } })
const ok   = (schema: unknown, description = 'OK') => ({ description, ...json(schema) })
const err  = { description: 'Error', ...json(ref('Error')) }
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
const expand  = { name: 'expand', in: 'query', schema: { type: 'string' }, description: 'Comma-separated relation fields to expand, e.g. `author,comments.author`' }

/** OpenAPI 3.0 document for the REST API of the given collections. */
export function generateOpenAPI(
  collections: Array<{ name: string; fields: Record<string, FieldDefinition> }>,
  serverUrl = 'http://localhost:3000',
) {
  const schemas: Record<string, unknown> = {
    Error: { type: 'object', properties: { error: { type: 'string' } } },
    User:  { type: 'object', properties: { id: { type: 'string' }, email: { type: 'string' }, role: { type: 'string' }, verified: { type: 'boolean' } } },
    AuthTokens: { type: 'object', properties: { token: { type: 'string' }, expiresAt: { type: 'string', format: 'date-time' }, user: ref('User') } },
  }
  const paths: Record<string, unknown> = {}

  for (const { name, fields } of collections) {
    const input = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, fieldSchema(f)]))
    // `hidden` fields are writable but never returned to non-admins.
    const output   = Object.fromEntries(Object.entries(input).filter(([k]) => !fields[k]!.hidden))
    const required = Object.keys(fields).filter(k => fields[k]!.required && fields[k]!.default === undefined)
    schemas[name] = {
      type: 'object',
      properties: { id: { type: 'string' }, ...output, created_at: { type: 'string' }, updated_at: { type: 'string' }, expand: { type: 'object' } },
    }
    schemas[`${name}Input`] = { type: 'object', properties: input, ...(required.length ? { required } : {}) }
    schemas[`${name}Update`] = { type: 'object', properties: input }

    paths[`/api/${name}`] = {
      get: {
        tags: [name], summary: `List ${name}`,
        description: 'Filter with `?field=value` or `?field[op]=value` (op: eq, ne, gt, gte, lt, lte, like, in).',
        parameters: [
          { name: 'limit',  in: 'query', schema: { type: 'integer', default: 50, maximum: 500 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
          { name: 'sort',   in: 'query', schema: { type: 'string', default: 'created_at' } },
          { name: 'order',  in: 'query', schema: { type: 'string', enum: ['asc', 'desc'], default: 'desc' } },
          { name: 'q',      in: 'query', schema: { type: 'string' }, description: 'Search across string/text fields' },
          expand,
        ],
        responses: {
          200: ok({ type: 'object', properties: { items: { type: 'array', items: ref(name) }, total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' } } }),
          default: err,
        },
      },
      post: {
        tags: [name], summary: `Create a ${name} record`,
        requestBody: { required: true, ...json(ref(`${name}Input`)) },
        responses: { 201: ok(ref(name), 'Created'), default: err },
      },
    }
    paths[`/api/${name}/{id}`] = {
      get:    { tags: [name], summary: `Get a ${name} record`, parameters: [idParam, expand], responses: { 200: ok(ref(name)), default: err } },
      patch:  { tags: [name], summary: `Update a ${name} record`, parameters: [idParam], requestBody: { required: true, ...json(ref(`${name}Update`)) }, responses: { 200: ok(ref(name)), default: err } },
      delete: { tags: [name], summary: `Delete a ${name} record`, parameters: [idParam], responses: { 200: ok({ type: 'object', properties: { ok: { type: 'boolean' } } }), default: err } },
    }
  }

  const body = (props: string[]) => ({ required: true, ...json({ type: 'object', required: props, properties: Object.fromEntries(props.map(p => [p, { type: 'string' }])) }) })
  const okOnly = ok({ type: 'object', properties: { ok: { type: 'boolean' } } })
  const auth = (summary: string, props: string[] | null, response: unknown, open = false) => ({
    post: { tags: ['auth'], summary, ...(open ? { security: [] } : {}), ...(props ? { requestBody: body(props) } : {}), responses: { 200: response, default: err } },
  })
  Object.assign(paths, {
    '/api/auth/register':               auth('Create an account', ['email', 'password'], ok({ type: 'object', properties: { user: ref('User') } }), true),
    '/api/auth/login':                  auth('Sign in', ['email', 'password'], ok(ref('AuthTokens')), true),
    '/api/auth/logout':                 auth('Sign out (revokes the token)', null, okOnly),
    '/api/auth/refresh':                auth('Trade the current token for a fresh one', null, ok(ref('AuthTokens'))),
    '/api/auth/change-password':        auth('Change password', ['currentPassword', 'newPassword'], ok(ref('AuthTokens'))),
    '/api/auth/request-verification':   auth('Send the email-verification message again', null, okOnly),
    '/api/auth/verify':                 auth('Confirm an email address', ['token'], ok({ type: 'object', properties: { user: ref('User') } }), true),
    '/api/auth/request-password-reset': auth('Send a password-reset message', ['email'], okOnly, true),
    '/api/auth/reset-password':         auth('Set a new password with a reset token', ['token', 'password'], okOnly, true),
    '/api/auth/me': { get: { tags: ['auth'], summary: 'Current user', responses: { 200: ok({ type: 'object', properties: { user: ref('User') } }), default: err } } },
  })

  return {
    openapi: '3.0.3',
    info: { title: 'OneBase API', version: '0.1.0' },
    servers: [{ url: serverUrl }],
    components: { schemas, securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    // Whether a call actually needs a token depends on each collection's permission rules.
    security: [{ bearer: [] }],
    paths,
  }
}
