import type { AuthContext, AuthUser } from './auth.ts'
import { permissionEngine } from './permissions.ts'
import { publicRecords } from './collections.ts'

type EventType = 'create' | 'update' | 'delete'

interface Subscriber {
  socket:      any
  user:        AuthUser | null
  collections: Set<string>
}

class RealtimeService {
  private subs = new Map<string, Subscriber>()

  // Called from Bun.serve websocket.open handler
  onOpen(ws: any) {
    const { id, user, collections } = ws.data as {
      id: string; user: AuthUser | null; collections: string[]
    }
    this.subs.set(id, { socket: ws, user, collections: new Set(collections) })
    ws.send(JSON.stringify({ type: 'connected', id }))
  }

  // Called from Bun.serve websocket.message handler
  onMessage(ws: any, message: string) {
    const { id } = ws.data as { id: string }
    try {
      const msg = JSON.parse(message)
      const sub = this.subs.get(id)
      if (!sub) return
      if (msg.type === 'subscribe'   && Array.isArray(msg.collections))
        msg.collections.forEach((c: string) => sub.collections.add(c))
      if (msg.type === 'unsubscribe' && Array.isArray(msg.collections))
        msg.collections.forEach((c: string) => sub.collections.delete(c))
    } catch {}
  }

  // Called from Bun.serve websocket.close handler
  onClose(ws: any) {
    const { id } = ws.data as { id: string }
    this.subs.delete(id)
  }

  // Called from the fetch handler — delegates upgrade to Bun's server instance
  // server is passed in from the router so we can call server.upgrade()
  upgrade(req: Request, server: any, auth: AuthContext | null): boolean {
    const url         = new URL(req.url)
    const collections = url.searchParams.get('collections')?.split(',').filter(Boolean) ?? []
    const id          = crypto.randomUUID()

    return server.upgrade(req, {
      data: { id, user: auth?.user ?? null, collections },
    })
  }

  // Each subscriber only receives records it could `read` over REST.
  // `checkRecord` is the full record for permission rules when the payload
  // itself is trimmed (delete events only send `{ id }`).
  async broadcast(collection: string, event: EventType, record: unknown, checkRecord: unknown = record) {
    for (const sub of this.subs.values()) {
      if (sub.collections.size === 0 || sub.collections.has(collection)) {
        try {
          await permissionEngine.assert(collection, 'read', sub.user, checkRecord as any)
          const [visible] = await publicRecords(collection, [record as any], sub.user)  // minus `hidden` fields
          sub.socket.send(JSON.stringify({ collection, event, record: visible }))
        } catch {}
      }
    }
  }

  get connectionCount() { return this.subs.size }
}

export const realtimeService = new RealtimeService()
