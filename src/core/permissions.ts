import type { AuthUser } from './auth.ts'
import type { CollectionRecord } from './collections.ts'
import { ApiError } from './errors.ts'

export type Action = 'list' | 'read' | 'create' | 'update' | 'delete' | 'upload'
export type PermissionRule = 'public' | 'auth' | 'admin' | string[] | RuleFn
/**
 * Returns whether the action is allowed. A `list` rule may instead return a
 * filter object (e.g. `{ authorId: user.id }`) — it's ANDed into the query,
 * so each caller only ever lists the rows that match.
 */
export type RuleResult = boolean | Record<string, unknown>
export type RuleFn = (ctx: RuleContext) => RuleResult | Promise<RuleResult>

export interface RuleContext {
  user: AuthUser | null; record?: CollectionRecord
  data?: Record<string, unknown>; action: Action
}

export type CollectionPermissions = Partial<Record<Action, PermissionRule>>

class PermissionEngine {
  private rules = new Map<string, CollectionPermissions>()

  register(collection: string, perms: CollectionPermissions) {
    this.rules.set(collection, perms)
  }

  hasRule(collection: string): boolean {
    return this.rules.has(collection)
  }

  // `fallback` lets a caller pick a different implicit default than 'auth'
  // for collections nobody has registered rules for — used for the built-in
  // `users` collection, whose `read` action defaults to 'public' (it's
  // already restricted to a handful of non-sensitive columns) so relation
  // `expand` and lookups work out of the box for anonymous requests too,
  // while remaining fully overridable via `definePermissions('users', ...)`.
  async assert(collection: string, action: Action, user: AuthUser | null,
    record?: CollectionRecord, data?: Record<string, unknown>, fallback: PermissionRule = 'auth',
  ): Promise<Record<string, unknown> | undefined> {
    const rule = this.rules.get(collection)?.[action] ?? fallback
    const res  = await this.evaluate(rule, { user, record, data, action })
    if (res === true) return undefined
    // A filter object only means something for `list`; anywhere else it's a deny.
    if (res && typeof res === 'object' && action === 'list') return res
    throw user ? new ApiError('Forbidden', 403) : new ApiError('Unauthorized', 401)
  }

  private async evaluate(rule: PermissionRule, ctx: RuleContext): Promise<RuleResult> {
    if (!ctx.user) return rule === 'public'
    if (rule === 'public' || rule === 'auth') return true
    if (rule === 'admin') return ctx.user.role === 'admin'
    if (Array.isArray(rule)) return rule.includes(ctx.user.role)
    if (typeof rule === 'function') return rule(ctx)
    return false
  }
}

export const permissionEngine = new PermissionEngine()

export function definePermissions(collection: string, perms: CollectionPermissions) {
  permissionEngine.register(collection, perms)
}

export const PRESETS = {
  PUBLIC:      { list: 'public', read: 'public', create: 'public', update: 'public', delete: 'public' } as CollectionPermissions,
  PUBLIC_READ: { list: 'public', read: 'public', create: 'auth',   update: 'auth',   delete: 'auth'   } as CollectionPermissions,
  ADMIN_ONLY:  { list: 'admin',  read: 'admin',  create: 'admin',  update: 'admin',  delete: 'admin'  } as CollectionPermissions,
  PRIVATE:     { list: 'auth',   read: 'auth',   create: 'auth',   update: 'auth',   delete: 'auth'   } as CollectionPermissions,
  /** Everyone signed in can read; only the owner (or an admin) can change or delete. */
  OWNER(ownerField = 'authorId'): CollectionPermissions {
    const mine = ownerOrAdmin(ownerField)
    return { list: 'auth', read: 'auth', create: 'auth', update: mine, delete: mine }
  },
  /** Fully private rows: each user only lists, reads, changes and deletes their own (admins see all). */
  OWNER_ONLY(ownerField = 'authorId'): CollectionPermissions {
    const mine = ownerOrAdmin(ownerField)
    return {
      list:   ({ user }) => user!.role === 'admin' || { [ownerField]: user!.id },
      // Stamps the caller as owner when the body doesn't say (`data` is the
      // request body the router goes on to insert), and stops a non-admin
      // from creating a row owned by someone else.
      create: ({ user, data }) => {
        if (data && data[ownerField] == null) data[ownerField] = user!.id
        return user!.role === 'admin' || data?.[ownerField] === user!.id
      },
      read: mine, update: mine, delete: mine,
    }
  },
}

function ownerOrAdmin(ownerField: string): RuleFn {
  return ({ user, record, data }) =>
    !!user && (user.role === 'admin' ||
      (record?.[ownerField] === user.id && (data?.[ownerField] === undefined || data[ownerField] === user.id)))
}
