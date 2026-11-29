// What the worker and the processes it started weigh, for the board's status line.
//
// `ps` lists every process with its parent and its process group; from the worker's own pid
// the tree is walked down (children, grandchildren…), and every member of a process group a
// run leads (`activeGroups` in adapters/process.mjs) is counted too, even if it has been
// reparented. Leftovers are processes that look like an agent's (claude, codex, node, npm, sh)
// whose parent is gone — reparented to pid 1 — on this machine: not necessarily ours, but the
// kind a killed run used to leave behind, and worth a look when memory is high.

import { execFile } from "node:child_process"

const AGENT_LIKE = /(^|\/)(claude|codex|node|npm|npx|sh|bash|zsh)(\s|$)/

function ps() {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-axo", "pid=,ppid=,pgid=,rss=,command="], { maxBuffer: 64 * 1024 * 1024, timeout: 10_000 }, (error, stdout) => {
      if (error) {
        reject(error)
        return
      }
      const rows = []
      for (const line of stdout.split("\n")) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)
        if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), rssKb: Number(m[4]), command: m[5] })
      }
      resolve(rows)
    })
  })
}

/**
 * { totalMb, processes, leftovers, leftoverMb } — null on platforms without `ps` (Windows).
 * `groups`: pids of the process groups runs in flight lead.
 */
export async function processTree(groups = new Set(), rootPid = process.pid) {
  if (process.platform === "win32") return null
  const rows = await ps()
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const children = new Map()
  for (const r of rows) {
    if (!children.has(r.ppid)) children.set(r.ppid, [])
    children.get(r.ppid).push(r.pid)
  }
  const ours = new Set()
  const walk = (pid) => {
    if (ours.has(pid) || !byPid.has(pid)) return
    ours.add(pid)
    for (const child of children.get(pid) ?? []) walk(child)
  }
  walk(rootPid)
  for (const r of rows) if (groups.has(r.pgid)) walk(r.pid)
  let totalKb = 0
  for (const pid of ours) totalKb += byPid.get(pid).rssKb
  // Orphans: agent-like commands whose parent died (reparented to launchd / init), not ours now.
  let leftovers = 0
  let leftoverKb = 0
  for (const r of rows) {
    if (ours.has(r.pid) || r.ppid !== 1 || r.pid === rootPid) continue
    if (!AGENT_LIKE.test(r.command)) continue
    // Count the orphan's whole subtree once, from its top.
    const seen = new Set()
    const sub = (pid) => {
      if (seen.has(pid) || !byPid.has(pid)) return
      seen.add(pid)
      for (const child of children.get(pid) ?? []) sub(child)
    }
    sub(r.pid)
    leftovers += 1
    for (const pid of seen) leftoverKb += byPid.get(pid).rssKb
  }
  return {
    totalMb: Math.round(totalKb / 1024),
    processes: ours.size,
    leftovers,
    leftoverMb: Math.round(leftoverKb / 1024),
  }
}
