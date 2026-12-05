// API regression tests. `bun test` runs them against in-memory SQLite.
// To exercise another engine, point ONEBASE_DB_* at an EMPTY database and
// run `ONEBASE_TEST_REAL_DB=true bun test` (the suite creates and drops tables).
import { test, expect, beforeAll } from 'bun:test'
import { initDB, getDB } from './db.ts'
import { createApp } from './router.ts'
import { createCollection, updateCollection, parsePage } from './collections.ts'
import { loadDBConfig } from './config.ts'
import { definePermissions, PRESETS } from './permissions.ts'
import { authService, defineAuthMailer, type AuthMail } from './auth.ts'

process.env.ONEBASE_RATE_LIMIT_DISABLED = 'true'

let app: ReturnType<typeof createApp>
let token: string, token2: string, adminToken: string
const mails: AuthMail[] = []

const call = (path: string, init: RequestInit = {}, as: string | null = token) =>
  app.fetch(new Request(`http://x${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(as ? { Authorization: `Bearer ${as}` } : {}) },
  }), { server: null })
const post  = (path: string, body: unknown, as?: string | null) => call(path, { method: 'POST',  body: JSON.stringify(body) }, as)
const patch = (path: string, body: unknown, as?: string | null) => call(path, { method: 'PATCH', body: JSON.stringify(body) }, as)
const json  = async (res: Response | Promise<Response>) => (await res).json() as Promise<any>

beforeAll(async () => {
  await initDB(process.env.ONEBASE_TEST_REAL_DB === 'true' ? loadDBConfig() : { client: 'sqlite', path: ':memory:' })
  defineAuthMailer(m => { mails.push(m) })
  await createCollection('notes', { fields: {
    title:    { type: 'string', required: true, min: 2, max: 20 },
    status:   { type: 'string', enum: ['draft', 'live'], default: 'draft' },
    slug:     { type: 'string', pattern: '^[a-z-]+$', unique: true },
    score:    { type: 'number', min: 0, max: 10 },
    done:     { type: 'boolean' },
    meta:     { type: 'json' },
    internal: { type: 'string', hidden: true },
  } })
  definePermissions('notes', { list: 'public', read: 'public', create: 'auth', update: 'auth', delete: 'auth' })
  await createCollection('todos', { fields: { text: { type: 'string' }, authorId: { type: 'relation', collection: 'users' } } })
  definePermissions('todos', PRESETS.OWNER_ONLY())
  app = createApp()
  for (const [email, role] of [['joe@test.dev', 'user'], ['ann@test.dev', 'user'], ['root@test.dev', 'admin']] as const) {
    await authService.register(email, 'password1', role)
  }
  token      = (await authService.login('joe@test.dev', 'password1')).token
  token2     = (await authService.login('ann@test.dev', 'password1')).token
  adminToken = (await authService.login('root@test.dev', 'password1')).token
})

test('public register ignores role', async () => {
  const res = await post('/api/auth/register', { email: 'e@test.dev', password: 'password1', role: 'admin' }, null)
  expect((await json(res)).user.role).toBe('user')
})

test('system tables are not collections', async () => {
  for (const t of ['_ob_users', '_ob_sessions', '_ob_plugin_store', 'sqlite_master']) {
    expect((await call(`/api/${t}`)).status).toBe(404)
  }
  const me = (await json(call('/api/auth/me'))).user
  expect((await patch(`/api/_ob_users/${me.id}`, { role: 'admin' })).status).toBe(404)
  expect((await getDB().get<any>('SELECT role FROM _ob_users WHERE id = ?', [me.id])).role).toBe('user')
})

test('identifiers from the request must be real fields', async () => {
  const inj = encodeURIComponent('(SELECT password_hash FROM _ob_users LIMIT 1)')
  expect((await call(`/api/notes?sort=${inj}`, {}, null)).status).toBe(400)
  expect((await call(`/api/notes?${inj}=x`, {}, null)).status).toBe(400)
  expect((await post('/api/notes', { title: 'aa', nope: 1 })).status).toBe(400)
  expect((await call('/api/notes?sort=title&title=a', {}, null)).status).toBe(200)
})

test('schema validation and stored forms', async () => {
  const bad = async (body: unknown) => { const r = await post('/api/notes', body); expect(r.status).toBe(400); return (await json(r)).error }
  expect(await bad({})).toContain('"title" is required')
  expect(await bad({ title: 'a' })).toContain('at least 2')
  expect(await bad({ title: 'ok', status: 'nope' })).toContain('one of')
  expect(await bad({ title: 'ok', slug: 'Bad Slug' })).toContain('invalid format')
  expect(await bad({ title: 'ok', score: 11 })).toContain('at most 10')
  expect(await bad({ title: 'ok', score: '5' })).toContain('must be a number')
  expect(await bad({ title: 'ok', done: 'maybe' })).toContain('must be a boolean')

  const rec = await json(post('/api/notes', { title: 'first', slug: 'first', score: 5, done: true, meta: { a: [1] }, internal: 's3cret' }))
  expect(rec).toMatchObject({ title: 'first', status: 'draft', score: 5, done: true, meta: { a: [1] } })
  // a UNIQUE violation is a 409 with no driver wording
  const dup = await post('/api/notes', { title: 'again', slug: 'first' })
  expect(dup.status).toBe(409)
  expect((await json(dup)).error).not.toContain('constraint')

  const upd = await json(patch(`/api/notes/${rec.id}`, { id: 'hacked', created_at: '1970', title: 'second', done: false, score: '' }))
  expect(upd).toMatchObject({ id: rec.id, created_at: rec.created_at, title: 'second', done: false, score: null })
  expect((await patch(`/api/notes/${rec.id}`, { title: null })).status).toBe(400)
})

test('hidden fields: only admins see, filter or sort by them', async () => {
  const [mine]  = (await json(call('/api/notes'))).items
  const [admin] = (await json(call('/api/notes', {}, adminToken))).items
  expect(mine.internal).toBeUndefined()
  expect(admin.internal).toBe('s3cret')
  expect((await json(call(`/api/notes/${mine.id}`))).internal).toBeUndefined()
  expect((await call('/api/notes?internal=s3cret')).status).toBe(400)
  expect((await call('/api/notes?sort=internal')).status).toBe(400)
  expect((await json(call('/api/notes?q=s3cret', {}, adminToken))).total).toBe(0)  // search never covers hidden fields
})

test('filter operators and search', async () => {
  await post('/api/notes', { title: 'Alpha', score: 1, done: false, status: 'live' })
  await post('/api/notes', { title: 'Beta',  score: 9, done: true })
  const total = async (qs: string) => { const r = await call(`/api/notes?${qs}`, {}, null); expect(r.status).toBe(200); return (await json(r)).total }
  expect(await total('score[gt]=4')).toBe(1)
  expect(await total('score[lte]=1')).toBe(1)
  expect(await total('score[in]=1,9')).toBe(2)
  expect(await total('done=true')).toBe(1)
  expect(await total('status[ne]=draft')).toBe(1)
  expect(await total('title[like]=Al%25')).toBe(1)
  expect(await total('q=ETA')).toBe(1)
  expect(await total('q=alp&score[lt]=5')).toBe(1)
  expect((await call('/api/notes?score[bogus]=1', {}, null)).status).toBe(400)
  expect((await call('/api/notes?score[gt]=abc', {}, null)).status).toBe(400)
})

test('row-level list rule (OWNER_ONLY)', async () => {
  const a = await json(post('/api/todos', { text: 'joe 1' }))
  await post('/api/todos', { text: 'ann 1' }, token2)
  expect(a.authorId).toBeTruthy()
  const list = async (as: string, qs = '') => (await json(call(`/api/todos${qs}`, {}, as)))
  expect((await list(token)).items.map((t: any) => t.text)).toEqual(['joe 1'])
  expect((await list(token)).total).toBe(1)
  expect((await list(token2)).items.map((t: any) => t.text)).toEqual(['ann 1'])
  expect((await list(adminToken)).total).toBe(2)
  // the rule's filter can't be widened from the query string
  const ann = (await json(call('/api/auth/me', {}, token2))).user
  expect((await list(token, `?authorId=${ann.id}`)).total).toBe(0)
  expect((await call(`/api/todos/${a.id}`, {}, token2)).status).toBe(403)
  expect((await post('/api/todos', { text: 'x', authorId: ann.id })).status).toBe(403)
  expect((await call('/api/todos', {}, null)).status).toBe(401)
})

test('account flow: verify, reset, change password, refresh', async () => {
  await post('/api/auth/register', { email: 'flow@test.dev', password: 'password1' }, null)
  const verifyMail = mails.findLast(m => m.email === 'flow@test.dev' && m.type === 'verify')!
  expect((await json(post('/api/auth/verify', { token: verifyMail.token }, null))).user.verified).toBe(true)

  let t = (await json(post('/api/auth/login', { email: 'flow@test.dev', password: 'password1' }, null))).token
  // a session token is not a mail token, and vice versa
  expect((await post('/api/auth/reset-password', { token: t, password: 'password2' }, null)).status).toBe(400)
  expect((await call('/api/auth/me', {}, verifyMail.token)).status).toBe(401)

  expect((await post('/api/auth/request-password-reset', { email: 'nobody@test.dev' }, null)).status).toBe(200)
  await post('/api/auth/request-password-reset', { email: 'flow@test.dev' }, null)
  const reset = mails.findLast(m => m.type === 'reset')!
  expect(reset.email).toBe('flow@test.dev')
  expect((await post('/api/auth/reset-password', { token: reset.token, password: 'short' }, null)).status).toBe(400)
  expect((await post('/api/auth/reset-password', { token: reset.token, password: 'password2' }, null)).status).toBe(200)
  expect((await post('/api/auth/reset-password', { token: reset.token, password: 'password3' }, null)).status).toBe(400) // single use
  expect((await call('/api/auth/me', {}, t)).status).toBe(401)                                                          // old sessions revoked

  t = (await json(post('/api/auth/login', { email: 'flow@test.dev', password: 'password2' }, null))).token
  expect((await post('/api/auth/change-password', { currentPassword: 'wrong', newPassword: 'password4' }, t)).status).toBe(401)
  const changed = await json(post('/api/auth/change-password', { currentPassword: 'password2', newPassword: 'password4' }, t))
  expect((await call('/api/auth/me', {}, t)).status).toBe(401)
  const fresh = await json(post('/api/auth/refresh', {}, changed.token))
  expect(fresh.token).not.toBe(changed.token)
  expect((await call('/api/auth/me', {}, changed.token)).status).toBe(401)
  expect((await call('/api/auth/me', {}, fresh.token)).status).toBe(200)
})

test('admin: password change revokes sessions, own role is locked, openapi', async () => {
  const joe = (await json(call('/api/auth/me'))).user
  const extra = (await authService.login('joe@test.dev', 'password1')).token
  expect((await patch(`/admin/api/users/${joe.id}`, { password: 'password9' }, adminToken)).status).toBe(200)
  expect((await call('/api/auth/me', {}, extra)).status).toBe(401)
  token = (await authService.login('joe@test.dev', 'password9')).token  // joe's old one was revoked too
  const root = (await json(call('/api/auth/me', {}, adminToken))).user
  expect((await patch(`/admin/api/users/${root.id}`, { role: 'user' }, adminToken)).status).toBe(400)

  expect((await call('/admin/api/openapi.json', {}, null)).status).toBe(401)
  const spec = await json(call('/admin/api/openapi.json', {}, adminToken))
  expect(spec.paths['/api/notes'].get).toBeDefined()
  expect(spec.components.schemas.notesInput.required).toEqual(['title'])
  expect(spec.components.schemas.notesInput.properties.title).toMatchObject({ minLength: 2, maxLength: 20 })
  expect(spec.components.schemas.notes.properties.internal).toBeUndefined()
})

test('adding fields to a collection that already has rows', async () => {
  await updateCollection('todos', { fields: {
    text: { type: 'string' }, authorId: { type: 'relation', collection: 'users' },
    priority: { type: 'number', required: true },          // NOT NULL without a default can't be added to existing rows
    label:    { type: 'string', default: "it's new" },
    urgent:   { type: 'boolean', default: true },
  } })
  const { items } = await json(call('/api/todos', {}, adminToken))
  expect(items[0]).toMatchObject({ priority: null, label: "it's new", urgent: true })
  expect((await post('/api/todos', { text: 'no priority' })).status).toBe(400)
  expect(await json(post('/api/todos', { text: 'p', priority: 2 }))).toMatchObject({ priority: 2, label: "it's new", urgent: true })
})

test('unexpected errors are a generic 500', async () => {
  await getDB().run('DROP TABLE todos')
  const res = await call('/api/todos', {}, adminToken)
  expect(res.status).toBe(500)
  expect((await json(res)).error).toBe('Internal server error')
})

test('parsePage clamps junk', () => {
  expect(parsePage('-1', '-5')).toEqual({ limit: 50, offset: 0 })
  expect(parsePage('abc', 'x')).toEqual({ limit: 50, offset: 0 })
  expect(parsePage('9999', '10')).toEqual({ limit: 500, offset: 10 })
  expect(parsePage(undefined, undefined, 20)).toEqual({ limit: 20, offset: 0 })
})

test('JWT secret is generated, not the public default', async () => {
  const row = await getDB().get<any>("SELECT value FROM _ob_plugin_store WHERE store_key = 'system:jwt_secret'")
  expect(row.value.length).toBeGreaterThan(40)
})
