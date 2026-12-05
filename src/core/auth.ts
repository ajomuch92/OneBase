import { getDB } from './db.ts'
import { sign, verify } from 'jsonwebtoken'
import { hash, compare } from 'bcryptjs'
import { ApiError } from './errors.ts'

// No usable ONEBASE_JWT_SECRET (unset, or still the .env.example placeholder)
// → generate one once and keep it in the DB, so tokens are never signed with
// a publicly known value and still survive restarts.
let _secret: Promise<string> | null = null
function jwtSecret(): Promise<string> {
  return _secret ??= (async () => {
    const env = process.env.ONEBASE_JWT_SECRET
    if (env && env !== 'change-me-in-production') return env
    const db  = getDB()
    const key = 'system:jwt_secret'
    await db.insertIgnore('_ob_plugin_store', ['store_key', 'value'],
      [key, Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString('base64')])
    return (await db.get<{ value: string }>('SELECT value FROM _ob_plugin_store WHERE store_key = ?', [key]))!.value
  })()
}
const JWT_EXPIRES_IN = '7d'
const BCRYPT_ROUNDS  = 12

export interface AuthUser {
  id: string; email: string; role: string; verified: boolean
}

export interface AuthTokens {
  token: string; expiresAt: string; user: AuthUser
}

// ─── Outgoing auth emails ────────────────────────────────────────────────────

export interface AuthMail {
  /** `verify` → confirm the address; `reset` → set a new password. */
  type:  'verify' | 'reset'
  email: string
  /** Put this in the link you send; the user's client posts it back to /api/auth/verify or /api/auth/reset-password. */
  token: string
}

// OneBase ships no mail transport. Until the app registers one, the token is
// printed so the flow is usable in development.
let mailer: (mail: AuthMail) => Promise<void> | void = (mail) => {
  console.log(`[auth] No mailer configured (see defineAuthMailer) — ${mail.type} token for ${mail.email}:\n  ${mail.token}`)
}

/** Registers the function that delivers verification / password-reset emails. */
export function defineAuthMailer(fn: (mail: AuthMail) => Promise<void> | void) { mailer = fn }

function assertPassword(password: unknown): asserts password is string {
  if (typeof password !== 'string' || password.length < 8) throw new ApiError('Password must be at least 8 characters')
}

// JWT payloads are readable by whoever holds them, so never embed part of the hash itself.
const fingerprint = (passwordHash: string) => new Bun.CryptoHasher('sha256').update(passwordHash).digest('hex').slice(0, 16)
const toUser = (u: any): AuthUser => ({ id: u.id, email: u.email, role: u.role, verified: !!u.verified })

export const authService = {
  async register(email: string, password: string, role = 'user'): Promise<AuthUser> {
    const db = getDB()
    if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new ApiError('Invalid email')
    assertPassword(password)
    email = email.toLowerCase()
    if (await db.get('SELECT id FROM _ob_users WHERE email = ?', [email])) {
      throw new ApiError('Email already in use', 409)
    }
    const id = crypto.randomUUID()
    await db.run(
      'INSERT INTO _ob_users (id, email, password_hash, role) VALUES (?, ?, ?, ?)',
      [id, email, await hash(password, BCRYPT_ROUNDS), role]
    )
    return { id, email, role, verified: false }
  },

  async login(email: string, password: string): Promise<AuthTokens> {
    const user = await getDB().get<any>('SELECT * FROM _ob_users WHERE email = ?', [String(email).toLowerCase()])
    if (!user || !await compare(String(password), user.password_hash)) throw new ApiError('Invalid credentials', 401)
    return this.createTokens(user)
  },

  async createTokens(user: any): Promise<AuthTokens> {
    const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString()
    // `jti` keeps two tokens issued to the same user within one second from
    // being byte-identical (which would violate _ob_sessions.token's UNIQUE).
    const token = sign({ sub: user.id, email: user.email, role: user.role, jti: crypto.randomUUID() },
      await jwtSecret(), { expiresIn: JWT_EXPIRES_IN })
    await getDB().run('INSERT INTO _ob_sessions (id, user_id, token, expires_at) VALUES (?, ?, ?, ?)',
      [crypto.randomUUID(), user.id, token, expiresAt])
    return { token, expiresAt, user: toUser(user) }
  },

  async verifyToken(token: string): Promise<AuthUser> {
    const secret = await jwtSecret()
    try { verify(token, secret) } catch { throw new ApiError('Invalid or expired token', 401) }
    // One round trip: the session must exist, be unexpired, and its user must still exist.
    const user = await getDB().get<any>(
      `SELECT u.id, u.email, u.role, u.verified FROM _ob_sessions s
       JOIN _ob_users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ?`,
      [token, new Date().toISOString()])
    if (!user) throw new ApiError('Session expired or revoked', 401)
    return toUser(user)
  },

  async logout(token: string) {
    await getDB().run('DELETE FROM _ob_sessions WHERE token = ?', [token])
  },

  /** Swaps a still-valid session token for a fresh one; the old one stops working. */
  async refresh(auth: AuthContext): Promise<AuthTokens> {
    const tokens = await this.createTokens(auth.user)
    await this.logout(auth.token)
    return tokens
  },

  /** Sets a new password and signs the user out everywhere. */
  async setPassword(userId: string, password: unknown) {
    assertPassword(password)
    const db = getDB()
    await db.run(`UPDATE _ob_users SET password_hash = ?, updated_at = ${db.nowSQL()} WHERE id = ?`,
      [await hash(password, BCRYPT_ROUNDS), userId])
    await db.run('DELETE FROM _ob_sessions WHERE user_id = ?', [userId])
  },

  async changePassword(auth: AuthContext, currentPassword: unknown, newPassword: unknown): Promise<AuthTokens> {
    const row = await getDB().get<any>('SELECT password_hash FROM _ob_users WHERE id = ?', [auth.user.id])
    if (!row || !await compare(String(currentPassword ?? ''), row.password_hash)) throw new ApiError('Current password is incorrect', 401)
    await this.setPassword(auth.user.id, newPassword)
    return this.createTokens(auth.user)
  },

  // Verification/reset tokens are short-lived signed JWTs rather than DB
  // rows. `v` ties one to the password hash it was issued under, so a reset
  // token dies the moment the password changes (i.e. it is single-use).
  // They can't pass as session tokens: those must also exist in _ob_sessions.
  async sendMail(type: AuthMail['type'], email: string) {
    const user = await getDB().get<any>('SELECT * FROM _ob_users WHERE email = ?', [String(email).toLowerCase()])
    if (!user) return
    const token = sign({ sub: user.id, purpose: type, v: fingerprint(user.password_hash) },
      await jwtSecret(), { expiresIn: type === 'reset' ? '1h' : '3d' })
    try { await mailer({ type, email: user.email, token }) }
    catch (err) { console.error(`[auth] Sending the ${type} email failed:`, err) }
  },

  async consumeMailToken(type: AuthMail['type'], token: unknown): Promise<any> {
    const invalid = new ApiError('Invalid or expired token')
    let payload: any
    try { payload = verify(String(token), await jwtSecret()) } catch { throw invalid }
    if (payload.purpose !== type) throw invalid
    const user = await getDB().get<any>('SELECT * FROM _ob_users WHERE id = ?', [payload.sub])
    if (!user || fingerprint(user.password_hash) !== payload.v) throw invalid
    return user
  },

  async verifyEmail(token: unknown): Promise<AuthUser> {
    const user = await this.consumeMailToken('verify', token)
    const db   = getDB()
    await db.run(`UPDATE _ob_users SET verified = 1, updated_at = ${db.nowSQL()} WHERE id = ?`, [user.id])
    return toUser({ ...user, verified: 1 })
  },

  async resetPassword(token: unknown, password: unknown) {
    const user = await this.consumeMailToken('reset', token)
    await this.setPassword(user.id, password)
  },

  async userCount(): Promise<number> {
    const row = await getDB().get<{ c: number }>('SELECT COUNT(*) as c FROM _ob_users')
    return Number(row?.c ?? 0)
  },
}

export type AuthContext = { user: AuthUser; token: string }

export async function extractAuth(req: Request): Promise<AuthContext | null> {
  const h = req.headers.get('Authorization')
  if (!h?.startsWith('Bearer ')) return null
  try { return { user: await authService.verifyToken(h.slice(7)), token: h.slice(7) } }
  catch { return null }
}

export function requireAuth(auth: AuthContext | null): asserts auth is AuthContext {
  if (!auth) throw new ApiError('Unauthorized', 401)
}

export function requireAdmin(auth: AuthContext | null): asserts auth is AuthContext {
  requireAuth(auth)
  if (auth.user.role !== 'admin') throw new ApiError('Forbidden', 403)
}
