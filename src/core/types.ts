export type WorkspaceStatus = "active" | "archived"
export type AgentRuntimeStatus = "stopped" | "starting" | "running" | "error"
export type SendMode = "prompt" | "steer" | "follow_up"

export interface RepoRecord {
  id: number
  name: string
  rootPath: string
  createdAt: string
}

export interface WorkspaceRecord {
  id: number
  repoId: number
  name: string
  branch: string
  worktreePath: string
  status: WorkspaceStatus
  createdAt: string
  archivedAt: string | null
}

export interface AgentRecord {
  workspaceId: number
  status: AgentRuntimeStatus
  pid: number | null
  model: string | null
  sessionId: string | null
  startedAt: string | null
  stoppedAt: string | null
  lastEventAt: string | null
  lastError: string | null
}

export interface MergeChecklistItemRecord {
  workspaceId: number
  itemKey: string
  label: string
  required: boolean
  completed: boolean
  createdAt: string
  updatedAt: string
}

export interface WorkspaceRuntimeStateRecord {
  workspaceId: number
  sendMode: SendMode | null
  sessionFile: string | null
  workspaceNameSummary: string | null
  turnCount: number
  toolCallCount: number
  lastTurnAt: string | null
  userMessages: number
  assistantMessages: number
  sessionToolCalls: number
  tokensTotal: number
  costTotal: number
  updatedAt: string
}

export interface AppStateRecord {
  selectedRepoId: number | null
  selectedWorkspaceId: number | null
  themeKey: string | null
  collapsedRepoIds: number[] | null
  updatedAt: string
}

export interface ScriptConfig {
  setup?: string
  run?: string
  test?: string
  archive?: string
  runMode?: "concurrent" | "nonconcurrent"
}

export interface AgentBackendConfig {
  type: "pi-rpc" | "acp" | "acp-stdio"

  // Pi-specific (type === "pi-rpc")
  piCommand?: string

  // ACP HTTP-specific (type === "acp")
  baseUrl?: string
  agentName?: string

  // ACP stdio-specific (type === "acp-stdio")
  command?: string
  args?: string[]
}

export interface AppConfig {
  dataDir: string
  reposDir: string
  workspacesDir: string
  dbPath: string
  piCommand: string
  defaultModel?: string
  maxLogLines: number
  scripts: ScriptConfig
  agent: AgentBackendConfig
}
