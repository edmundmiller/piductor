import { Client, type Event } from "acp-sdk"
import type { IAgentProcess, AgentEvent } from "../agent/agent-process"

export interface AcpAgentProcessOptions {
  baseUrl: string
  agentName: string
  cwd?: string
  model?: string
  sessionId?: string
}

export class AcpAgentProcess implements IAgentProcess {
  private readonly options: AcpAgentProcessOptions
  private client: Client | null = null
  private sessionClient: Client | null = null
  private abortController: AbortController | null = null
  private currentRunId: string | null = null
  private readonly listeners = new Set<(event: AgentEvent) => void>()
  private readonly stderrListeners = new Set<(line: string) => void>()
  private readonly messageHistory: any[] = []
  private lastAssistantText: string | null = null
  private sessionId: string

  status: "stopped" | "starting" | "running" | "error" = "stopped"

  constructor(options: AcpAgentProcessOptions) {
    this.options = options
    this.sessionId = options.sessionId ?? crypto.randomUUID()
  }

  get pid(): number | null {
    return null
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
    if (this.sessionClient) return

    this.status = "starting"

    try {
      this.client = new Client({ baseUrl: this.options.baseUrl })
      await this.client.ping()
      await this.client.agent(this.options.agentName)

      this.sessionClient = new Client({
        baseUrl: this.options.baseUrl,
        sessionId: this.sessionId,
      })

      this.status = "running"
      this.emit({ type: "agent_start" })
    } catch (error) {
      this.status = "error"
      this.emit({ type: "process_error", error: String(error) })
      throw error
    }
  }

  async stop(): Promise<void> {
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }

    if (this.currentRunId && this.client) {
      try {
        await this.client.runCancel(this.currentRunId)
      } catch {
        // Run may already be finished
      }
      this.currentRunId = null
    }

    this.sessionClient = null
    this.status = "stopped"
  }

  async kill(): Promise<void> {
    await this.stop()
  }

  async prompt(message: string): Promise<void> {
    await this.runAgent(message)
  }

  async steer(message: string): Promise<void> {
    await this.runAgent(message)
  }

  async followUp(message: string): Promise<void> {
    await this.runAgent(message)
  }

  async abort(): Promise<void> {
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = null
    }

    if (this.currentRunId && this.client) {
      try {
        await this.client.runCancel(this.currentRunId)
      } catch {
        // Run may already be finished
      }
      this.currentRunId = null
    }
  }

  async getState(): Promise<any> {
    return {
      status: this.status,
      agentName: this.options.agentName,
      baseUrl: this.options.baseUrl,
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

  async switchSession(sessionPath: string): Promise<void> {
    this.sessionId = sessionPath
    if (this.sessionClient) {
      this.sessionClient = new Client({
        baseUrl: this.options.baseUrl,
        sessionId: this.sessionId,
      })
    }
  }

  async setModel(_provider: string, _modelId: string): Promise<any> {
    return { ok: true }
  }

  async setSessionName(_name: string): Promise<void> {
    // ACP sessions don't have names
  }

  respondExtensionUiCancel(requestId: string): void {
    if (this.currentRunId && this.client) {
      void this.client.runCancel(this.currentRunId).catch(() => {})
    }
  }

  private emit(event: AgentEvent) {
    for (const listener of this.listeners) {
      listener(event)
    }
  }

  private async runAgent(message: string): Promise<void> {
    if (!this.sessionClient) {
      throw new Error("ACP agent is not connected")
    }

    this.abortController = new AbortController()
    let assistantParts: string[] = []

    this.messageHistory.push({ role: "user", content: message })

    try {
      const stream = this.sessionClient.runStream(
        this.options.agentName,
        message,
        this.abortController.signal,
      )

      for await (const event of stream) {
        this.handleStreamEvent(event, assistantParts)
      }
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        this.emit({ type: "turn_end" })
        return
      }

      this.emit({ type: "process_error", error: String(error) })
      throw error
    } finally {
      this.abortController = null

      if (assistantParts.length > 0) {
        this.lastAssistantText = assistantParts.join("")
        this.messageHistory.push({ role: "assistant", content: this.lastAssistantText })
      }
    }
  }

  private handleStreamEvent(event: Event, assistantParts: string[]) {
    switch (event.type) {
      case "run.created":
        this.currentRunId = event.run.run_id
        this.emit({ type: "agent_start" })
        break

      case "run.in-progress":
        this.emit({ type: "turn_start" })
        break

      case "message.created":
        break

      case "message.part": {
        const meta = event.part.metadata as any
        if (meta?.kind === "trajectory" && meta.tool_name) {
          if (meta.tool_output) {
            this.emit({ type: "tool_execution_end", toolName: meta.tool_name, result: meta.tool_output })
          } else {
            this.emit({ type: "tool_execution_start", toolName: meta.tool_name, args: meta.tool_input })
          }
        } else {
          const content = event.part.content ?? ""
          assistantParts.push(content)
          this.emit({
            type: "message_update",
            assistantMessageEvent: {
              type: "text_delta",
              delta: content,
            },
          })
        }
        break
      }

      case "message.completed":
        this.emit({ type: "message_end" })
        break

      case "run.completed":
        this.currentRunId = null
        this.emit({ type: "turn_end" })
        this.emit({ type: "agent_end" })
        break

      case "run.failed":
        this.currentRunId = null
        this.emit({ type: "process_error", error: (event.run as any).error?.message ?? "unknown error" })
        break

      case "run.cancelled":
        this.currentRunId = null
        this.emit({ type: "turn_end" })
        break

      case "run.awaiting":
        this.emit({ type: "extension_ui_request", id: event.run.run_id, method: "input" })
        break
    }
  }
}
