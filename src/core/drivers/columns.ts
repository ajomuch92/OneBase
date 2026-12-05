import type { FieldDefinition } from './types.ts'

function sqlLiteral(v: unknown): string {
  if (typeof v === 'boolean') return v ? '1' : '0'   // every dialect stores booleans as an int-like column
  if (typeof v === 'number')  return String(v)
  return `'${(typeof v === 'string' ? v : JSON.stringify(v)).replace(/'/g, "''")}'`
}

/** Column definition shared by every adapter — `col` arrives already quoted if the dialect needs it. */
export function columnDefSQL(col: string, type: string, field: FieldDefinition, adding = false): string {
  const dflt = field.default !== undefined ? ` DEFAULT ${sqlLiteral(field.default)}` : ''
  // A NOT NULL column without a default can't be added to a table that
  // already has rows. `required` is enforced by API validation either way.
  const notNull = field.required && (!adding || dflt) ? ' NOT NULL' : ''
  return `${col} ${type}${notNull}${field.unique ? ' UNIQUE' : ''}${dflt}`
}
