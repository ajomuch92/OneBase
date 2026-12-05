// Regression tests for the access-control / injection fixes. Run: bun test
import { test, expect, beforeAll } from 'bun:test'
import { initDB, getDB } from './db.ts'
import { createApp } from './router.ts'
import { createCollection, parsePage } from './collections.ts'
import { definePermissions } from './permissions.ts'
import { authService } from './auth.ts'

process.env.ONEBASE_RATE_LIMIT_DISABLED = 'true'

let app: ReturnType<typeof createApp>
let token: string

const call = (path: string, init: RequestInit = {}, auth = true) =>
  app.fetch(new Request(`http://x${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) },
  }), { server: null })

beforeAll(async () => {
  await initDB({ client: 'sqlite', path: ':memory:' })
  await createCollection('notes', { fields: { title: { type: 'string' }, ownerId: { type: 'string' } } })
  definePermissions('notes', { list: 'public', read: 'public', create: 'auth', update: 'auth' })
  app = createApp()
  await authService.register('joe@test.dev', 'password1')
  token = (await authService.login('joe@test.dev', 'password1')).token
})

test('public register ignores role', async () => {
  const res = await call('/api/auth/register', { method: 'POST', body: JSON.stringify({ email: 'e@test.dev', password: 'password1', role: 'admin' }) }, false)
  expect((await res.json() as any).user.role).toBe('user')
})

test('system tables are not collections', async () => {
  for (const t of ['_ob_users', '_ob_sessions', '_ob_plugin_store', 'sqlite_master']) {
    expect((await call(`/api/${t}`)).status).toBe(404)
  }
  const me = (await (await call('/api/auth/me')).json() as any).user
  expect((await call(`/api/_ob_users/${me.id}`, { method: 'PATCH', body: '{"role":"admin"}' })).status).toBe(404)
  expect((await getDB().get<any>('SELECT role FROM _ob_users WHERE id = ?', [me.id])).role).toBe('user')
})

test('identifiers from the request must be real fields', async () => {
  const inj = encodeURIComponent('(SELECT password_hash FROM _ob_users LIMIT 1)')
  expect((await call(`/api/notes?sort=${inj}`, {}, false)).status).toBe(400)
  expect((await call(`/api/notes?${inj}=x`, {}, false)).status).toBe(400)
  expect((await call('/api/notes', { method: 'POST', body: '{"title":"a","nope":1}' })).status).toBe(400)
  expect((await call('/api/notes?sort=title&title=a', {}, false)).status).toBe(200)
})

test('update cannot change id / created_at', async () => {
  const rec = await (await call('/api/notes', { method: 'POST', body: '{"title":"a"}' })).json() as any
  const upd = await (await call(`/api/notes/${rec.id}`, { method: 'PATCH', body: '{"id":"hacked","created_at":"1970","title":"b"}' })).json() as any
  expect(upd).toMatchObject({ id: rec.id, created_at: rec.created_at, title: 'b' })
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
