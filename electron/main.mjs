// Creative Space as a Mac app: the Electron main process is only a launcher. It starts the
// board (the Next.js standalone server) and the agent worker as hidden child processes on a
// free 127.0.0.1 port, opens one window on the board, and stops both when the app quits.
// Their PIDs go to the run file in the app data folder; a launcher that dies without quitting
// (kill -9, a crash, an update replacing the bundle under it) leaves them running, and the
// next launch stops them before it picks the port — see reapStale().
//
// The children are Electron's own binary with ELECTRON_RUN_AS_NODE=1 — the same Node that
// `node:sqlite` was checked against — so the app needs no Node on the Mac.
//
// A Finder-launched app gets launchd's PATH (/usr/bin:/bin:…), not the shell's, so `claude`
// and `codex` are looked for in the usual install places and that PATH is handed down. The
// bundled git goes first: on a Mac without the developer tools /usr/bin/git is only a stub
// that opens an install dialog. Every `git` the board, the worker and the agents run is then
// the app's own.
//
//   npm run app        # unpackaged, against `npm run build:app` output
//   npm run dist:mac   # Creative Space.dmg in release/

import { app, BrowserWindow, dialog, Menu, shell } from "electron"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { formatRunFile, holdsOurPort, parseRunFile, stillOurs } from "./run-file.mjs"
import { createUpdater } from "./updates.mjs"

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const HOME = os.homedir()

// Packaged: everything sits in Contents/Resources (electron-builder.yml, extraResources).
// Unpackaged: the repository's own build output. The data is the app data folder either way
// (~/Library/Application Support/creative-space, packaged or unpackaged) — never
// data/: a second board and worker on the database `npm run up` is serving would claim its runs.
const layout = app.isPackaged
  ? {
      server: path.join(process.resourcesPath, "server"),
      agents: path.join(process.resourcesPath, "agents"),
      git: path.join(process.resourcesPath, "git"),
    }
  : {
      server: path.join(REPO, ".next", "standalone"),
      agents: path.join(REPO, "agents"),
      git: path.join(REPO, "node_modules", "dugite", "git"),
    }
const DATA = app.getPath("userData")
const DB_PATH = path.join(DATA, "data", "board.db")
const UPLOADS_DIR = path.join(DATA, "uploads")
const LOG_DIR = path.join(DATA, "logs")
// The PIDs of the board and the worker this launcher started (electron/run-file.mjs).
const RUN_FILE = path.join(DATA, "run.json")

function agentPath() {
  const nvm = path.join(HOME, ".nvm", "versions", "node")
  const nvmBins = fs.existsSync(nvm)
    ? fs
        .readdirSync(nvm)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map((version) => path.join(nvm, version, "bin"))
    : []
  const dirs = [
    path.join(layout.git, "bin"),
    path.join(HOME, ".local", "bin"),
    path.join(HOME, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(HOME, ".npm-global", "bin"),
    path.join(HOME, ".volta", "bin"),
    path.join(HOME, ".bun", "bin"),
    ...nvmBins,
    ...(process.env.PATH ?? "").split(":"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]
  return [...new Set(dirs.filter(Boolean))].filter((dir) => fs.existsSync(dir)).join(":")
}

// The children run as Node on Electron's own binary. On macOS the app's main executable shows
// up in the Dock as a second, bouncing "Creative Space" even with ELECTRON_RUN_AS_NODE, because
// it is the app's bundle executable. The Helper binary is marked LSUIElement, so a process
// started from it stays out of the Dock. Unpackaged (`npm run app`) there is no own Helper.
function nodeBinary() {
  if (process.platform !== "darwin" || !app.isPackaged) return process.execPath
  // The bundle executable's own name ("Creative Space"), not app.getName(): that one is the
  // package.json name ("creative-space"), and the Helper is named after the product.
  const product = path.basename(process.execPath)
  const helper = path.join(
    path.dirname(process.execPath),
    "..",
    "Frameworks",
    `${product} Helper.app`,
    "Contents",
    "MacOS",
    `${product} Helper`
  )
  return fs.existsSync(helper) ? helper : process.execPath
}

// The board's usual port first, so tools that talk to http://localhost:43123 keep working;
// any free port when it is taken (for example by `npm run up`).
const PREFERRED_PORT = 43123
function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once("error", () => resolve(false))
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)))
  })
}

async function boardPort() {
  boardPort.current = (await portFree(PREFERRED_PORT)) ? PREFERRED_PORT : await freePort()
  return boardPort.current
}
boardPort.current = null

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

const children = []
let quitting = false
let boardUrl = null

function appLog(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true })
    fs.appendFileSync(path.join(LOG_DIR, "app.log"), `${new Date().toISOString()} ${line}\n`)
  } catch {
    // logging is best effort
  }
}

function start(label, script, cwd, env) {
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const log = fs.openSync(path.join(LOG_DIR, `${label}.log`), "a")
  const child = spawn(nodeBinary(), [script], {
    cwd,
    env: {
      ...process.env, ...env, ELECTRON_RUN_AS_NODE: "1",
      // Empty (rather than absent) also prevents Next's dotenv loader from filling them in.
      TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "",
    },
    stdio: ["ignore", log, log],
    detached: true,
  })
  child.on("exit", (code, signal) => {
    if (quitting) return
    dialog.showErrorBox("Creative Space", `The ${label} stopped (${signal ?? code}). See ${path.join(LOG_DIR, `${label}.log`)}`)
    app.quit()
  })
  child.label = label
  child.script = script
  child.cwd = cwd
  children.push(child)
  writeRunFile()
  return child
}

// --- The run file: what to stop next time, if this launcher never gets to stop it ---------

function writeRunFile() {
  try {
    fs.writeFileSync(RUN_FILE, formatRunFile({ appPid: process.pid, port: boardPort.current, children }))
  } catch (error) {
    appLog(`run file not written: ${error.message}`)
  }
}

function removeRunFile() {
  fs.rmSync(RUN_FILE, { force: true })
}

function commandOf(pid) {
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" })
  return ps.status === 0 ? ps.stdout.trim() : ""
}

// The process's working directory; Next's server renames its argv, so this is how the board
// is recognised. lsof ships with macOS.
function cwdOf(pid) {
  const lsof = spawnSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8" })
  if (lsof.status !== 0) return ""
  const line = lsof.stdout.split("\n").find((l) => l.startsWith("n"))
  return line ? line.slice(1) : ""
}

function groupOf(pid) {
  const ps = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" })
  const pgid = Number.parseInt(ps.stdout, 10)
  return Number.isInteger(pgid) && pgid > 1 ? pgid : pid
}

// Who listens on the port (the PID), or null when nobody does.
function listenerOn(port) {
  const lsof = spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], { encoding: "utf8" })
  if (lsof.status !== 0) return null
  const line = lsof.stdout.split("\n").find((l) => l.startsWith("p"))
  const pid = line ? Number.parseInt(line.slice(1), 10) : NaN
  return Number.isInteger(pid) ? pid : null
}

async function stopGroups(pids, graceMs) {
  const groups = [...new Set(pids.map(groupOf))].map((pid) => ({ pid }))
  for (const group of [...groups].reverse()) signalGroup(group, "SIGTERM")
  const started = Date.now()
  while (groups.some((group) => signalGroup(group, 0)) && Date.now() - started < graceMs) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  for (const group of groups) signalGroup(group, "SIGKILL")
  // The listening socket closes with the process; give the kernel a moment to release the port.
  const freed = Date.now()
  while (!(await portFree(PREFERRED_PORT)) && Date.now() - freed < 2_000) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Before choosing a port: a previous launcher that died without its before-quit — kill -9, a
 * crash, the bundle replaced under it by an update — left its board and worker running, and
 * the board keeps 127.0.0.1:43123 while answering nothing. Stop what the run file names, if it
 * is still alive and still runs the script we started it with (electron/run-file.mjs), the
 * way a clean quit would: SIGTERM to the group, a few seconds, then SIGKILL.
 */
async function reapStale(graceMs = 3_000) {
  let text = ""
  try {
    text = fs.readFileSync(RUN_FILE, "utf8")
  } catch {
    return // no previous run, or it quit cleanly
  }
  const previous = parseRunFile(text)
  removeRunFile()
  if (!previous) return
  const stale = previous.children.filter(
    (child) => alive(child.pid) && stillOurs(child, { command: commandOf(child.pid), cwd: cwdOf(child.pid) })
  )
  if (stale.length === 0) return
  appLog(`stale ${stale.map((c) => `${c.label} ${c.pid}`).join(", ")} from a previous run — stopping`)
  await stopGroups(stale.map((child) => child.pid), graceMs)
}

/**
 * The run file can miss a board — lost, or written by a launcher that reaped the wrong thing —
 * so the port itself is asked too: a listener on 43123 whose working directory is this app's
 * server folder is a board of ours from some earlier run, and goes the same way. A listener
 * from anywhere else (`npm run up`) is not touched, and the app falls back to a free port.
 */
async function reapPortHolder(graceMs = 3_000) {
  if (await portFree(PREFERRED_PORT)) return
  const pid = listenerOn(PREFERRED_PORT)
  if (!pid || !holdsOurPort(layout.server, cwdOf(pid))) return
  appLog(`a board of ours from an earlier run (${pid}) holds port ${PREFERRED_PORT} — stopping`)
  await stopGroups([pid], graceMs)
}

// Each child leads its own process group, and the `claude` / `codex` a run spawns stays in the
// worker's. SIGTERM to the worker alone is not enough: it waits for the run in flight, so the
// app would close with an agent still working. Quit signals both groups, worker first, gives
// them a few seconds and then kills whatever is left.
function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal)
    return true
  } catch {
    return false // the group is gone
  }
}

let stopping = null
function stopChildren(graceMs = 5_000) {
  quitting = true
  stopping ??= (async () => {
    const order = [...children].reverse() // the worker was started last
    for (const child of order) signalGroup(child, "SIGTERM")
    const started = Date.now()
    while (order.some((child) => signalGroup(child, 0)) && Date.now() - started < graceMs) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    for (const child of order) signalGroup(child, "SIGKILL")
  })()
  return stopping
}

async function waitForBoard(url, timeoutMs = 60_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      if ((await fetch(`${url}/api/state`)).ok) return true
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

const updater = createUpdater({
  app,
  getWindow: () => BrowserWindow.getAllWindows()[0],
  onChange: () => buildMenu(),
})

// Replacing the default menu means listing the standard roles again — without the Edit menu
// copy and paste stop working in the board.
function buildMenu() {
  const found = updater.available
  const checkItem = { label: "Check for Updates…", click: () => updater.check({ manual: true }) }
  // Outside tools (a browser, curl, a script) need the port, which is not always 43123.
  const boardItems = boardUrl
    ? [
        { label: `Board running at ${boardUrl}`, enabled: false },
        { label: "Open Board in Browser", click: () => shell.openExternal(boardUrl) },
        { type: "separator" },
      ]
    : []
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        role: "appMenu",
        submenu: [
          { role: "about" },
          ...(found
            ? [{ label: `Creative Space ${found.version} is available — Download`, click: () => shell.openExternal(found.url) }]
            : []),
          checkItem,
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "File",
        submenu: [
          {
            // The menu owns ⌘, in the app, so the page hears about it as a window event.
            label: "Board Details…",
            accelerator: "CmdOrCtrl+,",
            click: () =>
              BrowserWindow.getAllWindows()[0]?.webContents
                .executeJavaScript('window.dispatchEvent(new Event("cs:board-details"))')
                .catch(() => {}),
          },
          { type: "separator" },
          { role: "close" },
        ],
      },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
      { role: "help", submenu: [...boardItems, checkItem] },
    ])
  )
}

async function launch() {
  buildMenu()
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true })
  fs.mkdirSync(UPLOADS_DIR, { recursive: true })
  await reapStale()
  await reapPortHolder()
  const port = await boardPort()
  const url = `http://127.0.0.1:${port}`
  boardUrl = url
  buildMenu()
  if (port !== PREFERRED_PORT) appLog(`port ${PREFERRED_PORT} is taken by something else — the board is at ${url}`)
  const env = {
    PATH: agentPath(),
    GIT_EXEC_PATH: path.join(layout.git, "libexec", "git-core"),
    GIT_TEMPLATE_DIR: path.join(layout.git, "share", "git-core", "templates"),
    CS_APP: "1",
    CS_APP_DATA_DIR: DATA,
    CS_DB_PATH: DB_PATH,
    CS_UPLOADS_DIR: UPLOADS_DIR,
  }

  start("board", path.join(layout.server, "server.js"), layout.server, {
    ...env,
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    NODE_ENV: "production",
  })
  // Unpackaged runs (`npm run electron`) would show Electron's own Dock icon; the packaged
  // app gets electron/icon.png through electron-builder.
  if (!app.isPackaged && process.platform === "darwin") app.dock?.setIcon(path.join(REPO, "electron", "icon.png"))
  // On an unusual port the title says so; the page's own <title> must not overwrite it.
  const title = port === PREFERRED_PORT ? "Creative Space" : `Creative Space — 127.0.0.1:${port}`
  const window = new BrowserWindow({ width: 1440, height: 900, title, show: false })
  window.on("page-title-updated", (event) => {
    if (port !== PREFERRED_PORT) event.preventDefault()
  })
  // Links out of the board (a card's URL, docs) open in the browser, not in the app's window.
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target)
    return { action: "deny" }
  })
  if (!(await waitForBoard(url))) {
    dialog.showErrorBox("Creative Space", `The board did not start. See ${path.join(LOG_DIR, "board.log")}`)
    app.quit()
    return
  }
  start("worker", path.join(layout.agents, "worker.mjs"), HOME, {
    ...env,
    CS_API: url,
    CS_AGENT_MODE: process.env.CS_AGENT_MODE ?? "live",
  })
  await window.loadURL(url)
  window.show()
  updater.start() // the update dialog needs a visible window to attach to
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on("second-instance", () => BrowserWindow.getAllWindows()[0]?.focus())
  app.on("window-all-closed", () => app.quit())
  app.on("before-quit", (event) => {
    event.preventDefault()
    stopChildren().then(() => {
      removeRunFile()
      app.exit()
    })
  })
  // Ctrl-C under `npm run app`: the children are in their own groups, so only Electron gets it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => app.quit())
  app.whenReady().then(launch)
}
