import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { IAgentProcess, AgentEvent } from "../agent/agent-process"

export interface AcpStdioAgentProcessOptions {
  command: string
  args?: string[]
  cwd: string
  model?: string
  sessionId?: string
  env?: Record<string, string>
}

export class AcpStdioAgentProcess implements IAgentProcess {
  private readonly options: AcpStdioAgentProcessOptions
  private child: ChildProcessWithoutNullStreams | null = null
  private readonly pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private readonly listeners = new Set<(event: AgentEvent) => void>()
  private readonly stderrListeners = new Set<(line: string) => void>()
  private lineBuffer = ""
  private stderrBuffer = ""
  private nextRequestId = 1
  private sessionId: string | null = null
  private promptInFlight = false
  private promptResolve: (() => void) | null = null
  private promptReject: ((error: Error) => void) | null = null
  private readonly messageHistory: any[] = []
  private lastAssistantText: string | null = null
  private currentAssistantParts: string[] = []

  status: "stopped" | "starting" | "running" | "error" = "stopped"

  constructor(options: AcpStdioAgentProcessOptions) {
    this.options = options
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onStderr(listener: (line: string) => void): () => void {
    this.stderrListeners.add(listener)
    return () => this.stderrListeners.delete(listener)
  }

  async start(): Promise<void> {
    if (this.child) return

    this.status = "starting"
    const { command, args } = this.buildSpawnSpec()

    this.child = spawn(command, args, {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(this.options.env ?? {}) },
    })

    this.child.stdout.setEncoding("utf8")
    this.child.stderr.setEncoding("utf8")

    this.child.stdout.on("data", (chunk: string) => this.handleStdout(chunk))
    this.child.stderr.on("data", (chunk: string) => this.handleStderr(chunk))

    this.child.on("error", (error) => {
      this.status = "error"
      this.emit({ type: "process_error", error: String(error) })
      this.rejectAllPending(new Error(String(error)))
      this.rejectPromptInFlight(new Error(String(error)))
    })

    this.child.on("close", (code, signal) => {
      this.status = code === 0 ? "stopped" : "error"
      this.emit({ type: "process_exit", code, signal })
      this.rejectAllPending(new Error(`ACP stdio process exited (code=${code}, signal=${signal ?? "none"})`))
      this.rejectPromptInFlight(new Error(`ACP stdio process exited (code=${code})`))
      this.child = null
    })

    // Initialize the ACP protocol
    try {
      await this.sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: true,
          },
          terminal: true,
        },
        clientInfo: { name: "piductor", version: "0.1.0" },
      })

      // Create session
      const sessionResult = await this.sendRequest("session/new", {
        cwd: this.options.cwd,
        mcpServers: [],
      })
      this.sessionId = sessionResult.sessionId

      this.status = "running"
    } catch (error) {
      this.status = "error"
      this.emit({ type: "process_error", error: String(error) })
      throw error
    }
  }

  async stop(): Promise<void> {
    if (!this.child) {
      this.status = "stopped"
      return
    }

    // Cancel any in-flight prompt
    if (this.promptInFlight && this.sessionId) {
      this.sendNotification("session/cancel", { sessionId: this.sessionId })
    }

    const child = this.child
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }

      const timer = setTimeout(() => {
        try { child.kill("SIGKILL") } catch {}
        finish()
      }, 2_000)

      child.once("close", () => {
        clearTimeout(timer)
        finish()
      })

      try { child.kill("SIGTERM") } catch {
        clearTimeout(timer)
        finish()
      }
    })

    this.child = null
    this.status = "stopped"
  }

  async kill(): Promise<void> {
    if (!this.child) {
      this.status = "stopped"
      return
    }

    const child = this.child
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }

      const timer = setTimeout(finish, 500)

      child.once("close", () => {
        clearTimeout(timer)
        finish()
      })

      try { child.kill("SIGKILL") } catch {
        clearTimeout(timer)
        finish()
      }
    })

    this.child = null
    this.status = "stopped"
  }

  async prompt(message: string): Promise<void> {
    await this.runPrompt(message)
  }

  async steer(message: string): Promise<void> {
    await this.runPrompt(message)
  }

  async followUp(message: string): Promise<void> {
    await this.runPrompt(message)
  }

  async abort(): Promise<void> {
    if (this.promptInFlight && this.sessionId) {
      this.sendNotification("session/cancel", { sessionId: this.sessionId })
    }
  }

  async getState(): Promise<any> {
    return {
      status: this.status,
      command: this.options.command,
      sessionId: this.sessionId,
    }
  }

  async getSessionStats(): Promise<any> {
    return {
      sessionId: this.sessionId,
      messageCount: this.messageHistory.length,
    }
  }

  async getMessages(): Promise<any[]> {
    return this.messageHistory
  }

  async getLastAssistantText(): Promise<string | null> {
    return this.lastAssistantText
  }

  async getAvailableModels(): Promise<any[]> {
    return []
  }

  async switchSession(_sessionPath: string): Promise<void> {
    // Create a new session — ACP stdio doesn't support loading by path
    if (this.child) {
      const result = await this.sendRequest("session/new", {
        cwd: this.options.cwd,
        mcpServers: [],
      })
      this.sessionId = result.sessionId
    }
  }

  async setModel(_provider: string, modelId: string): Promise<any> {
    if (this.child && this.sessionId) {
      try {
        await this.sendRequest("session/set_model", {
          sessionId: this.sessionId,
          model: modelId,
        })
        return { ok: true }
      } catch {
        return { ok: false }
      }
    }
    return { ok: true }
  }

  async setSessionName(_name: string): Promise<void> {
    // ACP stdio sessions don't support naming
  }

  respondExtensionUiCancel(_requestId: string): void {
    if (this.promptInFlight && this.sessionId) {
      this.sendNotification("session/cancel", { sessionId: this.sessionId })
    }
  }

  // --- Private methods ---

  private buildSpawnSpec(): { command: string; args: string[] } {
    const args = [...(this.options.args ?? [])]

    if (typeof Bun === "undefined") {
      return { command: this.options.command, args }
    }

    // Bun reliably writes to child stdin here, but Hermes' Python ACP server
    // does not reliably surface stdout back to Bun on macOS. Route stdio through
    // a tiny Node proxy so the actual ACP transport remains NDJSON over pipes.
    const proxyPath = fileURLToPath(new URL("./acp-stdio-proxy.js", import.meta.url))
    return {
      command: "node",
      args: [proxyPath, this.options.command, ...args],
    }
  }

  private emit(event: AgentEvent) {
    for (const listener of this.listeners) {
      listener(event)
    }
  }

  private emitStderr(line: string) {
    for (const listener of this.stderrListeners) {
      listener(line)
    }
  }

  private async runPrompt(message: string): Promise<void> {
    if (!this.child || !this.sessionId) {
      throw new Error("ACP stdio agent is not connected")
    }
    if (this.promptInFlight) {
      throw new Error("A prompt is already in flight")
    }

    this.promptInFlight = true
    this.currentAssistantParts = []
    this.messageHistory.push({ role: "user", content: message })

    this.emit({ type: "turn_start" })

    try {
      await new Promise<void>((resolve, reject) => {
        this.promptResolve = resolve
        this.promptReject = reject

        this.sendRequest("session/prompt", {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text: message }],
        }, 0).then(() => {
          this.finishPrompt()
          resolve()
        }).catch((error) => {
          reject(error)
        })
      })
    } catch (error) {
      this.emit({ type: "process_error", error: String(error) })
      throw error
    } finally {
      this.promptInFlight = false
      this.promptResolve = null
      this.promptReject = null

      if (this.currentAssistantParts.length > 0) {
        this.lastAssistantText = this.currentAssistantParts.join("")
        this.messageHistory.push({ role: "assistant", content: this.lastAssistantText })
      }
    }
  }

  private finishPrompt() {
    this.emit({ type: "message_end" })
    this.emit({ type: "turn_end" })
  }

  private rejectPromptInFlight(error: Error) {
    if (this.promptReject) {
      this.promptReject(error)
      this.promptResolve = null
      this.promptReject = null
      this.promptInFlight = false
    }
  }

  private handleStdout(chunk: string) {
    this.lineBuffer += chunk

    while (true) {
      const newlineIndex = this.lineBuffer.indexOf("\n")
      if (newlineIndex === -1) break

      const line = this.lineBuffer.slice(0, newlineIndex).trim()
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1)
      if (!line) continue

      this.handleLine(line)
    }
  }

  private handleStderr(chunk: string) {
    this.stderrBuffer += chunk

    while (true) {
      const newlineIndex = this.stderrBuffer.indexOf("\n")
      if (newlineIndex === -1) break

      const line = this.stderrBuffer.slice(0, newlineIndex).trimEnd()
      this.stderrBuffer = this.stderrBuffer.slice(newlineIndex + 1)
      if (line) this.emitStderr(line)
    }
  }

  private handleLine(line: string) {
    let parsed: any
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }

    // Response to a pending request (has id + result/error)
    if (parsed.id != null && (parsed.result !== undefined || parsed.error !== undefined)) {
      const pending = this.pending.get(parsed.id)
      if (pending) {
        clearTimeout(pending.timer)
        this.pending.delete(parsed.id)
        if (parsed.error) {
          pending.reject(new Error(parsed.error.message ?? `JSON-RPC error ${parsed.error.code}`))
        } else {
          pending.resolve(parsed.result)
        }
      }
      return
    }

    // Request from the agent (has id + method) — needs a response
    if (parsed.id != null && parsed.method) {
      this.handleInboundRequest(parsed)
      return
    }

    // Notification (method but no id)
    if (parsed.method) {
      this.handleNotification(parsed)
    }
  }

  private handleInboundRequest(message: { id: number | string; method: string; params?: any }) {
    switch (message.method) {
      case "session/request_permission": {
        // Auto-deny permission requests
        const options = message.params?.options ?? []
        const denyOption = options.find((o: any) =>
          o.kind === "reject_once" || o.kind === "deny" || o.optionId === "deny"
        )
        this.sendResponse(message.id, {
          outcome: {
            outcome: "selected",
            optionId: denyOption?.optionId ?? options[options.length - 1]?.optionId ?? "deny",
          },
        })
        break
      }

      default:
        this.sendErrorResponse(message.id, -32601, `Method not supported: ${message.method}`)
        break
    }
  }

  private handleNotification(message: { method: string; params?: any }) {
    if (message.method !== "session/update") return

    const update = message.params?.update
    if (!update) return

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = update.content?.text ?? ""
        if (text) {
          this.currentAssistantParts.push(text)
          this.emit({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: text },
          })
        }
        break
      }

      case "agent_thought_chunk": {
        const text = update.content?.text ?? ""
        if (text) {
          this.emit({
            type: "message_update",
            assistantMessageEvent: { type: "thinking_delta", delta: text },
          })
        }
        break
      }

      case "tool_call": {
        const title = update.title ?? ""
        const toolName = title.split(":")[0]?.trim() ?? title
        this.emit({
          type: "tool_execution_start",
          toolName,
          args: update.rawInput,
        })
        break
      }

      case "tool_call_update": {
        if (update.status === "completed" || update.status === "error") {
          const title = update.title ?? ""
          const toolName = title.split(":")[0]?.trim() ?? title
          this.emit({
            type: "tool_execution_end",
            toolName,
            result: update.rawOutput ?? "",
          })
        }
        break
      }
    }
  }

  private sendRequest(method: string, params: any, timeoutMs = 30_000): Promise<any> {
    if (!this.child || this.status === "stopped") {
      return Promise.reject(new Error("ACP stdio process is not running"))
    }

    const id = this.nextRequestId++
    const message = { jsonrpc: "2.0", id, method, params }

    return new Promise((resolve, reject) => {
      const pending: { resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } = {
        resolve,
        reject,
        timer: undefined as any,
      }

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`ACP stdio request timed out: ${method}`))
        }, timeoutMs)
      } else {
        // No timeout (for long-running requests like session/prompt)
        pending.timer = setTimeout(() => {}, 0)
        clearTimeout(pending.timer)
      }

      this.pending.set(id, pending)

      try {
        this.child!.stdin.write(`${JSON.stringify(message)}\n`)
      } catch (error) {
        clearTimeout(pending.timer)
        this.pending.delete(id)
        reject(new Error(String(error)))
      }
    })
  }

  private sendNotification(method: string, params: any) {
    if (!this.child || this.status === "stopped") return

    const message = { jsonrpc: "2.0", method, params }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch {
      // Ignore write failures during shutdown
    }
  }

  private sendResponse(id: number | string, result: any) {
    if (!this.child || this.status === "stopped") return

    const message = { jsonrpc: "2.0", id, result }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch {
      // Ignore write failures during shutdown
    }
  }

  private sendErrorResponse(id: number | string, code: number, errorMessage: string) {
    if (!this.child || this.status === "stopped") return

    const message = { jsonrpc: "2.0", id, error: { code, message: errorMessage } }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch {
      // Ignore write failures during shutdown
    }
  }

  private rejectAllPending(error: Error) {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`${error.message} (request ${id})`))
    }
    this.pending.clear()
  }
}
