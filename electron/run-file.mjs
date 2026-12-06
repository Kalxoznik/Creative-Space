// The run file: which board and worker processes this app started, so the next launch can
// find them if this one never got to stop them. The Mac app's children are detached — each
// leads its own process group, so Ctrl-C and a crash of the launcher leave them alone — and
// that is also why a launcher that dies by kill -9, a crash, or an update that replaced the
// bundle under it leaves a board holding 127.0.0.1:43123 that answers nothing (its .next
// files are gone) and ignores SIGTERM (Next's graceful stop waits for the requests that hang).
// The file names the PIDs, the script each was started with and its working directory; on
// start the app kills what is still alive *and is still that process*, never a PID that now
// belongs to something else — `npm run up` included, which is never in the file.
//
// Two ways to recognise a process as ours, because one is not enough: the worker keeps its
// argv, so `ps -o command=` names worker.mjs; the board does not — Next's standalone server
// sets its process title to "next-server (v…)", which on macOS replaces the command line — so
// the board is known by its working directory instead (`lsof -d cwd`), which is the app's own
// server folder and nobody else's.
//
// Pure functions here, so they can be tested without Electron; electron/main.mjs does the
// reading, killing and writing.

/** A run file's content, or null when it is missing or not ours. */
export function parseRunFile(text) {
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== "object" || !Array.isArray(data.children)) return null
    const children = data.children
      .filter((child) => child && Number.isInteger(child.pid) && child.pid > 1 && typeof child.script === "string" && child.script)
      .map((child) => ({ ...child, cwd: typeof child.cwd === "string" && child.cwd ? child.cwd : null }))
    return { port: Number.isInteger(data.port) ? data.port : null, children }
  } catch {
    return null
  }
}

/**
 * Is the process with `child.pid` still the one we started? Either its command line
 * (`ps -o command=`) still names the script we launched it with, or its working directory
 * (`lsof -d cwd`) is the one we launched it in. A PID that the system reused for anything
 * else, or a board started by hand (`npm run up`, whose cwd is the repository), fails both
 * checks and is left alone.
 */
export function stillOurs(child, { command = "", cwd = "" } = {}) {
  if (command && command.includes(child.script)) return true
  return sameDir(child.cwd, cwd)
}

// lsof marks a directory that was removed under the process — an update replaced the bundle —
// with " (deleted)"; the path before it is still the one we compare.
function sameDir(expected, actual) {
  if (!expected || !actual) return false
  return actual.replace(/ \(deleted\)$/, "") === expected
}

/**
 * The board that holds the port while the run file knows nothing of it (the file was lost, or
 * a launcher before the file existed): it is ours when its working directory is the app's own
 * server folder. `npm run up` runs from the repository, the unpackaged app from
 * `.next/standalone` — neither matches a packaged app's folder, nor each other's.
 */
export function holdsOurPort(serverDir, cwd) {
  return sameDir(serverDir, cwd)
}

/** The text to write: the launcher's own PID, the port, and the children with their scripts. */
export function formatRunFile({ appPid, port, children }) {
  return JSON.stringify(
    {
      app: appPid,
      port,
      children: children.map(({ label, pid, script, cwd }) => ({ label, pid, script, cwd: cwd ?? null })),
      written: new Date().toISOString(),
    },
    null,
    2
  )
}
