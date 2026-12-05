import { Hono } from 'hono'
import { extractAuth, requireAdmin } from '../../core/auth.ts'
import {
  parsePage, getCollection,
  createCollection, updateCollection, deleteCollection, listStoredCollections,
} from '../../core/collections.ts'
import { realtimeService } from '../../core/realtime.ts'
import { getDB } from '../../core/db.ts'
import type { CollectionSchemaJSON, DBAdapter } from '../../core/db.ts'
import { getCronStatus, triggerCronJob } from '../../core/cron.ts'
import { authService } from '../../core/auth.ts'
import { generateOpenAPI } from '../openapi.ts'
import { join } from 'path'

async function countTable(db: DBAdapter, name: string): Promise<number> {
  try {
    const row = await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM ${db.quoteIdent(name)}`)
    return Number(row?.c ?? 0)
  } catch {
    return 0
  }
}

export const adminRouter = new Hono()

// ─── Bundle cache ─────────────────────────────────────────────────────────────

let _bundle: string | null = null

export async function prebuildAdminBundle() {
  const entrypoint = join(import.meta.dir, 'client/index.tsx')
  console.log('[admin] Building UI bundle...')

  try {
    const result = await Bun.build({
      entrypoints: [entrypoint],
      target:      'browser',
      minify:      false,
      define: {
        'process.env.NODE_ENV': '"development"',
      },
      // Tell Bun to use hono/jsx/dom as the JSX runtime for the client bundle
      // so we don't need react or react-dom installed
      external: [],
    })

    if (!result.success) throw new Error(result.logs.map(l => l.message).join('\n'))

    _bundle = await result.outputs[0].text()
    console.log(`[admin] UI bundle ready (${(_bundle.length / 1024).toFixed(1)} KB)`)
  } catch (buildErr) {
    // `Bun.build()` reads real files off disk, which don't exist inside a
    // `bun build --compile` binary (client/ is embedded as bundled module
    // code, not raw files). Fall back to the bundle produced ahead of time
    // by `bun run build:admin` and embedded into the exe at compile time.
    try {
      const generated = (await import('./client.generated.txt', { with: { type: 'text' } })).default as string
      _bundle = generated
      console.log(`[admin] UI bundle loaded from embedded build (${(_bundle.length / 1024).toFixed(1)} KB)`)
    } catch (fallbackErr) {
      console.error('[admin] Bundle failed:\n' + String(buildErr))
      console.error('[admin] Fallback also failed:\n' + String(fallbackErr))
      _bundle = `console.error("[OneBase] Admin UI bundle failed to compile. Check server logs.")`
    }
  }
}

// ─── Shell HTML ───────────────────────────────────────────────────────────────

const SHELL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>OneBase Admin</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --bg: #0f1117; --surface: #1a1d27; --border: #2a2d3a;
      --text: #e2e4f0; --muted: #6b7280; --accent: #6366f1; --accent2: #818cf8;
      --green: #10b981; --red: #ef4444; --r: 8px;
      --font: system-ui, -apple-system, sans-serif;
    }
    body { background: var(--bg); color: var(--text); font-family: var(--font); font-size: 14px; }
    #app { min-height: 100vh; }
    .ob-boot { display: flex; align-items: center; justify-content: center; min-height: 100vh;
      color: var(--muted); font-size: 13px; gap: 10px; }
    .ob-boot-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent);
      animation: pulse 1s infinite; }
    @keyframes pulse { 0%,100% { opacity: .3 } 50% { opacity: 1 } }
  </style>
</head>
<body>
  <div id="app">
    <div class="ob-boot"><div class="ob-boot-dot"></div> Loading OneBase…</div>
  </div>
  <script type="module" src="/admin/client.js"></script>
</body>
</html>`

// ─── Routes ───────────────────────────────────────────────────────────────────

adminRouter.get('/', (c) => c.html(SHELL_HTML))

adminRouter.get('/client.js', (c) => {
  if (!_bundle) {
    return c.text('console.error("[OneBase] Bundle not ready yet, reload in a moment")', 503,
      { 'Content-Type': 'application/javascript' })
  }
  return c.text(_bundle, 200, {
    'Content-Type':  'application/javascript',
    'Cache-Control': 'no-cache',
  })
})

// ─── Admin API ────────────────────────────────────────────────────────────────

adminRouter.get('/api/stats', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const db     = getDB()
  const stored = await listStoredCollections()
  const collections = await Promise.all(stored.map(async s => ({
    name:  s.name,
    count: await countTable(db, s.name),
  })))
  return c.json({ collections, realtimeConnections: realtimeService.connectionCount })
})

adminRouter.get('/api/collections', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const db     = getDB()
  const stored = await listStoredCollections()
  const collections = await Promise.all(stored.map(async s => ({
    name:   s.name,
    fields: s.schema.fields,
    count:  await countTable(db, s.name),
  })))
  return c.json(collections)
})

adminRouter.post('/api/collections', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const { name, schema } = await c.req.json<{ name: string; schema: CollectionSchemaJSON }>()
  await createCollection(name, schema)
  return c.json({ ok: true, name }, 201)
})

adminRouter.put('/api/collections/:name', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const { schema } = await c.req.json<{ schema: CollectionSchemaJSON }>()
  await updateCollection(c.req.param('name'), schema)
  return c.json({ ok: true })
})

adminRouter.delete('/api/collections/:name', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  await deleteCollection(c.req.param('name'))
  return c.json({ ok: true })
})

adminRouter.get('/api/collections/:name/records', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const name   = c.req.param('name')
  const { limit, offset } = parsePage(c.req.query('limit'), c.req.query('offset'), 20)
  const svc = getCollection(name)
  return c.json({ items: await svc.list({ limit, offset }), total: await svc.count(), limit, offset })
})

// OpenAPI 3 document for every collection (code-defined and UI-created).
adminRouter.get('/api/openapi.json', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const collections = (await listStoredCollections()).map(s => ({ name: s.name, fields: s.schema.fields }))
  return c.json(generateOpenAPI(collections, new URL(c.req.url).origin))
})

// ─── Indexes ──────────────────────────────────────────────────────────────────

const INDEX_NAME_RE = /^[a-z][a-z0-9_]*$/

adminRouter.get('/api/collections/:name/indexes', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const db   = getDB()
  const name = c.req.param('name')
  if (!(await db.tableExists(name))) return c.json({ error: 'Collection not found' }, 404)
  return c.json(await db.listIndexes(name))
})

adminRouter.post('/api/collections/:name/indexes', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const db   = getDB()
  const name = c.req.param('name')
  if (!(await db.tableExists(name))) return c.json({ error: 'Collection not found' }, 404)

  const { name: indexName, columns, unique } = await c.req.json<{ name: string; columns: string[]; unique?: boolean }>()
  if (!indexName || !INDEX_NAME_RE.test(indexName)) {
    return c.json({ error: 'Index name must be lowercase letters, numbers, underscores' }, 400)
  }
  if (!Array.isArray(columns) || columns.length === 0) {
    return c.json({ error: 'At least one column is required' }, 400)
  }
  if ((await db.listIndexes(name)).some(i => i.name === indexName)) {
    return c.json({ error: `Index "${indexName}" already exists` }, 409)
  }

  try {
    await db.createIndex(name, indexName, columns, !!unique)
    return c.json({ ok: true }, 201)
  } catch (e: any) {
    return c.json({ error: e.message }, 400)
  }
})

// Indexes can't have their columns/uniqueness altered in place on any of the
// three engines — "update" is drop + recreate under the same name.
adminRouter.put('/api/collections/:name/indexes/:indexName', async (c) => {
  const auth      = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const db        = getDB()
  const name      = c.req.param('name')
  const indexName = c.req.param('indexName')
  if (!(await db.tableExists(name))) return c.json({ error: 'Collection not found' }, 404)

  const { columns, unique } = await c.req.json<{ columns: string[]; unique?: boolean }>()
  if (!Array.isArray(columns) || columns.length === 0) {
    return c.json({ error: 'At least one column is required' }, 400)
  }
  if (!(await db.listIndexes(name)).some(i => i.name === indexName)) {
    return c.json({ error: 'Index not found' }, 404)
  }

  try {
    await db.dropIndex(name, indexName)
    await db.createIndex(name, indexName, columns, !!unique)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 400)
  }
})

adminRouter.delete('/api/collections/:name/indexes/:indexName', async (c) => {
  const auth      = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const db        = getDB()
  const name      = c.req.param('name')
  const indexName = c.req.param('indexName')
  if (!(await db.tableExists(name))) return c.json({ error: 'Collection not found' }, 404)
  if (!(await db.listIndexes(name)).some(i => i.name === indexName)) {
    return c.json({ error: 'Index not found' }, 404)
  }
  await db.dropIndex(name, indexName)
  return c.json({ ok: true })
})

adminRouter.get('/api/users', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const { limit, offset } = parsePage(c.req.query('limit'), c.req.query('offset'))
  const db        = getDB()
  const items     = await db.query('SELECT id, email, role, verified, created_at FROM _ob_users ORDER BY created_at DESC LIMIT ? OFFSET ?', [limit, offset])
  const totalRow  = await db.get<{ c: number }>('SELECT COUNT(*) as c FROM _ob_users')
  return c.json({ items, total: totalRow?.c ?? 0 })
})

// POST /admin/api/users — create user
adminRouter.post('/api/users', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const { email, password, role } = await c.req.json<{ email: string; password: string; role?: string }>()
  const user = await authService.register(email, password, role ?? 'user')
  return c.json({ user }, 201)
})

// PATCH /admin/api/users/:id — update role, password, verified
adminRouter.patch('/api/users/:id', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  const { role, password, verified } = await c.req.json<{ role?: string; password?: string; verified?: boolean }>()
  // Same reasoning as "can't delete yourself": an admin demoting themselves can leave nobody able to undo it.
  if (role !== undefined && role !== auth.user.role && auth.user.id === c.req.param('id')) {
    return c.json({ error: 'Cannot change your own role' }, 400)
  }
  const db = getDB()
  const user = await db.get<any>('SELECT * FROM _ob_users WHERE id = ?', [c.req.param('id')])
  if (!user) return c.json({ error: 'User not found' }, 404)

  const updates: string[] = []
  const params: unknown[] = []

  if (role !== undefined) { updates.push('role = ?'); params.push(role) }
  if (verified !== undefined) { updates.push('verified = ?'); params.push(verified ? 1 : 0) }
  // Also revokes that user's sessions — a password change must end any stolen login.
  if (password) await authService.setPassword(c.req.param('id'), password)

  if (updates.length > 0) {
    updates.push(`updated_at = ${db.nowSQL()}`)
    params.push(c.req.param('id'))
    await db.run(`UPDATE _ob_users SET ${updates.join(', ')} WHERE id = ?`, params)
  }

  const updated = await db.get('SELECT id, email, role, verified, created_at FROM _ob_users WHERE id = ?', [c.req.param('id')])
  return c.json({ user: updated })
})

// DELETE /admin/api/users/:id — delete user
adminRouter.delete('/api/users/:id', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)

  // Prevent deleting yourself
  if (auth.user.id === c.req.param('id')) {
    return c.json({ error: 'Cannot delete your own account' }, 400)
  }

  const db = getDB()
  const user = await db.get('SELECT id FROM _ob_users WHERE id = ?', [c.req.param('id')])
  if (!user) return c.json({ error: 'User not found' }, 404)

  await db.run('DELETE FROM _ob_users WHERE id = ?', [c.req.param('id')])
  return c.json({ ok: true })
})

// ─── Cron jobs ────────────────────────────────────────────────────────────────

adminRouter.get('/api/jobs', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  return c.json(getCronStatus())
})

adminRouter.post('/api/jobs/:name/run', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAdmin(auth)
  try {
    await triggerCronJob(c.req.param('name'))
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 404)
  }
})

// ─── SPA fallback ─────────────────────────────────────────────────────────────

// The client does its own URL-based routing (see client/hooks/useLocation.ts),
// so any /admin/* path not matched above — e.g. /admin/collections/posts —
// must still serve the shell so deep links and hard refreshes work. Registered
// last so it never shadows the routes above.
adminRouter.get('*', (c) => c.html(SHELL_HTML))
