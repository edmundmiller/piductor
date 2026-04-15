#!/usr/bin/env node
import { spawn } from "node:child_process"

const [command, ...args] = process.argv.slice(2)

if (!command) {
  console.error("acp-stdio-proxy: missing command")
  process.exit(64)
}

const child = spawn(command, args, {
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
})

process.stdin.on("data", (chunk) => {
  child.stdin.write(chunk)
})
process.stdin.on("end", () => {
  child.stdin.end()
})

child.stdout.on("data", (chunk) => {
  process.stdout.write(chunk)
})
child.stderr.on("data", (chunk) => {
  process.stderr.write(chunk)
})

const forwardSignal = (signal) => {
  if (child.killed) return
  try {
    child.kill(signal)
  } catch {}
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => forwardSignal(signal))
}

child.on("error", (error) => {
  console.error(String(error))
  process.exit(1)
})

child.on("close", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})
