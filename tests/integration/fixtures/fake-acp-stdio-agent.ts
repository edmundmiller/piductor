#!/usr/bin/env bun
/**
 * Fake ACP stdio agent for integration testing.
 *
 * Speaks the ACP stdio protocol (JSON-RPC 2.0 over stdin/stdout).
 * Supports: initialize, session/new, session/prompt, session/cancel.
 *
 * Usage: bun tests/integration/fixtures/fake-acp-stdio-agent.ts
 *
 * Behavior is controlled by the prompt text:
 *   - "echo <text>" → responds with <text>
 *   - "think <text>" → emits a thought chunk then responds with <text>
 *   - "tool <name> <output>" → emits tool_call + tool_call_update then responds
 *   - "error" → returns a JSON-RPC error for the prompt
 *   - "permission" → sends a session/request_permission request to the client
 *   - "slow" → responds after 2 seconds (for cancel testing)
 *   - anything else → echoes the prompt text back
 */

import { createInterface } from "node:readline"

const rl = createInterface({ input: process.stdin })
let sessionCounter = 0
let cancelled = false

function send(msg: any) {
  process.stdout.write(JSON.stringify(msg) + "\n")
}

function sendNotification(method: string, params: any) {
  send({ jsonrpc: "2.0", method, params })
}

function sendResponse(id: number | string, result: any) {
  send({ jsonrpc: "2.0", id, result })
}

function sendError(id: number | string, code: number, message: string) {
  send({ jsonrpc: "2.0", id, error: { code, message } })
}

function sendUpdate(sessionId: string, update: any) {
  sendNotification("session/update", { sessionId, update })
}

async function handlePrompt(id: number | string, sessionId: string, promptText: string) {
  cancelled = false

  if (promptText === "error") {
    sendError(id, -32000, "Simulated agent error")
    return
  }

  if (promptText.startsWith("think ")) {
    const text = promptText.slice(6)
    sendUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking about this..." },
    })
    if (cancelled) return sendResponse(id, { stopReason: "cancelled" })
    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    })
    sendResponse(id, { stopReason: "end_turn" })
    return
  }

  if (promptText.startsWith("tool ")) {
    const parts = promptText.slice(5).split(" ")
    const toolName = parts[0] ?? "test_tool"
    const toolOutput = parts.slice(1).join(" ") || "tool output"
    const toolCallId = `tc-${Date.now()}`

    sendUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: `${toolName}: running`,
      kind: "execute",
      status: "in_progress",
      rawInput: { command: toolOutput },
    })

    if (cancelled) return sendResponse(id, { stopReason: "cancelled" })

    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      title: `${toolName}: done`,
      kind: "execute",
      status: "completed",
      rawOutput: toolOutput,
    })

    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Used ${toolName}: ${toolOutput}` },
    })
    sendResponse(id, { stopReason: "end_turn" })
    return
  }

  if (promptText === "permission") {
    // Send a permission request to the client, then use the response
    const permId = Date.now()
    send({
      jsonrpc: "2.0",
      id: permId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "perm-1", title: "rm -rf /tmp/test", kind: "execute" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
      },
    })
    // Wait for the client's response — it will arrive as a JSON-RPC response with the same id
    // The main loop will handle it; we just proceed with a message
    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "permission requested" },
    })
    sendResponse(id, { stopReason: "end_turn" })
    return
  }

  if (promptText === "slow") {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (cancelled) {
          sendResponse(id, { stopReason: "cancelled" })
        } else {
          sendUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "slow response" },
          })
          sendResponse(id, { stopReason: "end_turn" })
        }
        resolve()
      }, 2_000)

      // Check cancel periodically
      const cancelCheck = setInterval(() => {
        if (cancelled) {
          clearTimeout(timer)
          clearInterval(cancelCheck)
          sendResponse(id, { stopReason: "cancelled" })
          resolve()
        }
      }, 50)
    })
    return
  }

  // Default: echo the text back
  const responseText = promptText.startsWith("echo ") ? promptText.slice(5) : promptText
  sendUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: responseText },
  })
  sendResponse(id, { stopReason: "end_turn" })
}

rl.on("line", async (line) => {
  let parsed: any
  try {
    parsed = JSON.parse(line)
  } catch {
    return
  }

  // Notification (no id)
  if (parsed.id == null && parsed.method) {
    if (parsed.method === "session/cancel") {
      cancelled = true
    }
    return
  }

  // Response to our outbound request (has id + result/error but no method)
  if (parsed.id != null && !parsed.method) {
    // Permission response or similar — just log to stderr for debugging
    process.stderr.write(`[fake-agent] Got response for id=${parsed.id}\n`)
    return
  }

  // Request (has id + method)
  if (parsed.id == null || !parsed.method) return

  switch (parsed.method) {
    case "initialize": {
      if (parsed.params?.protocolVersion !== 1) {
        sendError(parsed.id, -32602, "Invalid params")
        break
      }
      sendResponse(parsed.id, {
        protocolVersion: 1,
        agentInfo: { name: "fake-acp-agent", version: "0.0.1" },
        agentCapabilities: {},
        authMethods: [],
      })
      break
    }

    case "session/new": {
      if (!Array.isArray(parsed.params?.mcpServers)) {
        sendError(parsed.id, -32602, "Invalid params")
        break
      }
      sessionCounter++
      const sessionId = `fake-session-${sessionCounter}`
      sendResponse(parsed.id, { sessionId })
      break
    }

    case "session/prompt": {
      const sessionId = parsed.params?.sessionId ?? "unknown"
      const promptBlocks = parsed.params?.prompt ?? []
      const promptText = promptBlocks.map((b: any) => b.text ?? "").join("").trim()
      await handlePrompt(parsed.id, sessionId, promptText)
      break
    }

    case "session/set_model":
      sendResponse(parsed.id, {})
      break

    case "session/list":
      sendResponse(parsed.id, { sessions: [] })
      break

    default:
      sendError(parsed.id, -32601, `Method not found: ${parsed.method}`)
      break
  }
})

rl.on("close", () => {
  process.exit(0)
})
