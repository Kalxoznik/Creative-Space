// The run file the Mac app keeps for its board and worker PIDs (electron/run-file.mjs): what
// the next launch may stop, and what it must leave alone.
import assert from "node:assert/strict"
import { test } from "node:test"
import { formatRunFile, parseRunFile, stillOurs } from "../electron/run-file.mjs"

const SERVER = "/Applications/Creative Space.app/Contents/Resources/server/server.js"
const WORKER = "/Applications/Creative Space.app/Contents/Resources/agents/worker.mjs"

test("formatRunFile → parseRunFile round-trips the port and the children", () => {
  const text = formatRunFile({
    appPid: 100,
    port: 43123,
    children: [
      { label: "board", pid: 101, script: SERVER, extra: "ignored" },
      { label: "worker", pid: 102, script: WORKER },
    ],
  })
  const parsed = parseRunFile(text)
  assert.equal(parsed.port, 43123)
  assert.deepEqual(parsed.children, [
    { label: "board", pid: 101, script: SERVER },
    { label: "worker", pid: 102, script: WORKER },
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
  assert.deepEqual(parsed.children, [{ pid: 9, script: SERVER }])
  assert.equal(parsed.port, null)
})

test("stillOurs: the PID must still run the script we started — a reused PID or npm run up is not ours", () => {
  const board = { label: "board", pid: 101, script: SERVER }
  assert.equal(stillOurs(board, `/Applications/Creative Space.app/Contents/Frameworks/Creative Space Helper.app/Contents/MacOS/Creative Space Helper ${SERVER}`), true)
  assert.equal(stillOurs(board, "node /Users/max/Documents/Creative-Space/node_modules/next/dist/bin/next dev --port 43123 --hostname 127.0.0.1"), false)
  assert.equal(stillOurs(board, "/usr/sbin/cupsd -l"), false)
  assert.equal(stillOurs(board, ""), false)
  // the unpackaged app (`npm run app`) runs the repository's own build output
  const dev = { label: "board", pid: 101, script: "/Users/max/Documents/Creative-Space/.next/standalone/server.js" }
  assert.equal(stillOurs(dev, `/Users/max/Documents/Creative-Space/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron ${dev.script}`), true)
})
