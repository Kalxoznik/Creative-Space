// runCommand (adapters/process.mjs) runs each CLI as the leader of its own process group and
// kills the group, not just the CLI: a timeout or Stop takes the agent's tests, servers and
// hung workers with it; a CLI that exits leaving something behind is swept; a leftover holding
// the output pipes is killed after a short grace instead of stalling the run. Before this, a
// killed run left its children alive for as long as the app ran, and memory piled up.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { describe, it } from "node:test"
import { activeGroups, groupAlive, runCommand } from "./adapters/process.mjs"
import { processTree } from "./memory.mjs"

const QUIET = () => Promise.resolve()
/** The `sleep` processes of this test: a marker in the seconds argument finds ours and nobody else's. */
const MARK = String(7000 + (process.pid % 1000))
const ours = () => {
  try {
    return execFileSync("pgrep", ["-f", `^sleep ${MARK}$`]).toString().trim().split("\n").filter(Boolean).length
  } catch {
    return 0
  }
}

describe("runCommand and the processes a command starts", { skip: process.platform === "win32" }, () => {
  it("a timeout kills the whole group, background children included", async () => {
    const before = ours()
    const t0 = Date.now()
    const result = await runCommand("sh", ["-c", `sleep ${MARK} & sleep ${MARK}; echo never`], { log: QUIET, timeoutMs: 400 })
    assert.notEqual(result.code, 0)
    assert.ok(Date.now() - t0 < 5000, "the run ends at the timeout, not when the children do")
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(ours(), before, "no sleep of ours survives")
    assert.equal(activeGroups.size, 0)
  })

  it("a command that exits leaving a child holding its output is not stalled: the leftover is killed after a grace", async () => {
    const before = ours()
    const t0 = Date.now()
    const result = await runCommand("sh", ["-c", `sleep ${MARK} & echo started; exit 0`], { log: QUIET, timeoutMs: 60_000 })
    const took = Date.now() - t0
    assert.equal(result.code, 0)
    assert.equal(result.stdout.trim(), "started")
    assert.ok(took >= 2500 && took < 10_000, `resolved after the grace, not after the child's minutes (${took} ms)`)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(ours(), before, "the leftover is gone")
  })

  it("a plain command is unchanged: its output and exit code come back", async () => {
    const result = await runCommand("sh", ["-c", "echo hi; echo oops >&2; exit 3"], { log: QUIET, timeoutMs: 10_000 })
    assert.equal(result.code, 3)
    assert.equal(result.stdout.trim(), "hi")
    assert.equal(result.stderr.trim(), "oops")
  })

  it("Stop (an aborted signal) kills the group too", async () => {
    const before = ours()
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 300)
    const result = await runCommand("sh", ["-c", `sleep ${MARK} & sleep ${MARK}`], { log: QUIET, timeoutMs: 60_000, signal: stop.signal })
    assert.notEqual(result.code, 0)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(ours(), before)
    assert.equal(groupAlive(999_999), false)
  })

  it("processTree counts the worker and what it started, and sees orphans of an agent's kind", async () => {
    const tree = await processTree(new Set())
    assert.ok(tree && tree.totalMb >= 0 && tree.processes >= 1, "at least this process")
    assert.equal(typeof tree.leftovers, "number")
    assert.equal(typeof tree.leftoverMb, "number")
  })
})
