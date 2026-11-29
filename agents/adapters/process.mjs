import { spawn } from "node:child_process"

/**
 * Spawn a CLI, feed it the prompt on stdin, stream its output into the run log.
 * Resolves with the full stdout/stderr and exit code; kills the process on timeout or
 * when `signal` (an AbortSignal — the Stop button) fires.
 *
 * `onLine` gets stdout one line at a time, as it arrives — a CLI streaming JSON events is watched
 * for loops that way (`agents/loops.mjs`); its stdout then stays out of the log, which gets the
 * watcher's one-line summary of each step instead of every file the agent read.
 *
 * The command leads a process group of its own (not on Windows), and every kill goes to the
 * whole group: an agent's test runner, a server it started, a worker a test left hanging — all
 * of it dies with the run. Without that, a timeout or Stop killed only the CLI and whatever it
 * had spawned stayed alive, holding memory, for as long as the app ran. The group is also swept
 * after a normal exit, and when the CLI has exited but something it left behind still holds the
 * output pipes, that leftover is killed after a short grace instead of stalling the run.
 */

const GROUPS = process.platform !== "win32"
/** Seconds the output pipes may stay open after the CLI itself exited. */
const PIPE_GRACE_MS = 3000

/** Process groups of commands still running (group id = the command's pid). */
export const activeGroups = new Set()

/** Signal a whole process group; falls back to the one process where groups are not available. */
export function killGroup(child, signal) {
  if (GROUPS && child.pid) {
    try {
      process.kill(-child.pid, signal)
      return true
    } catch {
      // the group is gone already, or we are not allowed — fall through
    }
  }
  try {
    child.kill(signal)
    return true
  } catch {
    return false
  }
}

/** Is any process of this group still alive? */
export function groupAlive(pid) {
  if (!GROUPS || !pid) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

export function runCommand(bin, args, { cwd, stdin, log, timeoutMs = 20 * 60 * 1000, signal, onLine }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(bin, args, { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"], detached: GROUPS })
    } catch (error) {
      reject(error)
      return
    }
    if (child.pid) activeGroups.add(child.pid)
    let stdout = ""
    let stderr = ""
    let settled = false
    let graceTimer = null
    const kill = (why) => {
      if (settled) return
      log(`\n[worker] ${why} — killing ${bin}${GROUPS ? " and everything it started" : ""}\n`)
      killGroup(child, "SIGTERM")
      setTimeout(() => killGroup(child, "SIGKILL"), 5000).unref()
    }
    const timer = setTimeout(() => kill(`timeout after ${Math.round(timeoutMs / 1000)}s`), timeoutMs)
    // A string reason says why (the worker's run timeout); Stop aborts without one.
    const onAbort = () => kill(typeof signal.reason === "string" ? signal.reason : "stopped")
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }

    let pending = ""
    const feed = (text) => {
      try {
        onLine(text)
      } catch (error) {
        void log(`\n[worker] could not read a line of ${bin}'s output: ${error.message}\n`)
      }
    }
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString()
      stdout += text
      if (!onLine) {
        void log(text)
        return
      }
      pending += text
      const lines = pending.split("\n")
      pending = lines.pop() ?? ""
      for (const line of lines) feed(line)
    })
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString()
      stderr += text
      void log(text)
    })
    const done = () => {
      settled = true
      clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      signal?.removeEventListener("abort", onAbort)
      if (child.pid) activeGroups.delete(child.pid)
    }
    child.on("error", (error) => {
      done()
      reject(
        error.code === "ENOENT"
          ? new Error(`${bin} is not installed or not on PATH (set CS_CLAUDE_BIN / CS_CODEX_BIN)`)
          : error
      )
    })
    child.on("exit", () => {
      // The CLI is gone; if "close" does not follow, something it started still holds its pipes.
      graceTimer = setTimeout(() => {
        if (settled) return
        void log(`\n[worker] ${bin} exited but a process it started still holds its output — killing what is left\n`)
        killGroup(child, "SIGKILL")
      }, PIPE_GRACE_MS)
      graceTimer.unref()
    })
    child.on("close", (code) => {
      if (onLine && pending) feed(pending)
      pending = ""
      done()
      // Whatever the command left running (a server, a watcher, a hung test worker) goes with it.
      if (GROUPS && groupAlive(child.pid)) {
        void log(`\n[worker] ${bin} left processes running — killing them\n`)
        killGroup(child, "SIGTERM")
        setTimeout(() => killGroup(child, "SIGKILL"), 5000).unref()
      }
      resolve({ stdout, stderr, code: code ?? -1 })
    })

    if (stdin != null) {
      child.stdin.on("error", () => {})
      child.stdin.write(stdin)
      child.stdin.end()
    } else {
      child.stdin.end()
    }
  })
}
