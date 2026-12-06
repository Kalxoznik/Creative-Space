// The run file: which board and worker processes this app started, so the next launch can
// find them if this one never got to stop them. The Mac app's children are detached — each
// leads its own process group, so Ctrl-C and a crash of the launcher leave them alone — and
// that is also why a launcher that dies by kill -9, a crash, or an update that replaced the
// bundle under it leaves a board holding 127.0.0.1:43123 that answers nothing (its .next
// files are gone) and ignores SIGTERM (Next's graceful stop waits for the requests that hang).
// The file names the PIDs and the script each was started with; on start the app kills what
// is still alive *and still runs that script*, never a PID that now belongs to something
// else — `npm run up` included, which is never in the file.
//
// Pure functions here, so they can be tested without Electron; electron/main.mjs does the
// reading, killing and writing.

/** A run file's content, or null when it is missing or not ours. */
export function parseRunFile(text) {
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== "object" || !Array.isArray(data.children)) return null
    const children = data.children.filter(
      (child) => child && Number.isInteger(child.pid) && child.pid > 1 && typeof child.script === "string" && child.script
    )
    return { port: Number.isInteger(data.port) ? data.port : null, children }
  } catch {
    return null
  }
}

/**
 * Is the process with `child.pid` still the one we started? Its command line (`ps -o command=`)
 * must name the script we launched it with — a PID that the system reused for anything else,
 * or a board started by hand (`npm run up`), fails the check and is left alone.
 */
export function stillOurs(child, command) {
  if (!command) return false
  return command.includes(child.script)
}

/** The text to write: the launcher's own PID, the port, and the children with their scripts. */
export function formatRunFile({ appPid, port, children }) {
  return JSON.stringify(
    {
      app: appPid,
      port,
      children: children.map(({ label, pid, script }) => ({ label, pid, script })),
      written: new Date().toISOString(),
    },
    null,
    2
  )
}
