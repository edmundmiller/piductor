/**
 * Integration tests for AcpAgentProcess (HTTP-based ACP).
 *
 * These tests require the `acp-sdk` package to be importable.
 * The acp-sdk package uses a JSON import without the `type: "json"` attribute,
 * which causes a TypeError in Node.js/vitest ESM mode. These tests are designed
 * to run under Bun where this restriction doesn't apply.
 *
 * Run with: bun test tests/integration/acp-http.integration.test.ts
 *
 * To run all integration tests including these:
 *   bun vitest run --config vitest.integration.config.ts
 *
 * In vitest/Node, these tests will be automatically skipped.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

const isBun = typeof Bun !== "undefined"

if (!isBun) {
  describe.skip("AcpAgentProcess (HTTP)", () => {
    it("requires Bun because acp-sdk is not Node/vitest compatible yet", () => {})
  })
} else {
  const { AcpAgentProcess } = await import("../../src/network/acp-agent")
  type AgentEvent = import("../../src/agent/agent-process").AgentEvent

  describe("AcpAgentProcess (HTTP)", () => {

  let server: ReturnType<typeof Bun.serve> | null = null
  let port: number = 0

  function sseEvent(data: any): string {
    return `data: ${JSON.stringify(data)}\n\n`
  }

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)

        if (url.pathname === "/ping" && req.method === "GET") {
          return new Response("pong", { status: 200 })
        }

        if (url.pathname === "/agents/echo" && req.method === "GET") {
          return Response.json({
            name: "echo",
            description: "Echo agent for testing",
            metadata: {},
          })
        }

        if (url.pathname === "/agents" && req.method === "GET") {
          return Response.json([
            { name: "echo", description: "Echo agent for testing", metadata: {} },
          ])
        }

        if (url.pathname === "/runs" && req.method === "POST") {
          return (async () => {
            const body = await req.json()
            const runId = crypto.randomUUID()
            const input = typeof body.input === "string" ? body.input
              : Array.isArray(body.input) ? body.input.map((m: any) =>
                typeof m === "string" ? m :
                Array.isArray(m.parts) ? m.parts.map((p: any) => p.content ?? "").join("") :
                m.content ?? ""
              ).join("")
              : ""

            const events = [
              sseEvent({
                type: "run.created",
                run: { run_id: runId, agent_name: "echo", status: "created", output: [], created_at: new Date().toISOString() },
              }),
              sseEvent({
                type: "run.in-progress",
                run: { run_id: runId, agent_name: "echo", status: "in-progress", output: [], created_at: new Date().toISOString() },
              }),
              sseEvent({
                type: "message.created",
                message: { role: "assistant", parts: [] },
              }),
              sseEvent({
                type: "message.part",
                part: { content: input || "echo", content_type: "text/plain", metadata: {} },
              }),
              sseEvent({
                type: "message.completed",
                message: { role: "assistant", parts: [{ content: input || "echo", content_type: "text/plain" }] },
              }),
              sseEvent({
                type: "run.completed",
                run: {
                  run_id: runId, agent_name: "echo", status: "completed",
                  output: [{ role: "assistant", parts: [{ content: input || "echo", content_type: "text/plain" }] }],
                  created_at: new Date().toISOString(), finished_at: new Date().toISOString(),
                },
              }),
            ]

            const stream = new ReadableStream({
              start(controller) {
                for (const event of events) {
                  controller.enqueue(new TextEncoder().encode(event))
                }
                controller.close()
              },
            })

            return new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
            })
          })()
        }

        return new Response("Not Found", { status: 404 })
      },
    })
    port = server.port
  })

  afterAll(() => {
    server?.stop()
    server = null
  })

  function createAgent(overrides?: Record<string, any>) {
    return new AcpAgentProcess({
      baseUrl: `http://localhost:${port}`,
      agentName: "echo",
      ...overrides,
    })
  }

  function collectEvents(agent: any): AgentEvent[] {
    const events: AgentEvent[] = []
    agent.onEvent((e: AgentEvent) => events.push(e))
    return events
  }

  let agent: any = null

  afterEach(async () => {
    if (agent) {
      try { await agent.stop() } catch {}
      agent = null
    }
  })

  it("starts and pings the server", async () => {
    agent = createAgent()
    await agent.start()

    expect(agent.status).toBe("running")
    expect(agent.pid).toBeNull()
  })

  it("sends a prompt and receives streamed text", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    await agent.prompt("hello from test")

    const textDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"
    )
    expect(textDeltas.length).toBeGreaterThan(0)
    expect(textDeltas.map((e) => e.assistantMessageEvent.delta).join("")).toBe("hello from test")
  })

  it("emits lifecycle events in order", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    await agent.prompt("test lifecycle")

    const types = events.map((e) => e.type)
    expect(types).toContain("agent_start")
    expect(types).toContain("turn_start")
    expect(types).toContain("message_update")
    expect(types).toContain("message_end")
    expect(types).toContain("turn_end")
    expect(types).toContain("agent_end")
  })

  it("records message history", async () => {
    agent = createAgent()
    await agent.start()

    await agent.prompt("first message")
    await agent.prompt("second message")

    const messages = await agent.getMessages()
    expect(messages).toHaveLength(4)
    expect(messages[0]).toEqual({ role: "user", content: "first message" })
    expect(messages[1]).toEqual({ role: "assistant", content: "first message" })
    expect(await agent.getLastAssistantText()).toBe("second message")
  })

  it("stops cleanly", async () => {
    agent = createAgent()
    await agent.start()

    await agent.stop()
    expect(agent.status).toBe("stopped")
    agent = null
  })

  it("fails to start with bad server", async () => {
    agent = createAgent({ baseUrl: "http://localhost:1" })

    await expect(agent.start()).rejects.toThrow()
    expect(agent.status).toBe("error")
    agent = null
  })

  it("fails to start with unknown agent", async () => {
    agent = createAgent({ agentName: "nonexistent" })

    await expect(agent.start()).rejects.toThrow()
    expect(agent.status).toBe("error")
    agent = null
  })

  it("steer and followUp are aliases for prompt", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    await agent.steer("steered")
    const steerDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"
    )
    expect(steerDeltas.map((e) => e.assistantMessageEvent.delta).join("")).toBe("steered")

    events.length = 0
    await agent.followUp("followed up")
    const followDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"
    )
    expect(followDeltas.map((e) => e.assistantMessageEvent.delta).join("")).toBe("followed up")
  })
})
}
