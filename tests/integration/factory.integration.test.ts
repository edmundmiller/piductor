import { describe, expect, it } from "vitest"
import { AcpStdioAgentProcess } from "../../src/network/acp-stdio-agent"
import { PiRpcProcess } from "../../src/network/pi-rpc"

/**
 * Factory-style tests that verify each backend can be instantiated.
 *
 * Note: The full factory (src/agent/factory.ts) transitively imports acp-sdk
 * which has ESM import attribute issues in vitest/Node. The factory itself
 * works correctly in Bun at runtime. These tests verify the individual
 * backends independently.
 *
 * ACP HTTP tests are in acp-http.integration.test.ts (skipped when acp-sdk
 * import is broken in the test runner).
 */
describe("agent backend instantiation", () => {
  it("creates AcpStdioAgentProcess with explicit options", () => {
    const agent = new AcpStdioAgentProcess({
      command: "hermes",
      args: ["acp"],
      cwd: "/tmp",
    })
    expect(agent).toBeInstanceOf(AcpStdioAgentProcess)
    expect(agent.status).toBe("stopped")
    expect(agent.pid).toBeNull()
  })

  it("creates PiRpcProcess with explicit options", () => {
    const agent = new PiRpcProcess({
      piCommand: "pi",
      cwd: "/tmp",
    })
    expect(agent).toBeInstanceOf(PiRpcProcess)
    expect(agent.status).toBe("stopped")
    expect(agent.pid).toBeNull()
  })

  it("AcpStdioAgentProcess defaults sessionId when not provided", async () => {
    const agent = new AcpStdioAgentProcess({
      command: "hermes",
      args: ["acp"],
      cwd: "/tmp",
    })
    const state = await agent.getState()
    expect(state.sessionId).toBeNull() // null until start() creates a session
  })

  it("AcpStdioAgentProcess stores options correctly", async () => {
    const agent = new AcpStdioAgentProcess({
      command: "hermes",
      args: ["acp"],
      cwd: "/tmp",
      model: "test-model",
      sessionId: "test-session",
    })
    const state = await agent.getState()
    expect(state.command).toBe("hermes")
  })
})
