#!/usr/bin/env bun
/**
 * Channel Broker — central message hub for inter-session communication.
 *
 * Sessions connect via:
 *   POST /register       — register a session (body: { session_id, name })
 *   GET  /events/:id     — SSE stream for receiving messages
 *   POST /send           — send a message to a session or channel
 *   POST /channel/create — create a named channel
 *   POST /channel/join   — join a named channel
 *   POST /channel/leave  — leave a named channel
 *   GET  /sessions       — list active sessions
 *   GET  /channels       — list available channels
 *   DELETE /session/:id  — unregister a session
 */

const PORT = Number(process.env.CHANNEL_BROKER_PORT ?? 8900)

// --- Types ------------------------------------------------------------------

interface Session {
  id: string
  name: string
  registeredAt: string
  emit: ((data: string) => void) | null
}

interface Channel {
  name: string
  description: string
  members: Set<string> // session IDs
  createdAt: string
}

interface Message {
  from: string       // session ID of sender
  from_name: string  // human-readable name
  to: string         // session ID or channel name
  type: 'direct' | 'channel'
  content: string
  timestamp: string
  id: string
}

// --- State ------------------------------------------------------------------

const sessions = new Map<string, Session>()
const channels = new Map<string, Channel>()
let messageCounter = 0

function nextMessageId(): string {
  return `msg_${++messageCounter}_${Date.now()}`
}

// --- Helpers ----------------------------------------------------------------

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function sendToSession(sessionId: string, message: Message): boolean {
  const session = sessions.get(sessionId)
  if (!session?.emit) return false
  session.emit(JSON.stringify(message))
  return true
}

// --- HTTP Server ------------------------------------------------------------

Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',
  idleTimeout: 0, // keep SSE connections alive

  async fetch(req) {
    const url = new URL(req.url)
    const path = url.pathname

    // --- POST /register ---------------------------------------------------
    if (req.method === 'POST' && path === '/register') {
      const body = await req.json() as { session_id: string; name: string }
      if (!body.session_id || !body.name) {
        return json({ error: 'session_id and name required' }, 400)
      }
      sessions.set(body.session_id, {
        id: body.session_id,
        name: body.name,
        registeredAt: new Date().toISOString(),
        emit: null,
      })
      return json({ ok: true, session_id: body.session_id })
    }

    // --- GET /events/:id --------------------------------------------------
    if (req.method === 'GET' && path.startsWith('/events/')) {
      const sessionId = path.slice('/events/'.length)
      const session = sessions.get(sessionId)
      if (!session) return json({ error: 'session not found' }, 404)

      const stream = new ReadableStream({
        start(ctrl) {
          const encoder = new TextEncoder()
          const emit = (data: string) => {
            try {
              ctrl.enqueue(encoder.encode(`data: ${data}\n\n`))
            } catch {
              // stream closed
              clearInterval(heartbeat)
            }
          }
          // Send an initial ping so the client knows it's connected
          ctrl.enqueue(encoder.encode(`: connected\n\n`))
          session.emit = emit
          // Periodic heartbeat to keep the connection alive
          const heartbeat = setInterval(() => {
            try {
              ctrl.enqueue(encoder.encode(`: heartbeat\n\n`))
            } catch {
              clearInterval(heartbeat)
            }
          }, 15_000)
          req.signal.addEventListener('abort', () => {
            session.emit = null
            clearInterval(heartbeat)
          })
        },
      })

      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        },
      })
    }

    // --- POST /send -------------------------------------------------------
    if (req.method === 'POST' && path === '/send') {
      const body = await req.json() as {
        from: string
        to: string
        content: string
        type?: 'direct' | 'channel'
      }

      const sender = sessions.get(body.from)
      if (!sender) return json({ error: 'sender session not found' }, 404)

      const msgType = body.type ?? (channels.has(body.to) ? 'channel' : 'direct')
      const message: Message = {
        from: body.from,
        from_name: sender.name,
        to: body.to,
        type: msgType,
        content: body.content,
        timestamp: new Date().toISOString(),
        id: nextMessageId(),
      }

      if (msgType === 'channel') {
        const channel = channels.get(body.to)
        if (!channel) return json({ error: 'channel not found' }, 404)
        if (!channel.members.has(body.from)) {
          return json({ error: 'not a member of this channel' }, 403)
        }
        // Broadcast to all channel members except sender
        let delivered = 0
        for (const memberId of channel.members) {
          if (memberId !== body.from) {
            if (sendToSession(memberId, message)) delivered++
          }
        }
        return json({ ok: true, message_id: message.id, delivered })
      } else {
        // Direct message
        const delivered = sendToSession(body.to, message)
        if (!delivered) {
          // Check if session exists but isn't connected
          if (sessions.has(body.to)) {
            return json({ ok: true, message_id: message.id, delivered: false, reason: 'session offline' })
          }
          return json({ error: 'recipient session not found' }, 404)
        }
        return json({ ok: true, message_id: message.id, delivered: true })
      }
    }

    // --- POST /channel/create ---------------------------------------------
    if (req.method === 'POST' && path === '/channel/create') {
      const body = await req.json() as { name: string; description?: string; creator: string }
      if (!body.name) return json({ error: 'name required' }, 400)
      if (channels.has(body.name)) return json({ error: 'channel already exists' }, 409)
      channels.set(body.name, {
        name: body.name,
        description: body.description ?? '',
        members: new Set(body.creator ? [body.creator] : []),
        createdAt: new Date().toISOString(),
      })
      return json({ ok: true, channel: body.name })
    }

    // --- POST /channel/join -----------------------------------------------
    if (req.method === 'POST' && path === '/channel/join') {
      const body = await req.json() as { channel: string; session_id: string }
      const channel = channels.get(body.channel)
      if (!channel) return json({ error: 'channel not found' }, 404)
      if (!sessions.has(body.session_id)) return json({ error: 'session not found' }, 404)
      channel.members.add(body.session_id)
      return json({ ok: true, channel: body.channel, members: channel.members.size })
    }

    // --- POST /channel/leave ----------------------------------------------
    if (req.method === 'POST' && path === '/channel/leave') {
      const body = await req.json() as { channel: string; session_id: string }
      const channel = channels.get(body.channel)
      if (!channel) return json({ error: 'channel not found' }, 404)
      channel.members.delete(body.session_id)
      return json({ ok: true })
    }

    // --- GET /sessions ----------------------------------------------------
    if (req.method === 'GET' && path === '/sessions') {
      const list = [...sessions.values()].map(s => ({
        id: s.id,
        name: s.name,
        online: s.emit !== null,
        registeredAt: s.registeredAt,
      }))
      return json({ sessions: list })
    }

    // --- GET /channels ----------------------------------------------------
    if (req.method === 'GET' && path === '/channels') {
      const list = [...channels.values()].map(c => ({
        name: c.name,
        description: c.description,
        members: [...c.members],
        createdAt: c.createdAt,
      }))
      return json({ channels: list })
    }

    // --- DELETE /session/:id ----------------------------------------------
    if (req.method === 'DELETE' && path.startsWith('/session/')) {
      const sessionId = path.slice('/session/'.length)
      // Remove from all channels
      for (const channel of channels.values()) {
        channel.members.delete(sessionId)
      }
      sessions.delete(sessionId)
      return json({ ok: true })
    }

    return json({ error: 'not found' }, 404)
  },
})

console.error(`[channel-broker] listening on http://127.0.0.1:${PORT}`)
