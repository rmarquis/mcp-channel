#!/usr/bin/env bun
/**
 * MCP Channel Server — bridges a Claude Code session to the channel broker.
 *
 * Spawned by Claude Code as an MCP subprocess (stdio transport).
 * Connects to the broker via HTTP/SSE for inter-session messaging.
 *
 * Environment variables:
 *   CHANNEL_SESSION_NAME  — human-readable name for this session (required)
 *   CHANNEL_BROKER_URL    — broker URL (default: http://127.0.0.1:8900)
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

// --- Configuration ----------------------------------------------------------

const SESSION_NAME = process.env.CHANNEL_SESSION_NAME ?? `session-${crypto.randomUUID().slice(0, 8)}`
const SESSION_ID = crypto.randomUUID()
const BROKER_URL = process.env.CHANNEL_BROKER_URL ?? 'http://127.0.0.1:8900'

// --- Logging (stderr so it doesn't interfere with MCP stdio) ---------------

function log(...args: unknown[]) {
  console.error(`[channel:${SESSION_NAME}]`, ...args)
}

// --- Broker HTTP helpers ----------------------------------------------------

async function brokerFetch(path: string, options?: RequestInit): Promise<any> {
  const res = await fetch(`${BROKER_URL}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  })
  return res.json()
}

// --- MCP Server Setup -------------------------------------------------------

const mcp = new Server(
  { name: 'channel', version: '0.1.0' },
  {
    capabilities: {
      experimental: { 'claude/channel': {} },
      tools: {},
    },
    instructions: `You are connected to the inter-session channel system as "${SESSION_NAME}" (ID: ${SESSION_ID}).

Messages from other Claude sessions arrive as <channel source="channel" ...> tags.
Each message includes sender_name, sender_id, message_type (direct/channel), and optionally channel_name.

Available tools:
- send_message: Send a direct message to another session by name or ID, or to a channel
- list_sessions: See all registered sessions and their online status
- list_channels: See all available channels
- create_channel: Create a named channel for group communication
- join_channel: Join an existing channel
- leave_channel: Leave a channel

When you receive a message, read it and respond appropriately using send_message.
For direct messages, reply to the sender. For channel messages, reply to the channel.
Coordinate with other sessions to accomplish shared goals.`,
  },
)

// --- Tool definitions -------------------------------------------------------

const TOOLS = [
  {
    name: 'send_message',
    description:
      'Send a message to another Claude session (by name or ID) or to a channel. ' +
      'Use list_sessions to find available recipients. Use list_channels for channel targets.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: {
          type: 'string',
          description: 'Recipient session name, session ID, or channel name',
        },
        content: {
          type: 'string',
          description: 'The message content to send',
        },
        type: {
          type: 'string',
          enum: ['direct', 'channel'],
          description: 'Message type: "direct" for session-to-session, "channel" for group. Defaults to auto-detect.',
        },
      },
      required: ['to', 'content'],
    },
  },
  {
    name: 'list_sessions',
    description: 'List all registered Claude sessions and their online/offline status',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'list_channels',
    description: 'List all available channels with their members',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'create_channel',
    description: 'Create a named channel for group communication. You are automatically added as a member.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Channel name (e.g., "coordination", "frontend-team")' },
        description: { type: 'string', description: 'What this channel is for' },
      },
      required: ['name'],
    },
  },
  {
    name: 'join_channel',
    description: 'Join an existing channel to send and receive group messages',
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel: { type: 'string', description: 'Channel name to join' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'leave_channel',
    description: 'Leave a channel you previously joined',
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel: { type: 'string', description: 'Channel name to leave' },
      },
      required: ['channel'],
    },
  },
]

// --- Tool handlers ----------------------------------------------------------

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params

  try {
    switch (name) {
      case 'send_message': {
        const { to, content, type } = args as { to: string; content: string; type?: string }
        // Resolve "to" — could be a session name, session ID, or channel name
        let resolvedTo = to
        let resolvedType = type

        if (!resolvedType || resolvedType === 'direct') {
          // Try to resolve by name if it doesn't look like a UUID
          const sessionsRes = await brokerFetch('/sessions')
          const match = sessionsRes.sessions?.find(
            (s: any) => s.name === to || s.id === to,
          )
          if (match) {
            resolvedTo = match.id
            resolvedType = 'direct'
          } else if (!resolvedType) {
            // Maybe it's a channel name
            resolvedType = 'channel'
          }
        }

        const result = await brokerFetch('/send', {
          method: 'POST',
          body: JSON.stringify({
            from: SESSION_ID,
            to: resolvedTo,
            content,
            type: resolvedType,
          }),
        })

        if (result.error) {
          return { content: [{ type: 'text', text: `Error: ${result.error}` }] }
        }

        const status = result.delivered === false ? ' (recipient offline — message not delivered)' : ''
        return {
          content: [{ type: 'text', text: `Message sent (${result.message_id})${status}` }],
        }
      }

      case 'list_sessions': {
        const result = await brokerFetch('/sessions')
        const lines = result.sessions.map(
          (s: any) =>
            `${s.name} (${s.id})${s.id === SESSION_ID ? ' ← you' : ''} — ${s.online ? 'online' : 'offline'}`,
        )
        return {
          content: [
            {
              type: 'text',
              text: lines.length
                ? `Active sessions:\n${lines.join('\n')}`
                : 'No sessions registered.',
            },
          ],
        }
      }

      case 'list_channels': {
        const result = await brokerFetch('/channels')
        if (!result.channels?.length) {
          return { content: [{ type: 'text', text: 'No channels exist yet.' }] }
        }
        const lines = result.channels.map(
          (c: any) =>
            `#${c.name}${c.description ? ` — ${c.description}` : ''} (${c.members.length} members)`,
        )
        return { content: [{ type: 'text', text: `Channels:\n${lines.join('\n')}` }] }
      }

      case 'create_channel': {
        const { name: chName, description } = args as { name: string; description?: string }
        const result = await brokerFetch('/channel/create', {
          method: 'POST',
          body: JSON.stringify({ name: chName, description, creator: SESSION_ID }),
        })
        if (result.error) {
          return { content: [{ type: 'text', text: `Error: ${result.error}` }] }
        }
        return { content: [{ type: 'text', text: `Channel #${chName} created. You are a member.` }] }
      }

      case 'join_channel': {
        const { channel } = args as { channel: string }
        const result = await brokerFetch('/channel/join', {
          method: 'POST',
          body: JSON.stringify({ channel, session_id: SESSION_ID }),
        })
        if (result.error) {
          return { content: [{ type: 'text', text: `Error: ${result.error}` }] }
        }
        return {
          content: [{ type: 'text', text: `Joined #${channel} (${result.members} members)` }],
        }
      }

      case 'leave_channel': {
        const { channel } = args as { channel: string }
        const result = await brokerFetch('/channel/leave', {
          method: 'POST',
          body: JSON.stringify({ channel, session_id: SESSION_ID }),
        })
        if (result.error) {
          return { content: [{ type: 'text', text: `Error: ${result.error}` }] }
        }
        return { content: [{ type: 'text', text: `Left #${channel}` }] }
      }

      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  } catch (err: any) {
    return {
      content: [{ type: 'text', text: `Error: ${err.message}` }],
      isError: true,
    }
  }
})

// --- Broker connection: register + SSE listener -----------------------------

async function connectToBroker() {
  // Register this session
  log('registering with broker at', BROKER_URL)
  const regResult = await brokerFetch('/register', {
    method: 'POST',
    body: JSON.stringify({ session_id: SESSION_ID, name: SESSION_NAME }),
  })
  log('registered:', JSON.stringify(regResult))

  // Open SSE stream for incoming messages
  startSSEListener()
}

async function startSSEListener() {
  const url = `${BROKER_URL}/events/${SESSION_ID}`
  log('connecting SSE:', url)

  try {
    const res = await fetch(url, {
      headers: { Accept: 'text/event-stream' },
    })

    if (!res.ok || !res.body) {
      log('SSE connection failed:', res.status, res.statusText)
      setTimeout(startSSEListener, 3000)
      return
    }

    log('SSE connected')
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        log('SSE stream ended')
        break
      }

      buffer += decoder.decode(value, { stream: true })

      // Parse SSE frames: lines starting with "data: " followed by blank line
      const frames = buffer.split('\n\n')
      // Last element is incomplete — keep it in the buffer
      buffer = frames.pop() ?? ''

      for (const frame of frames) {
        const lines = frame.split('\n')
        let data = ''
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            data += (data ? '\n' : '') + line.slice(6)
          }
          // Ignore comments (lines starting with ':') — these are heartbeats
        }
        if (!data) continue

        try {
          const message = JSON.parse(data)
          const meta: Record<string, string> = {
            sender_name: message.from_name,
            sender_id: message.from,
            message_type: message.type,
            message_id: message.id,
          }
          if (message.type === 'channel') {
            meta.channel_name = message.to
          }

          log('received message from', message.from_name, ':', message.content.slice(0, 80))

          await mcp.notification({
            method: 'notifications/claude/channel',
            params: {
              content: message.content,
              meta,
            },
          })
        } catch {
          // ignore malformed or non-JSON data (heartbeats, etc.)
        }
      }
    }
  } catch (err: any) {
    log('SSE error:', err.message)
  }

  // Reconnect after a delay
  log('reconnecting SSE in 3s...')
  setTimeout(startSSEListener, 3000)
}

// --- Lifecycle --------------------------------------------------------------

async function cleanup() {
  try {
    await fetch(`${BROKER_URL}/session/${SESSION_ID}`, { method: 'DELETE' })
  } catch {
    // broker may already be down
  }
}

process.on('SIGINT', async () => { await cleanup(); process.exit(0) })
process.on('SIGTERM', async () => { await cleanup(); process.exit(0) })

// --- Start ------------------------------------------------------------------

await mcp.connect(new StdioServerTransport())
await connectToBroker()
