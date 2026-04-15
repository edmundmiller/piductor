import { afterEach, describe, expect, it } from "vitest"
import { AcpStdioAgentProcess } from "../../src/network/acp-stdio-agent"
import type { AgentEvent } from "../../src/agent/agent-process"
import path from "node:path"

const FAKE_AGENT = path.join(import.meta.dirname, "fixtures", "fake-acp-stdio-agent.ts")

function createAgent(overrides?: Partial<import("../../src/network/acp-stdio-agent").AcpStdioAgentProcessOptions>) {
  return new AcpStdioAgentProcess({
    command: "bun",
    args: [FAKE_AGENT],
    cwd: process.cwd(),
    ...overrides,
  })
}

function collectEvents(agent: AcpStdioAgentProcess): AgentEvent[] {
  const events: AgentEvent[] = []
  agent.onEvent((e) => events.push(e))
  return events
}

describe("AcpStdioAgentProcess", () => {
  let agent: AcpStdioAgentProcess | null = null

  afterEach(async () => {
    if (agent) {
      try { await agent.kill() } catch {}
      agent = null
    }
  })

  it("starts and initializes a session", async () => {
    agent = createAgent()
    await agent.start()

    expect(agent.status).toBe("running")
    expect(agent.pid).toBeTypeOf("number")

    const state = await agent.getState()
    expect(state.sessionId).toMatch(/^fake-session-/)
  })

  it("sends a prompt and receives streamed text", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    await agent.prompt("echo hello world")

    const textDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"
    )
    expect(textDeltas.length).toBeGreaterThan(0)
    expect(textDeltas.map((e) => e.assistantMessageEvent.delta).join("")).toBe("hello world")

    expect(events.some((e) => e.type === "turn_start")).toBe(true)
    expect(events.some((e) => e.type === "message_end")).toBe(true)
    expect(events.some((e) => e.type === "turn_end")).toBe(true)
  })

  it("records message history and last assistant text", async () => {
    agent = createAgent()
    await agent.start()

    await agent.prompt("echo first reply")
    await agent.prompt("echo second reply")

    const messages = await agent.getMessages()
    expect(messages).toHaveLength(4)
    expect(messages[0]).toEqual({ role: "user", content: "echo first reply" })
    expect(messages[1]).toEqual({ role: "assistant", content: "first reply" })
    expect(messages[2]).toEqual({ role: "user", content: "echo second reply" })
    expect(messages[3]).toEqual({ role: "assistant", content: "second reply" })

    expect(await agent.getLastAssistantText()).toBe("second reply")
  })

  it("handles thinking deltas", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    await agent.prompt("think deep response")

    const thinkDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "thinking_delta"
    )
    expect(thinkDeltas.length).toBeGreaterThan(0)
    expect(thinkDeltas[0].assistantMessageEvent.delta).toBe("thinking about this...")

    const textDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"
    )
    expect(textDeltas.map((e) => e.assistantMessageEvent.delta).join("")).toBe("deep response")
  })

  it("handles tool execution events", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    await agent.prompt("tool terminal git status")

    const toolStart = events.find((e) => e.type === "tool_execution_start")
    expect(toolStart).toBeDefined()
    expect(toolStart!.toolName).toBe("terminal")

    const toolEnd = events.find((e) => e.type === "tool_execution_end")
    expect(toolEnd).toBeDefined()
    expect(toolEnd!.result).toBe("git status")
  })

  it("auto-denies permission requests", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    await agent.prompt("permission")

    const textDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"
    )
    expect(textDeltas.map((e) => e.assistantMessageEvent.delta).join("")).toBe("permission requested")
  })

  it("handles prompt errors", async () => {
    agent = createAgent()
    await agent.start()

    await expect(agent.prompt("error")).rejects.toThrow("Simulated agent error")
  })

  it("stops gracefully", async () => {
    agent = createAgent()
    await agent.start()
    expect(agent.status).toBe("running")

    await agent.stop()
    expect(agent.status).toBe("stopped")
    expect(agent.pid).toBeNull()
    agent = null
  })

  it("kills forcefully", async () => {
    agent = createAgent()
    await agent.start()

    await agent.kill()
    expect(agent.status).toBe("stopped")
    expect(agent.pid).toBeNull()
    agent = null
  })

  it("rejects prompts when not connected", async () => {
    agent = createAgent()

    await expect(agent.prompt("hello")).rejects.toThrow("not connected")
  })

  it("rejects concurrent prompts", async () => {
    agent = createAgent()
    await agent.start()

    // Start a slow prompt
    const slowPromise = agent.prompt("slow")

    // Wait a tick for the prompt to start
    await new Promise((r) => setTimeout(r, 50))

    // Try concurrent prompt — should reject
    await expect(agent.prompt("echo concurrent")).rejects.toThrow("already in flight")

    // Cancel the slow one so we can clean up
    await agent.abort()
    await slowPromise.catch(() => {})
  })

  it("emits process_exit on unexpected termination", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    // Kill the process abruptly
    await agent.kill()

    const exitEvent = events.find((e) => e.type === "process_exit")
    expect(exitEvent).toBeDefined()
    agent = null
  })

  it("collects stderr output", async () => {
    agent = createAgent()
    const stderrLines: string[] = []
    agent.onStderr((line) => stderrLines.push(line))
    await agent.start()

    // The permission prompt will cause stderr output from the fake agent
    await agent.prompt("permission")

    // Wait for stderr to flush
    await new Promise((r) => setTimeout(r, 100))

    expect(stderrLines.some((l) => l.includes("fake-agent"))).toBe(true)
  })

  it("steer and followUp are aliases for prompt", async () => {
    agent = createAgent()
    const events = collectEvents(agent)
    await agent.start()

    await agent.steer("echo steered")
    const steerDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"
    )
    expect(steerDeltas.map((e) => e.assistantMessageEvent.delta).join("")).toBe("steered")

    events.length = 0
    await agent.followUp("echo followed up")
    const followDeltas = events.filter(
      (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"
    )
    expect(followDeltas.map((e) => e.assistantMessageEvent.delta).join("")).toBe("followed up")
  })

  it("setModel sends session/set_model", async () => {
    agent = createAgent()
    await agent.start()

    const result = await agent.setModel("openrouter", "anthropic/claude-sonnet-4-20250514")
    expect(result).toEqual({ ok: true })
  })

  it("switchSession creates a new session", async () => {
    agent = createAgent()
    await agent.start()

    const stateBefore = await agent.getState()
    await agent.switchSession("new-path")
    const stateAfter = await agent.getState()

    expect(stateAfter.sessionId).not.toBe(stateBefore.sessionId)
  })

  it("getAvailableModels returns empty array", async () => {
    agent = createAgent()
    await agent.start()

    expect(await agent.getAvailableModels()).toEqual([])
  })

  it("getSessionStats returns session info", async () => {
    agent = createAgent()
    await agent.start()
    await agent.prompt("echo test")

    const stats = await agent.getSessionStats()
    expect(stats.sessionId).toMatch(/^fake-session-/)
    expect(stats.messageCount).toBe(2) // user + assistant
  })
})
