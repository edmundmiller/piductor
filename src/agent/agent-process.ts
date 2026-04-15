export interface AgentEvent {
  type: string
  [key: string]: any
}

export interface IAgentProcess {
  status: "stopped" | "starting" | "running" | "error"
  pid: number | null

  // Lifecycle
  start(): Promise<void>
  stop(): Promise<void>
  kill(): Promise<void>

  // Messaging
  prompt(message: string): Promise<void>
  steer(message: string): Promise<void>
  followUp(message: string): Promise<void>
  abort(): Promise<void>

  // State queries
  getState(): Promise<any>
  getSessionStats(): Promise<any>
  getMessages(): Promise<any[]>
  getLastAssistantText(): Promise<string | null>
  getAvailableModels(): Promise<any[]>

  // Session
  switchSession(sessionPath: string): Promise<void>
  setModel(provider: string, modelId: string): Promise<any>
  setSessionName(name: string): Promise<void>

  // Extension UI
  respondExtensionUiCancel(requestId: string): void

  // Events
  onEvent(listener: (event: AgentEvent) => void): () => void
  onStderr(listener: (line: string) => void): () => void
}
