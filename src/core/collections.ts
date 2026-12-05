import { getDB } from './db.ts'
import type { CollectionSchemaJSON, FieldDefinition } from './db.ts'
import type { CollectionPermissions } from './permissions.ts'
import { permissionEngine } from './permissions.ts'
import type { AuthUser } from './auth.ts'
import { pluginRunner } from '../plugins/loader.ts'
import { ApiError } from './errors.ts'

export interface CollectionRecord {
  id: string; [key: string]: unknown; created_at: string; updated_at: string
}

export interface QueryOptions {
  /** `field` or `field[op]` → value; see FILTER_OPS. */
  filter?: Record<string, unknown>; sort?: string
  order?: 'asc' | 'desc'; limit?: number; offset?: number
  /** Case-insensitive substring match across the collection's string/text fields. */
  search?: string
  /** Equality conditions the caller can't override (row-level `list` rules). */
  forced?: Record<string, unknown>
  /** Treat `hidden` fields as nonexistent for filter/sort (non-admin callers). */
  publicOnly?: boolean
}

export interface HookContext {
  userId?: string; role?: string; collection: string
}

export interface CollectionDefinition {
  name:         string
  fields:       Record<string, FieldDefinition>
  permissions?: CollectionPermissions
  hooks?: {
    beforeCreate?: (data: Record<string, unknown>, ctx: HookContext) => Promise<Record<string, unknown>>
    afterCreate?:  (record: CollectionRecord, ctx: HookContext) => Promise<void>
    beforeUpdate?: (id: string, data: Record<string, unknown>, ctx: HookContext) => Promise<Record<string, unknown>>
    afterUpdate?:  (record: CollectionRecord, ctx: HookContext) => Promise<void>
    beforeDelete?: (id: string, ctx: HookContext) => Promise<void>
    afterDelete?:  (id: string, ctx: HookContext) => Promise<void>
  }
}

const registry = new Map<string, CollectionDefinition>()

const SYSTEM_COLS = ['id', 'created_at', 'updated_at']
const IDENT_RE    = /^[A-Za-z_][A-Za-z0-9_]*$/

function assertFieldNames(schema: CollectionSchemaJSON) {
  for (const f of Object.keys(schema?.fields ?? {})) {
    if (!IDENT_RE.test(f) || SYSTEM_COLS.includes(f)) throw new ApiError(`Invalid field name "${f}"`)
  }
}

/** Clamps untrusted `limit`/`offset` query values (NaN, negatives, huge). */
export function parsePage(limit: unknown, offset: unknown, defaultLimit = 50) {
  const l = Math.trunc(Number(limit ?? defaultLimit))
  const o = Math.trunc(Number(offset ?? 0))
  return {
    limit:  Number.isFinite(l) && l > 0 ? Math.min(l, 500) : defaultLimit,
    offset: Number.isFinite(o) && o > 0 ? o : 0,
  }
}

export function defineCollection(def: CollectionDefinition): CollectionDefinition {
  registry.set(def.name, def)
  if (def.permissions) permissionEngine.register(def.name, def.permissions)
  return def
}

export function getCollectionDef(name: string) { return registry.get(name) }
export function getAllCollectionDefs()          { return Array.from(registry.values()) }

// ─── Sync schema → DB on startup ────────────────────────────────────────────

export async function syncCollections() {
  const db = getDB()
  for (const def of registry.values()) {
    const schema: CollectionSchemaJSON = { fields: def.fields }
    if (!(await db.tableExists(def.name))) {
      await db.createTable(def.name, def.fields)
      await db.insertIgnore('_ob_collections', ['id', 'name', 'schema'], [crypto.randomUUID(), def.name, JSON.stringify(schema)])
    } else {
      await applyDiff(def.name, schema)
      await db.run(`UPDATE _ob_collections SET ${db.quoteIdent('schema')} = ?, updated_at = ${db.nowSQL()} WHERE name = ?`,
        [JSON.stringify(schema), def.name])
    }
  }
}

// ─── Runtime collection management (from admin UI) ───────────────────────────

export async function createCollection(name: string, schema: CollectionSchemaJSON) {
  const db = getDB()
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new ApiError('Name must be lowercase letters, numbers, underscores')
  if (await db.tableExists(name)) throw new ApiError(`Collection "${name}" already exists`, 409)
  assertFieldNames(schema)
  await db.createTable(name, schema.fields)
  await db.insertIgnore('_ob_collections', ['id', 'name', 'schema'], [crypto.randomUUID(), name, JSON.stringify(schema)])
}

export async function updateCollection(name: string, newSchema: CollectionSchemaJSON) {
  const db = getDB()
  if (!(await findFields(name))) throw new ApiError(`Collection "${name}" not found`, 404)
  assertFieldNames(newSchema)
  await applyDiff(name, newSchema)
  await db.run(`UPDATE _ob_collections SET ${db.quoteIdent('schema')} = ?, updated_at = ${db.nowSQL()} WHERE name = ?`,
    [JSON.stringify(newSchema), name])
}

export async function deleteCollection(name: string) {
  const db = getDB()
  if (name.startsWith('_ob_')) throw new ApiError('Cannot delete system collections')
  await db.dropTable(name)
  await db.run('DELETE FROM _ob_collections WHERE name = ?', [name])
}

export async function listStoredCollections(): Promise<Array<{ id: string; name: string; schema: CollectionSchemaJSON; created_at: string }>> {
  const db   = getDB()
  const rows = await db.query<any>('SELECT * FROM _ob_collections ORDER BY created_at ASC')
  return rows.map(r => ({ ...r, schema: JSON.parse(r.schema) }))
}

// ─── Schema diffing ───────────────────────────────────────────────────────────

async function applyDiff(tableName: string, desired: CollectionSchemaJSON) {
  const db     = getDB()
  const live   = new Map((await db.getColumns(tableName)).map(c => [c.name, c]))
  const SYSTEM = new Set(['id', 'created_at', 'updated_at'])

  for (const [col, field] of Object.entries(desired.fields)) {
    if (SYSTEM.has(col)) continue
    if (!live.has(col)) {
      await db.addColumn(tableName, col, field)
    }
  }

  if (process.env.ONEBASE_ALLOW_DESTRUCTIVE === 'true') {
    for (const col of live.keys()) {
      if (!SYSTEM.has(col) && !desired.fields[col]) {
        await db.dropColumn(tableName, col)
      }
    }
  }
}

// ─── Field (de)serialization & validation ────────────────────────────────────
// Stored forms: `boolean` → 1/0 (every dialect uses an int-like column),
// `json` → JSON text, `relation` with `multiple: true` → JSON array of ids
// in one long-text column (same approach PocketBase uses, no join table).

// Registry entries only cover code-defined collections — admin-UI-created
// ones only ever exist in `_ob_collections`, so fall back to that stored
// schema to find a collection's field definitions either way. Returns null
// for a name that isn't a collection at all (e.g. a `_ob_*` system table).
async function findFields(name: string): Promise<Record<string, FieldDefinition> | null> {
  const def = registry.get(name)
  if (def) return def.fields
  // `schema` is a reserved word in MySQL 8 — always quote it.
  const row = await getDB().get<{ schema: string }>(`SELECT ${getDB().quoteIdent('schema')} FROM _ob_collections WHERE name = ?`, [name])
  return row ? (JSON.parse(row.schema) as CollectionSchemaJSON).fields : null
}

async function getFieldsForCollection(name: string) {
  return (await findFields(name)) ?? {}
}

function isMultiRelation(field: FieldDefinition | undefined): boolean {
  return !!field && field.type === 'relation' && !!field.multiple
}

function toBool(v: unknown): 0 | 1 | undefined {
  if (v === true  || v === 1 || v === 'true'  || v === '1') return 1
  if (v === false || v === 0 || v === 'false' || v === '0') return 0
}

// One value, already known to be non-empty → its DB form, or throws.
function checkValue(name: string, f: FieldDefinition, v: unknown): unknown {
  const fail = (msg: string) => new ApiError(`Field "${name}" ${msg}`)
  switch (f.type) {
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw fail('must be a number')
      if (f.min !== undefined && v < f.min) throw fail(`must be at least ${f.min}`)
      if (f.max !== undefined && v > f.max) throw fail(`must be at most ${f.max}`)
      return v
    case 'boolean': {
      const b = toBool(v)
      if (b === undefined) throw fail('must be a boolean')
      return b
    }
    case 'json':
      // A string is taken as already-encoded JSON (what the admin UI's textarea sends).
      if (typeof v !== 'string') return JSON.stringify(v)
      try { JSON.parse(v) } catch { throw fail('must be valid JSON') }
      return v
    case 'relation':
      if (f.multiple) {
        if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw fail('must be an array of ids')
        return JSON.stringify(v)
      }
      if (typeof v !== 'string') throw fail('must be an id')
      return v
    default:
      if (typeof v !== 'string') throw fail('must be a string')
      if (f.type === 'date' || f.type === 'datetime') {
        if (Number.isNaN(Date.parse(v))) throw fail('must be a valid date')
      } else if (f.type === 'string' || f.type === 'text') {
        if (f.min !== undefined && v.length < f.min) throw fail(`must be at least ${f.min} characters`)
        if (f.max !== undefined && v.length > f.max) throw fail(`must be at most ${f.max} characters`)
        if (f.pattern && !new RegExp(f.pattern).test(v)) throw fail('has an invalid format')
        if (f.enum && !f.enum.includes(v)) throw fail(`must be one of: ${f.enum.join(', ')}`)
      }
      return v
  }
}

/**
 * Validates a request body against the collection's fields and returns the
 * row to write. `partial` (updates) skips the required-field check for keys
 * that aren't in the body. id/created_at/updated_at are never client-settable.
 */
export function validateData(
  fields: Record<string, FieldDefinition>, data: Record<string, unknown>, partial: boolean,
): Record<string, unknown> {
  for (const k of Object.keys(data)) {
    if (!SYSTEM_COLS.includes(k) && !Object.hasOwn(fields, k)) throw new ApiError(`Unknown field "${k}"`)
  }
  const out: Record<string, unknown> = {}
  for (const [k, f] of Object.entries(fields)) {
    let v = data[k]
    if (v === undefined) {
      // On create a missing optional field is left to the column's DEFAULT.
      if (!partial && f.required && f.default === undefined) throw new ApiError(`Field "${k}" is required`)
      continue
    }
    // Forms send '' for "nothing" — only a string field can really hold ''.
    if (v === '' && f.type !== 'string' && f.type !== 'text') v = null
    if (v === null || v === '') {
      if (f.required) throw new ApiError(`Field "${k}" is required`)
      out[k] = v
    } else {
      out[k] = checkValue(k, f, v)
    }
  }
  return out
}

// DB row → API record: undoes the stored forms described above.
function deserializeRecord(fields: Record<string, FieldDefinition>, record: CollectionRecord): CollectionRecord {
  for (const [k, field] of Object.entries(fields)) {
    const v = record[k]
    if (v === null || v === undefined) continue
    if (field.type === 'boolean') record[k] = !!v
    else if ((field.type === 'json' || isMultiRelation(field)) && typeof v === 'string') {
      try { record[k] = JSON.parse(v) } catch { if (isMultiRelation(field)) record[k] = [] }
    }
  }
  return record
}

/** Drops `hidden` fields from records unless the caller is an admin. Returns copies. */
function stripHidden(fields: Record<string, FieldDefinition>, records: CollectionRecord[], user: AuthUser | null) {
  const hidden = Object.keys(fields).filter(k => fields[k]!.hidden)
  if (!hidden.length || user?.role === 'admin') return records
  return records.map(r => {
    const copy = { ...r }
    for (const k of hidden) delete copy[k]
    return copy
  })
}

/** What `user` may see of these records — use for anything leaving the server (REST, realtime). */
export async function publicRecords(collection: string, records: CollectionRecord[], user: AuthUser | null) {
  return stripHidden(await getFieldsForCollection(collection), records, user)
}

// ─── CRUD engine ─────────────────────────────────────────────────────────────

// `?price[gte]=10&status[in]=a,b&title[like]=Hello%` — a bare `?field=value` is `eq`.
const FILTER_OPS: Record<string, string> = {
  eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'LIKE', in: 'IN',
}

export class CollectionService {
  constructor(private name: string) {}
  private get db() { return getDB() }
  private q(ident: string) { return this.db.quoteIdent(ident) }

  // Registry entry is optional — on-the-fly collections (created via admin UI)
  // only exist in the DB, not in the in-memory registry. Hooks only run for
  // code-defined collections that have them.
  private get def(): CollectionDefinition | undefined {
    return registry.get(this.name)
  }

  // Only names registered as collections are reachable — a bare "does the
  // table exist" check would also expose `_ob_users`, `_ob_sessions`, etc.
  private async fields(): Promise<Record<string, FieldDefinition>> {
    const fields = await findFields(this.name)
    if (!fields) throw new ApiError(`Collection "${this.name}" not found`, 404)
    return fields
  }

  // Column names are interpolated into SQL, so every one that comes from a
  // request (filter keys, sort, upload field) must be a real field.
  // `publicOnly` additionally treats `hidden` fields as nonexistent, so a
  // non-admin can't probe their values through filters or sort order.
  private assertColumn(fields: Record<string, FieldDefinition>, col: string, allowSystem: boolean, publicOnly = false) {
    const ok = Object.hasOwn(fields, col) ? !(publicOnly && fields[col]!.hidden) : (allowSystem && SYSTEM_COLS.includes(col))
    if (!ok || !IDENT_RE.test(col)) throw new ApiError(`Unknown field "${col}"`)
  }

  async assertField(col: string) {
    this.assertColumn(await this.fields(), col, false)
  }

  private where(fields: Record<string, FieldDefinition>, opts: QueryOptions) {
    const conds: string[] = [], params: unknown[] = []
    // Query-string values are all strings — match them to the column's stored form.
    const coerce = (key: string, col: string, v: unknown) => {
      const type = fields[col]?.type
      const out  = type === 'number' ? Number(v) : type === 'boolean' ? toBool(v) : v
      if (out === undefined || Number.isNaN(out)) throw new ApiError(`Invalid value for filter "${key}"`)
      return out
    }
    for (const [key, raw] of Object.entries(opts.filter ?? {})) {
      const m  = /^(\w+)(?:\[(\w+)\])?$/.exec(key)
      const op = FILTER_OPS[m?.[2] ?? 'eq']
      if (!m || !op) throw new ApiError(`Invalid filter "${key}"`)
      const col = m[1]!
      this.assertColumn(fields, col, true, opts.publicOnly)
      if (op === 'IN') {
        const vals = String(raw).split(',')
        conds.push(`${this.q(col)} IN (${vals.map(() => '?').join(', ')})`)
        params.push(...vals.map(v => coerce(key, col, v)))
      } else {
        conds.push(`${this.q(col)} ${op} ?`)
        params.push(coerce(key, col, raw))
      }
    }
    // Server-imposed conditions (a `list` permission rule's filter) — never coerced or overridable.
    for (const [col, v] of Object.entries(opts.forced ?? {})) {
      this.assertColumn(fields, col, true)
      conds.push(`${this.q(col)} = ?`)
      params.push(v)
    }
    if (opts.search) {
      const cols = Object.keys(fields).filter(k => ['string', 'text'].includes(fields[k]!.type) && !fields[k]!.hidden)
      conds.push(cols.length ? `(${cols.map(c => `LOWER(${this.q(c)}) LIKE ?`).join(' OR ')})` : '1 = 0')
      params.push(...cols.map(() => `%${opts.search!.toLowerCase()}%`))
    }
    return { sql: conds.length ? ` WHERE ${conds.join(' AND ')}` : '', params }
  }

  async list(opts: QueryOptions = {}): Promise<CollectionRecord[]> {
    const fields = await this.fields()
    const { sort = 'created_at', order = 'desc', limit = 50, offset = 0 } = opts
    this.assertColumn(fields, sort, true, opts.publicOnly)
    const { sql, params } = this.where(fields, opts)
    const rows = await this.db.query<CollectionRecord>(
      `SELECT * FROM ${this.q(this.name)}${sql} ORDER BY ${this.q(sort)} ${order === 'asc' ? 'ASC' : 'DESC'} LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    )
    return rows.map(r => deserializeRecord(fields, r))
  }

  async count(opts: QueryOptions = {}): Promise<number> {
    const { sql, params } = this.where(await this.fields(), opts)
    const row = await this.db.get<{ c: number }>(`SELECT COUNT(*) as c FROM ${this.q(this.name)}${sql}`, params)
    return Number(row?.c ?? 0)
  }

  async getById(id: string): Promise<CollectionRecord | null> {
    const fields = await this.fields()
    const record = await this.db.get<CollectionRecord>(`SELECT * FROM ${this.q(this.name)} WHERE id = ?`, [id])
    return record ? deserializeRecord(fields, record) : null
  }

  async create(data: Record<string, unknown>, ctx: HookContext): Promise<CollectionRecord> {
    const fields  = await this.fields()
    const payload = this.def?.hooks?.beforeCreate ? await this.def.hooks.beforeCreate({ ...data }, ctx) : { ...data }
    await pluginRunner.runHook('beforeCreate', this.name, payload, ctx)
    const id   = crypto.randomUUID()
    const now  = new Date().toISOString()
    const row  = { ...validateData(fields, payload, false), id, created_at: now, updated_at: now }
    const cols = Object.keys(row)
    await this.db.run(
      `INSERT INTO ${this.q(this.name)} (${cols.map(c => this.q(c)).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      Object.values(row),
    )
    const record = (await this.getById(id))!
    if (this.def?.hooks?.afterCreate) await this.def.hooks.afterCreate(record, ctx)
    await pluginRunner.runHook('afterCreate', this.name, record, ctx)
    return record
  }

  async update(id: string, data: Record<string, unknown>, ctx: HookContext): Promise<CollectionRecord> {
    const fields  = await this.fields()
    const payload = this.def?.hooks?.beforeUpdate ? await this.def.hooks.beforeUpdate(id, { ...data }, ctx) : { ...data }
    await pluginRunner.runHook('beforeUpdate', this.name, payload, ctx)
    const row = { ...validateData(fields, payload, true), updated_at: new Date().toISOString() }
    const set = Object.keys(row).map(k => `${this.q(k)} = ?`).join(', ')
    await this.db.run(`UPDATE ${this.q(this.name)} SET ${set} WHERE id = ?`, [...Object.values(row), id])
    const record = (await this.getById(id))!
    if (this.def?.hooks?.afterUpdate) await this.def.hooks.afterUpdate(record, ctx)
    await pluginRunner.runHook('afterUpdate', this.name, record, ctx)
    return record
  }

  async delete(id: string, ctx: HookContext): Promise<void> {
    await this.fields()
    if (this.def?.hooks?.beforeDelete) await this.def.hooks.beforeDelete(id, ctx)
    await pluginRunner.runHook('beforeDelete', this.name, { id }, ctx)
    await this.db.run(`DELETE FROM ${this.q(this.name)} WHERE id = ?`, [id])
    if (this.def?.hooks?.afterDelete) await this.def.hooks.afterDelete(id, ctx)
    await pluginRunner.runHook('afterDelete', this.name, { id }, ctx)
  }
}

export function getCollection(name: string) { return new CollectionService(name) }

// ─── Relation expand ──────────────────────────────────────────────────────────

/**
 * PocketBase-style `expand` — resolves `relation` fields into their full
 * related records, attached under `record.expand[fieldName]`. `expandParam`
 * is a comma-separated list of field names; dot-notation expands further
 * levels on the related collection (`expand=author,comments.author`).
 *
 * Related records the caller isn't allowed to `read` are silently left
 * unexpanded rather than failing the whole request — expand should never
 * be a way to see data a direct fetch of that record would deny.
 */
export async function expandRecords(
  collection: string,
  records: CollectionRecord[],
  expandParam: string,
  user: AuthUser | null,
): Promise<CollectionRecord[]> {
  const paths = expandParam.split(',').map(p => p.trim()).filter(Boolean)
  if (!paths.length || !records.length) return records

  // Group by first path segment so "comments.author" and "comments.tags"
  // share a single fetch of `comments` instead of two.
  const byRoot = new Map<string, string[]>()
  for (const path of paths) {
    const [root, ...rest] = path.split('.')
    if (!root) continue
    const nested = byRoot.get(root) ?? []
    if (rest.length) nested.push(rest.join('.'))
    byRoot.set(root, nested)
  }

  const fields = await getFieldsForCollection(collection)
  const db     = getDB()

  for (const [fieldName, nestedPaths] of byRoot) {
    const field = fields[fieldName]
    if (!field || field.type !== 'relation' || !field.collection) continue
    // `users` is the `_ob_users` system table, not a real dynamic
    // collection — special-cased the same way the `/api/users` route is.
    const isUsers = field.collection === 'users'
    // A relation field can name a target collection that was renamed/
    // deleted since the field was defined — skip rather than 500 the
    // whole request over one stale reference.
    const relatedFields = isUsers ? {} : await findFields(field.collection)
    if (!relatedFields) continue

    // A `multiple: true` relation's value is an array of ids (already
    // decoded by CollectionService) rather than a single one.
    const ids = [...new Set(
      records.flatMap(r => {
        const v = r[fieldName]
        if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string' && x !== '')
        return typeof v === 'string' && v !== '' ? [v] : []
      }),
    )]
    if (!ids.length) continue

    const placeholders = ids.map(() => '?').join(', ')
    let related = await db.query<CollectionRecord>(
      isUsers
        ? `SELECT id, email, role, verified, created_at FROM _ob_users WHERE id IN (${placeholders})`
        : `SELECT * FROM ${db.quoteIdent(field.collection)} WHERE id IN (${placeholders})`,
      ids,
    )
    // This is a raw query, not a CollectionService read, so any of the
    // related collection's own `multiple: true` relations haven't been
    // decoded from their JSON-string column form yet — do that now so both
    // the attached `expand` payload and any nested expand below see arrays.
    related = related.map(r => deserializeRecord(relatedFields, r))

    const readable: CollectionRecord[] = []
    for (const rel of related) {
      try {
        await permissionEngine.assert(field.collection, 'read', user, rel, undefined, isUsers ? 'public' : 'auth')
        readable.push(rel)
      } catch { /* not readable — leave unexpanded */ }
    }
    related = readable

    if (nestedPaths.length) {
      related = await expandRecords(field.collection, related, nestedPaths.join(','), user)
    }

    // After the nested expand, which may itself need a hidden relation field.
    related = stripHidden(relatedFields, related, user)

    const byId = new Map(related.map(r => [r.id, r]))
    for (const record of records) {
      const relVal = record[fieldName]
      let expanded: CollectionRecord | CollectionRecord[] | undefined
      if (Array.isArray(relVal)) {
        const resolved = relVal
          .filter((x): x is string => typeof x === 'string')
          .map(relId => byId.get(relId))
          .filter((r): r is CollectionRecord => !!r)
        if (resolved.length) expanded = resolved
      } else if (typeof relVal === 'string') {
        expanded = byId.get(relVal)
      }
      if (!expanded) continue
      const expand = (record.expand as Record<string, unknown> | undefined) ?? {}
      expand[fieldName] = expanded
      record.expand = expand
    }
  }

  return records
}
