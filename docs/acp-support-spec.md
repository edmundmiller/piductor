# ACP Support Spec for Piductor

> Replace Piductor's Pi-specific subprocess RPC with ACP (Agent Communication Protocol) as the universal agent transport, enabling Piductor to drive any ACP-compliant agent — Pi, Hermes, or anything else — through a single, standards-based interface.

## Status

**Draft** — April 2026

## Motivation

Piductor today is hardcoded to talk to a single agent backend via `PiRpcProcess`, which spawns `pi --mode rpc` as a child process and speaks newline-delimited JSON over stdin/stdout. This works, but:

1. **Vendor lock-in**: Only Pi is supported. Adding Hermes, Amp, or any other agent requires writing a new bespoke transport class.
2. **Subprocess model is fragile**: PID tracking, orphan detection, and reconnect logic exist solely because agents are child processes.
3. **Both Pi and Hermes already expose ACP servers** — Piductor is the only piece that doesn't speak the protocol.

ACP provides a REST+SSE standard for agent communication with built-in discovery, session management, streaming, and multi-agent support. Adopting it turns Piductor from a Pi-specific tool into a universal agent conductor.

## Architecture Overview

```
┌──────────────────────────────────────────────────────────────────┐
│                          Piductor TUI                            │
│                                                                  │
│  ┌─────────────────────┐    ┌─────────────────────┐              │
│  │  AgentProcess        │    │  AgentProcess        │  (interface)│
│  │  (IAgentProcess)     │    │  (IAgentProcess)     │             │
│  └────────┬────────────┘    └────────┬────────────┘              │
│           │                          │                            │
│  ┌────────▼────────────┐    ┌────────▼────────────┐              │
│  │  AcpAgentProcess     │    │  AcpAgentProcess     │ (impl)      │
│  │  baseUrl: nuc:8080   │    │  baseUrl: localhost   │             │
│  └────────┬────────────┘    └────────┬────────────┘              │
└───────────┼──────────────────────────┼───────────────────────────┘
            │ REST + SSE               │ REST + SSE
    ┌───────▼───────┐          ┌───────▼───────┐
    │  ACP Server   │          │  ACP Server   │
    │  (Hermes)     │          │  (Pi)         │
    │  nuc:8080     │          │  localhost    │
    └───────────────┘          └───────────────┘
```

## Design

### Phase 1: Extract `IAgentProcess` Interface

Extract an interface from the existing `PiRpcProcess` public surface. This is the contract that the controller (`PiConductorApp`) programs against.

```typescript
// src/agent/agent-process.ts

export interface AgentEvent {
  type: string
  [key: string]: any
}

export interface IAgentProcess {
  status: "stopped" | "starting" | "running" | "error"
  pid: number | null  // null for remote agents

  // Lifecycle
  start(): Promise<void>
  stop(): Promise<void>
  kill(): Promise<void>

  // Messaging
  prompt(message: string): Promise<void>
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

  // Events
  onEvent(listener: (event: AgentEvent) => void): () => void
  onStderr(listener: (line: string) => void): () => void
}
```

**Dropped from interface** (Pi-specific, not applicable to ACP):
- `steer(message)` and `followUp(message)` — ACP has a single `input` per run; send mode is an application-level concept, not a transport one. All three map to a new ACP run within the same session.
- `respondExtensionUiCancel(requestId)` — replaced by ACP's `runCancel(runId)`.

**Changes to `PiConductorApp`**:
- `agentByWorkspace` changes from `Map<number, PiRpcProcess>` to `Map<number, IAgentProcess>`.
- `sendMessageToSelectedAgent` calls `agent.prompt(message)` regardless of send mode (the implementation can choose whether to pass mode hints via ACP metadata).

### Phase 2: Implement `AcpAgentProcess`

```typescript
// src/network/acp-agent.ts

import { Client } from "acp-sdk"
import type { IAgentProcess, AgentEvent } from "../agent/agent-process"

export interface AcpAgentProcessOptions {
  baseUrl: string         // e.g. "http://nuc:8080" or "http://localhost:8000"
  agentName: string       // ACP agent name from manifest
  cwd?: string            // workspace dir (passed as metadata)
  model?: string          // model hint (passed as metadata)
}
```

#### Lifecycle Mapping

| Piductor concept | ACP equivalent |
|---|---|
| `start()` | `client.ping()` + `client.agent(name)` to verify reachability. Open a session via `client.withSession()`. Set `status = "running"`. |
| `stop()` | Cancel any in-flight run via `client.runCancel(runId)`. Set `status = "stopped"`. |
| `kill()` | Same as `stop()` — no subprocess to SIGKILL. |
| `prompt(msg)` | `client.runStream(agentName, msg)` within the active session. Iterate the `AsyncGenerator<Event>` and translate each event to `AgentEvent` for the TUI. |
| `abort()` | `client.runCancel(runId)` on the current in-flight run. |

#### Event Translation

The ACP streaming `Event` types map directly to the Pi event vocabulary the TUI already handles:

| ACP Event | Emitted `AgentEvent.type` | Notes |
|---|---|---|
| `run.created` | `agent_start` | |
| `run.in-progress` | `turn_start` | |
| `message.created` | *(no-op or log)* | |
| `message.part` | `message_update` | Wrap as `{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: part.content } }` |
| `message.completed` | `message_end` | |
| `run.completed` | `turn_end` + `agent_end` | |
| `run.failed` | `process_error` | `{ error: run.error.message }` |
| `run.cancelled` | `turn_end` | |
| `run.awaiting` | `extension_ui_request` | Map ACP's Await to the existing UI request flow. The controller already auto-cancels these. |
| *(SSE disconnect)* | `process_exit` | `{ code: 0 }` |
| *(fetch error)* | `process_error` | `{ error: String(err) }` |

#### Streaming Loop

```typescript
async prompt(message: string): Promise<void> {
  const stream = this.client.runStream(this.agentName, message, this.abortController.signal)
  this.status = "running"

  for await (const event of stream) {
    switch (event.type) {
      case "run.created":
        this.currentRunId = event.run.run_id
        this.emit({ type: "agent_start" })
        break
      case "run.in-progress":
        this.emit({ type: "turn_start" })
        break
      case "message.part":
        this.emit({
          type: "message_update",
          assistantMessageEvent: {
            type: "text_delta",
            delta: event.part.content ?? "",
          },
        })
        break
      case "message.completed":
        this.emit({ type: "message_end" })
        break
      case "run.completed":
        this.emit({ type: "turn_end" })
        this.emit({ type: "agent_end" })
        break
      case "run.failed":
        this.emit({ type: "process_error", error: event.run.error?.message ?? "unknown error" })
        break
      case "run.awaiting":
        this.emit({ type: "extension_ui_request", id: event.run.run_id, method: "input" })
        break
    }
  }
}
```

#### Session Management

ACP sessions replace Pi's `switchSession`/session files:

```typescript
async start(): Promise<void> {
  this.client = new Client({ baseUrl: this.options.baseUrl })
  await this.client.ping()

  // Verify agent exists
  const manifest = await this.client.agent(this.options.agentName)

  // Each workspace gets a persistent session ID (stored in WorkspaceRuntimeStateRecord)
  this.sessionId = this.options.sessionId ?? crypto.randomUUID()
  this.sessionClient = new Client({
    baseUrl: this.options.baseUrl,
    sessionId: this.sessionId,
  })

  this.status = "running"
  this.emit({ type: "agent_start" })
}
```

The `sessionId` is persisted in the workspace runtime state (replacing `sessionFile`), so sessions survive Piductor restarts.

#### TrajectoryMetadata → Tool Events

ACP's `TrajectoryMetadata` on `message.part` events provides tool execution info:

```typescript
case "message.part": {
  const meta = event.part.metadata
  if (meta?.kind === "trajectory" && meta.tool_name) {
    if (meta.tool_output) {
      this.emit({ type: "tool_execution_end", toolName: meta.tool_name, result: meta.tool_output })
    } else {
      this.emit({ type: "tool_execution_start", toolName: meta.tool_name, args: meta.tool_input })
    }
  } else {
    this.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: event.part.content ?? "" },
    })
  }
  break
}
```

### Phase 3: Config & Agent Selection

#### Config Changes

```typescript
// src/core/types.ts

export interface AgentBackendConfig {
  type: "pi-rpc" | "acp"

  // Pi-specific (type === "pi-rpc")
  piCommand?: string

  // ACP-specific (type === "acp")
  baseUrl?: string
  agentName?: string
}

export interface AppConfig {
  dataDir: string
  reposDir: string
  workspacesDir: string
  dbPath: string
  defaultModel?: string
  maxLogLines: number
  scripts: ScriptConfig

  // Replaces piCommand
  agent: AgentBackendConfig
}
```

#### Config File Examples

**Pi via subprocess (legacy, default):**
```json
{
  "agent": {
    "type": "pi-rpc",
    "piCommand": "pi"
  }
}
```

**Pi via ACP:**
```json
{
  "agent": {
    "type": "acp",
    "baseUrl": "http://localhost:8000",
    "agentName": "pi"
  }
}
```

**Hermes via ACP:**
```json
{
  "agent": {
    "type": "acp",
    "baseUrl": "http://nuc:8080",
    "agentName": "hermes"
  }
}
```

#### Agent Factory

```typescript
// src/agent/factory.ts

import type { IAgentProcess } from "./agent-process"
import type { AgentBackendConfig } from "../core/types"
import { PiRpcProcess } from "../network/pi-rpc"
import { AcpAgentProcess } from "../network/acp-agent"

export function createAgentProcess(
  config: AgentBackendConfig,
  cwd: string,
  model?: string,
  sessionId?: string,
): IAgentProcess {
  switch (config.type) {
    case "pi-rpc":
      return new PiRpcProcess({
        piCommand: config.piCommand ?? "pi",
        cwd,
        model,
      })
    case "acp":
      return new AcpAgentProcess({
        baseUrl: config.baseUrl ?? "http://localhost:8000",
        agentName: config.agentName ?? "default",
        cwd,
        model,
        sessionId,
      })
    default:
      throw new Error(`Unknown agent backend: ${(config as any).type}`)
  }
}
```

### Phase 4: Controller Changes

Changes to `src/ui/app-react.tsx`:

1. **`agentByWorkspace`** type: `Map<number, PiRpcProcess>` → `Map<number, IAgentProcess>`

2. **`startAgent()`**: Replace `new PiRpcProcess(...)` with `createAgentProcess(this.config.agent, ...)`.

3. **`sendMessageToSelectedAgent()`**: Always call `agent.prompt(message)`. Send mode becomes a UI hint only — all three modes create a new ACP run. If preserving steer/follow_up semantics matters, pass them as custom metadata in the ACP message.

4. **`handleAgentEvent()`**: No changes needed. `AcpAgentProcess` emits the same event vocabulary.

5. **`refreshWorkspaceSessionStats()`**: For ACP, session stats come from the `Run` object (tokens, cost if available in metadata). Implement `getSessionStats()` in `AcpAgentProcess` to aggregate across runs in the session.

### Phase 5: Fix Secondary Consumers

#### `generateWorkspaceNameSummary` (src/workspace/name-summary.ts)

Currently directly instantiates `PiRpcProcess`. Change to accept an `IAgentProcess` factory:

```typescript
export async function generateWorkspaceNameSummary(params: {
  createAgent: (cwd: string, model?: string) => IAgentProcess
  cwd: string
  model?: string
  taskText: string
  timeoutMs?: number
}): Promise<string | null> {
  const agent = params.createAgent(params.cwd, params.model)
  await agent.start()
  // ... rest unchanged, uses agent.prompt() and agent.getLastAssistantText()
}
```

### Phase 6: Agent Discovery UI (Stretch)

Since ACP provides `GET /agents` for discovery, add a `/agents` command that lists available agents from configured ACP servers:

```
/agents                  # list agents from configured ACP server
/agents select hermes    # switch this workspace to use a different agent
```

This enables per-workspace agent selection — one workspace can run Pi while another runs Hermes, all from the same Piductor instance.

## Reconnect Strategy Changes

The current reconnect logic in `src/agent/reconnect.ts` is designed around PID-based process tracking. With ACP:

- **No PIDs**: Remote agents don't have local PIDs. `pid` on `IAgentProcess` returns `null` for ACP backends.
- **No orphans**: No subprocess to orphan. If Piductor restarts, it reconnects to the ACP server and resumes the session.
- **Session resumption**: On restart, `AcpAgentProcess` creates a new `Client` with the persisted `sessionId` and picks up where it left off. The ACP server maintains conversation history.

The `planAgentReconnect` function needs a new code path:

```typescript
if (agent.status === "running" && !pidAlive) {
  // For ACP: try to reconnect to the server
  if (agentBackendType === "acp") {
    return { type: "restart", reason: "reconnecting to ACP server" }
  }
  // For Pi: existing behavior
  return { type: "restart", reason: "agent was active before restart; restoring session" }
}
```

## Dependencies

Add to `package.json`:
```json
{
  "dependencies": {
    "acp-sdk": "^1.0.3"
  }
}
```

## Migration Path

1. **Backward compatible**: Default `agent.type` is `"pi-rpc"`, preserving existing behavior.
2. **No breaking changes**: `piCommand` config key continues to work — it's read as sugar for `{ agent: { type: "pi-rpc", piCommand: "..." } }`.
3. **Incremental adoption**: Users can switch individual workspaces to ACP while keeping others on Pi RPC.

## Testing Strategy

- **Unit tests**: `AcpAgentProcess` event translation — verify each ACP `Event` type produces the expected `AgentEvent`.
- **Integration tests**: Mock ACP server (simple HTTP+SSE endpoint) to test the full flow: start → prompt → stream → stop.
- **E2E tests**: Run against a real ACP server with the `echo` reference agent.
- **Regression**: Existing Pi RPC tests must continue to pass unchanged.

## Files Changed

| File | Change |
|---|---|
| `src/agent/agent-process.ts` | **New** — `IAgentProcess` interface |
| `src/agent/factory.ts` | **New** — `createAgentProcess()` factory |
| `src/network/acp-agent.ts` | **New** — `AcpAgentProcess` implementation |
| `src/network/pi-rpc.ts` | Add `implements IAgentProcess` |
| `src/core/types.ts` | Add `AgentBackendConfig`, update `AppConfig` |
| `src/core/config.ts` | Parse `agent` config, backward compat for `piCommand` |
| `src/ui/app-react.tsx` | Change type of `agentByWorkspace`, use factory in `startAgent()` |
| `src/workspace/name-summary.ts` | Accept `IAgentProcess` factory instead of `PiRpcProcess` |
| `src/agent/reconnect.ts` | Handle ACP reconnect (no PID) |
| `package.json` | Add `acp-sdk` dependency |

## Open Questions

1. **Send modes over ACP**: Should `steer` and `follow_up` be preserved as ACP message metadata, or collapsed into a single `prompt`? The current Pi RPC semantics may not map cleanly to ACP's run model.

2. **Per-workspace agent selection**: Should different workspaces within the same project be able to use different ACP agents/servers? The config structure supports it, but the UI needs work.

3. **ACP server lifecycle**: Should Piductor offer to spawn a local ACP server wrapping Pi (for users who want ACP but don't have a server running)? Or is that out of scope?

4. **Thinking deltas**: Pi's `thinking_delta` events have no direct ACP equivalent. If agents want to stream thinking tokens, they'd need to use a custom `content_type` (e.g., `text/x-thinking`) on `message.part` events. Need to coordinate with ACP agent implementations.

5. **Model selection**: ACP doesn't have a built-in model picker — `getAvailableModels()` and `setModel()` are Pi-specific. For ACP, model selection could be passed as metadata on each run, or the ACP server could expose models via agent manifests.
