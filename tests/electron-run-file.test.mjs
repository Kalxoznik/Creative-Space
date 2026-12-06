// The run file the Mac app keeps for its board and worker PIDs (electron/run-file.mjs): what
// the next launch may stop, and what it must leave alone.
import assert from "node:assert/strict"
import { test } from "node:test"
import { formatRunFile, holdsOurPort, parseRunFile, stillOurs } from "../electron/run-file.mjs"

const SERVER_DIR = "/Applications/Creative Space.app/Contents/Resources/server"
const SERVER = `${SERVER_DIR}/server.js`
const WORKER = "/Applications/Creative Space.app/Contents/Resources/agents/worker.mjs"

test("formatRunFile → parseRunFile round-trips the port and the children", () => {
  const text = formatRunFile({
    appPid: 100,
    port: 43123,
    children: [
      { label: "board", pid: 101, script: SERVER, cwd: SERVER_DIR, extra: "ignored" },
      { label: "worker", pid: 102, script: WORKER },
    ],
  })
  const parsed = parseRunFile(text)
  assert.equal(parsed.port, 43123)
  assert.deepEqual(parsed.children, [
    { label: "board", pid: 101, script: SERVER, cwd: SERVER_DIR },
    { label: "worker", pid: 102, script: WORKER, cwd: null },
  ])
  assert.ok(JSON.parse(text).written, "the file says when it was written")
})

test("parseRunFile rejects garbage, a missing list and entries without a PID or a script", () => {
  assert.equal(parseRunFile(""), null)
  assert.equal(parseRunFile("not json"), null)
  assert.equal(parseRunFile("{}"), null)
  assert.equal(parseRunFile('{"children": "x"}'), null)
  const parsed = parseRunFile(
    JSON.stringify({ children: [{ pid: 0, script: SERVER }, { pid: 5, script: "" }, { pid: "7", script: SERVER }, { pid: 9, script: SERVER }] })
  )
  assert.deepEqual(parsed.children, [{ pid: 9, script: SERVER, cwd: null }])
  assert.equal(parsed.port, null)
})

test("stillOurs: the PID must still run the script we started, or sit in its folder — a reused PID or npm run up is not ours", () => {
  const worker = { label: "worker", pid: 102, script: WORKER, cwd: "/Users/max" }
  assert.equal(stillOurs(worker, { command: `/Applications/Creative Space.app/Contents/Frameworks/Creative Space Helper.app/Contents/MacOS/Creative Space Helper ${WORKER}`, cwd: "/Users/max" }), true)
  assert.equal(stillOurs(worker, { command: "/usr/sbin/cupsd -l", cwd: "/" }), false)
  assert.equal(stillOurs(worker, {}), false)
  // the board renames itself ("next-server (v16.3.4)"), so only its working directory tells
  const board = { label: "board", pid: 101, script: SERVER, cwd: SERVER_DIR }
  assert.equal(stillOurs(board, { command: "next-server (v16.3.4)", cwd: SERVER_DIR }), true)
  assert.equal(stillOurs(board, { command: "next-server (v16.3.4)", cwd: `${SERVER_DIR} (deleted)` }), true, "an update removed the folder under it")
  assert.equal(stillOurs(board, { command: "next-server (v16.3.4)", cwd: "/Users/max/Documents/Creative-Space" }), false, "npm run up")
  assert.equal(stillOurs(board, { command: "node /Users/max/Documents/Creative-Space/node_modules/next/dist/bin/next dev --port 43123 --hostname 127.0.0.1", cwd: "/Users/max/Documents/Creative-Space" }), false)
  // the unpackaged app (`npm run app`) runs the repository's own build output
  const dev = { label: "board", pid: 101, script: "/Users/max/Documents/Creative-Space/.next/standalone/server.js", cwd: "/Users/max/Documents/Creative-Space/.next/standalone" }
  assert.equal(stillOurs(dev, { command: "next-server (v16.3.4)", cwd: dev.cwd }), true)
  assert.equal(stillOurs(dev, { command: "next-server (v16.3.4)", cwd: "/Users/max/Documents/Creative-Space" }), false)
})

test("holdsOurPort: the listener on 43123 is ours only from the app's own server folder", () => {
  assert.equal(holdsOurPort(SERVER_DIR, SERVER_DIR), true)
  assert.equal(holdsOurPort(SERVER_DIR, `${SERVER_DIR} (deleted)`), true)
  assert.equal(holdsOurPort(SERVER_DIR, "/Users/max/Documents/Creative-Space"), false)
  assert.equal(holdsOurPort(SERVER_DIR, ""), false)
  assert.equal(holdsOurPort("", SERVER_DIR), false)
})
