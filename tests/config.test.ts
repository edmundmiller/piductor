import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.resetModules()
  vi.unmock("node:os")

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("loadConfig", () => {
  it("does not clobber defaults when project config only overrides agent backend", async () => {
    const fakeHome = makeTempDir("piductor-home-")
    const projectDir = makeTempDir("piductor-project-")

    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os")
      return {
        ...actual,
        default: {
          ...actual.default,
          homedir: () => fakeHome,
        },
        homedir: () => fakeHome,
      }
    })

    writeFileSync(
      path.join(projectDir, "piductor.json"),
      JSON.stringify({
        agent: {
          type: "acp-stdio",
          command: "hermes",
          args: ["acp"],
        },
      }),
    )

    const { loadConfig } = await import("../src/core/config")
    const { config } = loadConfig(projectDir)

    expect(config.dataDir).toBe(path.join(projectDir, ".piductor"))
    expect(config.reposDir).toBe(path.join(projectDir, ".piductor", "repos"))
    expect(config.workspacesDir).toBe(path.join(projectDir, ".piductor", "workspaces"))
    expect(config.dbPath).toBe(path.join(projectDir, ".piductor", "piductor.sqlite"))
    expect(config.agent).toEqual({
      type: "acp-stdio",
      command: "hermes",
      args: ["acp"],
      piCommand: "pi",
    })
  })

  it("resolves relative project paths against the config file directory", async () => {
    const fakeHome = makeTempDir("piductor-home-")
    const projectDir = makeTempDir("piductor-project-")
    mkdirSync(path.join(projectDir, "configs"), { recursive: true })

    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os")
      return {
        ...actual,
        default: {
          ...actual.default,
          homedir: () => fakeHome,
        },
        homedir: () => fakeHome,
      }
    })

    writeFileSync(
      path.join(projectDir, "piductor.json"),
      JSON.stringify({
        dataDir: "configs/state",
        reposDir: "configs/repos",
        workspacesDir: "configs/workspaces",
        dbPath: "configs/custom.sqlite",
      }),
    )

    const { loadConfig } = await import("../src/core/config")
    const { config } = loadConfig(projectDir)

    expect(config.dataDir).toBe(path.join(projectDir, "configs", "state"))
    expect(config.reposDir).toBe(path.join(projectDir, "configs", "repos"))
    expect(config.workspacesDir).toBe(path.join(projectDir, "configs", "workspaces"))
    expect(config.dbPath).toBe(path.join(projectDir, "configs", "custom.sqlite"))
  })
})
