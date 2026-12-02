// Review is still the agents' column, and the Architect's verdict counts on every run.
//
// Seen on Motion Lab, 30 Nov: the Architect wrote "closing the card" on a run a human had woken
// (a mention, a nudge) and the card sat in Review / In progress until somebody moved it by hand —
// the verdict used to count only on the review run a coder's hand-off queued (`updateTask` in
// src/server/store.ts). And in Review nothing woke anybody: the Architect's "@coder, please fix"
// started no run (`triggerMentions` took Review for finished), a coder's hand-off there queued no
// review, and a drag into Review cancelled the review that was waiting.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, beforeEach, describe, it } from "node:test"

const BOARD = "creative-space"
let store
let dir

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-review-closes-"))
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

/** A card in In progress whose coder run has been claimed and finished. */
function cardAtWork(title) {
  const taskId = store.createTask({ boardId: BOARD, columnId: `${BOARD}:backlog`, title, assigneeIds: ["coder"] }).id
  store.updateTask(taskId, { columnRole: "in_progress" })
  const claimed = store.claimRun("coder")
  assert.equal(claimed?.task.id, taskId)
  store.finishRun(claimed.run.id, { status: "done" })
  cancelQueued(taskId)
  return taskId
}

function cancelQueued(taskId, match = () => true) {
  for (const run of store.listRuns(taskId)) if (run.status === "queued" && match(run)) store.cancelRun(run.id)
}

/** The Architect woken by somebody's message, its run claimed and left running. */
function architectWokenBy(taskId, text, authorId = undefined) {
  store.addMessage({ taskId, authorId, text })
  const claimed = store.claimRun("architect")
  assert.equal(claimed?.task.id, taskId, "the Architect's run is on this card")
  return claimed.run
}

function closeOut(taskId) {
  for (const run of store.listRuns(taskId)) {
    if (run.status === "queued") store.cancelRun(run.id)
    else if (run.status === "running") store.finishRun(run.id, { status: "done" })
  }
  store.updateTask(taskId, { archived: true })
}

describe("Autopilot: the Architect's approval closes the card on whichever run it comes", () => {
  beforeEach(() => store.updateBoard(BOARD, { autopilot: true }))

  it("on the review of a hand-off, as before", () => {
    const taskId = cardAtWork("Hand-off reviewed")
    store.updateTask(taskId, { columnRole: "review", actorId: "coder" })
    assert.equal(roleOf(taskId), "in_progress", "a hand-off does not move the card")
    const review = store.claimRun("architect")
    assert.equal(review?.run.trigger, "review")
    store.updateTask(taskId, { columnRole: "review", actorId: "architect" })
    assert.equal(roleOf(taskId), "done")
    assert.ok(systemLines(taskId).some((t) => /Autopilot is on/.test(t)))
    closeOut(taskId)
  })

  it("on a mention run — the owner nudged the Architect on a card in In progress", () => {
    const taskId = cardAtWork("Nudged in In progress")
    const run = architectWokenBy(taskId, "@architect is this done? please close it")
    assert.match(run.trigger, /^mention:/)
    store.updateTask(taskId, { columnRole: "review", actorId: "architect" })
    assert.equal(roleOf(taskId), "done", "the approval closed the card")
    closeOut(taskId)
  })

  it("on a mention run on a card already in Review, with \"move\": \"done\" too", () => {
    const taskId = cardAtWork("Already in Review")
    store.updateTask(taskId, { columnRole: "review" })
    cancelQueued(taskId)
    const run = architectWokenBy(taskId, "@architect looks good to me, your call")
    assert.match(run.trigger, /^mention:/)
    store.updateTask(taskId, { columnRole: "done", actorId: "architect" })
    assert.equal(roleOf(taskId), "done")
    closeOut(taskId)
  })

  it("on a reply run — the coder answered the Architect's question", () => {
    const taskId = cardAtWork("Reply run")
    // The Architect, woken by the owner, asks the coder; the coder's answer wakes it with `reply:`.
    const asking = architectWokenBy(taskId, "@architect check this one")
    store.addMessage({ taskId, authorId: "architect", text: "@coder which of the two shapes did you keep?" })
    store.finishRun(asking.id, { status: "done" })
    const answering = store.claimRun("coder")
    assert.equal(answering?.task.id, taskId, "the coder is woken by the question")
    store.addMessage({ taskId, authorId: "coder", text: "The second one, as the card says." })
    store.finishRun(answering.run.id, { status: "done" })
    const reply = store.claimRun("architect")
    assert.match(reply?.run.trigger ?? "", /^reply:/)
    store.updateTask(taskId, { columnRole: "review", actorId: "architect" })
    assert.equal(roleOf(taskId), "done")
    closeOut(taskId)
  })
})

describe("Autopilot off: the Architect's verdict stops in Review", () => {
  beforeEach(() => store.updateBoard(BOARD, { autopilot: false }))

  it("\"to Review\" on a mention run puts the card in Review, \"to Done\" too — only the owner closes", () => {
    const taskId = cardAtWork("No autopilot")
    architectWokenBy(taskId, "@architect close it if it is fine")
    store.updateTask(taskId, { columnRole: "done", actorId: "architect" })
    assert.equal(roleOf(taskId), "review", "the Architect's Done became Review")
    closeOut(taskId)
  })

  it("\"to Done\" on the owner's untagged message closes it, as before", () => {
    const taskId = cardAtWork("Owner asks")
    const run = architectWokenBy(taskId, "Close this one please.")
    assert.match(run.trigger, /^owner:/)
    store.updateTask(taskId, { columnRole: "done", actorId: "architect" })
    assert.equal(roleOf(taskId), "done")
    closeOut(taskId)
  })
})

describe("Review is still open for the agents", () => {
  beforeEach(() => store.updateBoard(BOARD, { autopilot: true }))

  it("the Architect's \"@coder, please fix\" in Review wakes the coder", () => {
    const taskId = cardAtWork("Sent back in Review")
    store.updateTask(taskId, { columnRole: "review" })
    cancelQueued(taskId)
    const run = architectWokenBy(taskId, "@architect have a look")
    store.addMessage({ taskId, authorId: "architect", text: "@coder the hover does not replay — please fix." })
    store.finishRun(run.id, { status: "done" })
    assert.ok(runs(taskId, "queued").includes("coder/mention:" + store.listMessages(taskId).at(-1).id), runs(taskId))
    closeOut(taskId)
  })

  it("but not in Done: a handle on a closed card is talk about it", () => {
    const taskId = cardAtWork("Closed card")
    store.updateTask(taskId, { columnRole: "done" })
    cancelQueued(taskId)
    store.addMessage({ taskId, authorId: "architect", text: "@coder thanks, good work." })
    assert.deepEqual(runs(taskId, "queued"), [])
    closeOut(taskId)
  })

  it("a coder's hand-off from Review queues the Architect's review, and the approval closes it", () => {
    const taskId = cardAtWork("Hand-off in Review")
    store.updateTask(taskId, { columnRole: "review" })
    cancelQueued(taskId)
    store.updateTask(taskId, { columnRole: "review", actorId: "coder" })
    assert.equal(roleOf(taskId), "review")
    assert.deepEqual(runs(taskId, "queued"), ["architect/review"])
    assert.ok(systemLines(taskId).some((t) => /finished the work — .* reviews it here/.test(t)))
    const review = store.claimRun("architect")
    assert.equal(review?.task.id, taskId)
    store.updateTask(taskId, { columnRole: "review", actorId: "architect" })
    assert.equal(roleOf(taskId), "done")
    closeOut(taskId)
  })

  it("a drag into Review keeps the review that was already waiting — and queues one when none was", () => {
    const taskId = cardAtWork("Dragged to Review")
    store.updateTask(taskId, { columnRole: "review", actorId: "coder" })
    assert.deepEqual(runs(taskId, "queued"), ["architect/review"])
    store.updateTask(taskId, { columnRole: "review" })
    assert.deepEqual(runs(taskId, "queued"), ["architect/review"], "one review, not none and not two")

    const other = cardAtWork("Dragged to Review, no hand-off")
    store.updateTask(other, { columnRole: "review" })
    assert.deepEqual(runs(other, "queued"), ["architect/review"])
    assert.ok(systemLines(other).some((t) => /reviews it here/.test(t)))
    closeOut(taskId)
    closeOut(other)
  })
})
