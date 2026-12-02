// A card that waits for another card is never worked on while it waits, and stops waiting by
// itself when the blocker closes (`isBlocked`, `enqueueRun`, `releaseBlocker` in
// src/server/store.ts).
//
// Seen on Motion Lab, 30 Nov: ML-624 was dragged into In progress by a mention three times while
// it waited for ML-618, each run ending empty; the Architect reported "the board keeps starting
// this card". ML-632's run went on for a quarter of an hour after the Architect parked the card
// in Ready. And the "waits for" edges stayed on cards whose blockers were long merged — the owner
// cleared them by hand ten times that day. Split cards landed in Backlog and were moved to Ready
// by hand, one by one, when their turn came.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, it } from "node:test"

const BOARD = "creative-space"
let store
let dir

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-blockers-"))
  process.env.CS_DB_PATH = path.join(dir, "board.db")
  store = await import("../src/server/store.ts")
})

after(() => fs.rmSync(dir, { recursive: true, force: true }))

const roleOf = (taskId) => {
  const task = store.getTask(taskId)
  return store.getState().boards.find((b) => b.id === task.boardId).columns.find((c) => c.id === task.columnId).role
}
const runs = (taskId, status = null) =>
  store.listRuns(taskId).filter((run) => status == null || run.status === status).map((run) => `${run.agentId}/${run.trigger}`)
const systemLines = (taskId) => store.listMessages(taskId).filter((m) => m.kind === "system").map((m) => m.text)

function card(title, { column = "backlog", assigneeIds = ["coder"] } = {}) {
  return store.createTask({ boardId: BOARD, columnId: `${BOARD}:${column}`, title, assigneeIds }).id
}

function closeOut(...ids) {
  for (const taskId of ids) {
    for (const run of store.listRuns(taskId)) {
      if (run.status === "queued") store.cancelRun(run.id)
      else if (run.status === "running") store.finishRun(run.id, { status: "done" })
    }
    store.updateTask(taskId, { archived: true })
  }
}

describe("a blocked card gets no coder run", () => {
  it("not from a drag into In progress — the chat says what it waits for", () => {
    const blocker = card("The blocker")
    const waiting = card("Waits for the blocker")
    store.updateTask(waiting, { blockedBy: [blocker] })
    store.updateTask(waiting, { columnRole: "in_progress" })
    assert.deepEqual(runs(waiting), [])
    assert.ok(systemLines(waiting).some((t) => /waits for “The blocker” — Coder \(Claude\) starts on it when they are done/.test(t)), systemLines(waiting))
    closeOut(waiting, blocker)
  })

  it("not from a mention — and the mention does not drag it into In progress either", () => {
    const blocker = card("Blocker of the mentioned")
    const waiting = card("Mentioned while waiting")
    store.updateTask(waiting, { blockedBy: [blocker] })
    store.updateTask(waiting, { columnRole: "ready" })
    store.addMessage({ taskId: waiting, authorId: "architect", text: "@coder start when you can" })
    assert.deepEqual(runs(waiting).filter((r) => r.startsWith("coder/")), [])
    assert.equal(roleOf(waiting), "ready")
    closeOut(waiting, blocker)
  })

  it("a run queued before the blocker was set waits at the claim, and the badge says so", () => {
    const blocker = card("Late blocker")
    const waiting = card("Run queued first", { assigneeIds: ["architect"] })
    store.updateTask(waiting, { columnRole: "ready" })
    store.addMessage({ taskId: waiting, authorId: "architect", text: "@coder go" })
    assert.equal(runs(waiting, "queued").filter((r) => r.startsWith("coder/")).length, 1)
    store.updateTask(waiting, { blockedBy: [blocker] })
    assert.equal(store.claimRun("coder"), null, "the coder does not get the run")
    // The header counts it among the held coder runs (`runWaitReason` says what it waits for).
    assert.equal(store.getState().boards.find((b) => b.id === BOARD).codersWaiting, 1)
    closeOut(waiting, blocker)
  })
})

describe("when the blocker closes", () => {
  it("the edge goes, the chat says so, and a dependent waiting in In progress gets its run", () => {
    const blocker = card("Blocker that gets done")
    const waiting = card("Waiting in In progress")
    store.updateTask(waiting, { blockedBy: [blocker] })
    store.updateTask(waiting, { columnRole: "in_progress" })
    assert.deepEqual(runs(waiting), [])
    store.updateTask(blocker, { columnRole: "done" })
    assert.deepEqual(store.getTask(waiting).blockedBy, [])
    assert.ok(systemLines(waiting).some((t) => /“Blocker that gets done” is done — this card no longer waits for it/.test(t)))
    assert.deepEqual(runs(waiting, "queued"), ["coder/column:in_progress"])
    closeOut(waiting, blocker)
  })

  it("a dependent in Ready is pulled by the queue", () => {
    const blocker = card("Blocker of a Ready card")
    const waiting = card("Waiting in Ready")
    store.updateTask(waiting, { blockedBy: [blocker] })
    store.updateTask(waiting, { columnRole: "ready" })
    assert.equal(roleOf(waiting), "ready", "blocked, so the queue leaves it")
    store.updateTask(blocker, { columnRole: "done" })
    assert.equal(roleOf(waiting), "in_progress")
    assert.deepEqual(store.getTask(waiting).blockedBy, [])
    closeOut(waiting, blocker)
  })

  it("an archived blocker frees its dependents too; two blockers free one at a time", () => {
    const first = card("First blocker")
    const second = card("Second blocker")
    const waiting = card("Waits for two")
    store.updateTask(waiting, { blockedBy: [first, second] })
    store.updateTask(waiting, { columnRole: "in_progress" })
    store.updateTask(first, { archived: true })
    assert.deepEqual(store.getTask(waiting).blockedBy, [second])
    assert.ok(systemLines(waiting).some((t) => /“First blocker” was archived — this card no longer waits for it. It still waits for “Second blocker”/.test(t)))
    assert.deepEqual(runs(waiting), [], "still blocked — no run yet")
    store.updateTask(second, { columnRole: "done" })
    assert.deepEqual(store.getTask(waiting).blockedBy, [])
    assert.deepEqual(runs(waiting, "queued"), ["coder/column:in_progress"])
    closeOut(waiting, second)
  })
})

describe("a move out of In progress stops the coder's run", () => {
  it("to Ready or Backlog: the run is asked to stop, and the chat says who moved the card", () => {
    const taskId = card("Parked while running")
    store.updateTask(taskId, { columnRole: "in_progress" })
    const claimed = store.claimRun("coder")
    assert.equal(claimed?.task.id, taskId)
    store.updateTask(taskId, { columnRole: "ready", actorId: "architect" })
    assert.equal(store.getRun(claimed.run.id).cancelRequested, true)
    assert.ok(systemLines(taskId).some((t) => /^Architect \(Claude\) moved the card to Ready while Coder \(Claude\) was working on it — the run is stopped/.test(t)), systemLines(taskId))
    closeOut(taskId)
  })

  it("a coder's hand-off from Ready brings the card into In progress and queues the review", () => {
    const taskId = card("Handed off from Ready")
    store.updateTask(taskId, { columnRole: "in_progress" })
    const claimed = store.claimRun("coder")
    assert.equal(claimed?.task.id, taskId)
    // The owner drags it back to Ready by hand; the run (asked to stop) still reaches its hand-off.
    store.updateTask(taskId, { columnRole: "ready" })
    store.updateTask(taskId, { columnRole: "review", actorId: "coder" })
    assert.equal(roleOf(taskId), "in_progress")
    assert.ok(runs(taskId, "queued").includes("architect/review"), runs(taskId))
    assert.ok(systemLines(taskId).some((t) => /came into In progress with Coder \(Claude\)'s hand-off/.test(t)))
    closeOut(taskId)
  })
})

describe("the Architect's split", () => {
  const split = (sourceId, extra = {}) =>
    store.createAgentTasks(sourceId, {
      actorId: "architect",
      cards: [
        { title: "Part one", description: "…", assignee: "coder" },
        { title: "Part two", description: "…", assignee: "coder" },
      ],
      ...extra,
    }).tasks

  it("of a card in In progress goes to Ready, one after another", () => {
    const source = card("Big card at work", { assigneeIds: ["architect", "coder"] })
    store.updateTask(source, { columnRole: "in_progress" })
    const parts = split(source)
    // One card at a time: the source holds the queue, so the first part waits in Ready for now.
    assert.deepEqual(parts.map((t) => roleOf(t.id)), ["ready", "ready"])
    assert.deepEqual(store.getTask(parts[1].id).blockedBy, [parts[0].id])
    assert.deepEqual(store.getTask(parts[0].id).blockedBy, [])
    closeOut(source, ...parts.map((t) => t.id))
  })

  it("of a Backlog card stays in Backlog; \"column\": \"backlog\" holds the parts of a working card there", () => {
    const parked = card("Big card in Backlog", { assigneeIds: ["architect"] })
    const parts = split(parked)
    assert.deepEqual(parts.map((t) => roleOf(t.id)), ["backlog", "backlog"])
    const working = card("Working card, parts held", { assigneeIds: ["architect", "coder"] })
    store.updateTask(working, { columnRole: "in_progress" })
    const held = split(working, { column: "backlog" })
    assert.deepEqual(held.map((t) => roleOf(t.id)), ["backlog", "backlog"])
    closeOut(parked, working, ...parts.map((t) => t.id), ...held.map((t) => t.id))
  })
})
