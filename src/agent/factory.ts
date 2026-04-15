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
    case "acp":
      return new AcpAgentProcess({
        baseUrl: config.baseUrl ?? "http://localhost:8000",
        agentName: config.agentName ?? "default",
        cwd,
        model,
        sessionId,
      })
    case "pi-rpc":
    default:
      return new PiRpcProcess({
        piCommand: config.piCommand ?? "pi",
        cwd,
        model,
      })
  }
}
