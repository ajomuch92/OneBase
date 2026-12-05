import { Hono } from 'hono'
import { authService, extractAuth, requireAuth } from '../core/auth.ts'
import { rateLimiter } from '../core/rateLimit.ts'

export const authRouter = new Hono()

// Credential-guessing and email-triggering endpoints get a much tighter
// budget than the rest of the API — this is what actually stops brute-force
// login/signup attempts and reset-email flooding.
const authLimiter = rateLimiter({
  windowMs: Number(process.env.ONEBASE_AUTH_RATE_LIMIT_WINDOW_MS ?? 60_000),
  max:      Number(process.env.ONEBASE_AUTH_RATE_LIMIT_MAX ?? 10),
})

authRouter.post('/register', authLimiter, async (c) => {
  // Never take `role` from this public endpoint — admins assign roles via /admin/api/users.
  const { email, password } = await c.req.json<any>()
  if (!email || !password) return c.json({ error: 'email and password required' }, 400)
  const user = await authService.register(email, password)
  await authService.sendMail('verify', user.email)
  return c.json({ user }, 201)
})

authRouter.post('/login', authLimiter, async (c) => {
  const { email, password } = await c.req.json<any>()
  if (!email || !password) return c.json({ error: 'email and password required' }, 400)
  const tokens = await authService.login(email, password)
  return c.json(tokens)
})

authRouter.post('/logout', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAuth(auth)
  await authService.logout(auth.token)
  return c.json({ ok: true })
})

authRouter.get('/me', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAuth(auth)
  return c.json({ user: auth.user })
})

// Trades the current (still valid) token for a fresh 7-day one.
authRouter.post('/refresh', async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAuth(auth)
  return c.json(await authService.refresh(auth))
})

// Signs the user out everywhere, then returns a new token for this client.
authRouter.post('/change-password', authLimiter, async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAuth(auth)
  const { currentPassword, newPassword } = await c.req.json<any>()
  return c.json(await authService.changePassword(auth, currentPassword, newPassword))
})

authRouter.post('/request-verification', authLimiter, async (c) => {
  const auth = await extractAuth(c.req.raw)
  requireAuth(auth)
  if (!auth.user.verified) await authService.sendMail('verify', auth.user.email)
  return c.json({ ok: true })
})

authRouter.post('/verify', authLimiter, async (c) => {
  const { token } = await c.req.json<any>()
  return c.json({ user: await authService.verifyEmail(token) })
})

// Always answers ok — the response must not reveal whether the email exists.
authRouter.post('/request-password-reset', authLimiter, async (c) => {
  const { email } = await c.req.json<any>()
  if (email) await authService.sendMail('reset', email)
  return c.json({ ok: true })
})

authRouter.post('/reset-password', authLimiter, async (c) => {
  const { token, password } = await c.req.json<any>()
  await authService.resetPassword(token, password)
  return c.json({ ok: true })
})
