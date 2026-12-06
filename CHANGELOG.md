# Changelog

## 2.0.2 — 2026-12-07

- **The red dot clears once you have looked** — a board's tile shows the red dot only for cards
  waiting for you that you have not opened since they asked; opening the card's panel clears it,
  and the same card asking again brings it back. Remembered per browser. The green "agent at
  work" dot sits at the row's right edge, 8 px in like the tile on the left, and the ⋮ menu
  takes its place under the pointer.
- **No orphaned board after a crash or an update** — the Mac app writes the PIDs of its board
  and worker to `run.json` in its data folder and removes it on a clean quit. A launcher that
  dies without quitting (kill -9, a crash, the bundle replaced under it while it ran) used to
  leave a board holding 127.0.0.1:43123 that answered nothing and ignored SIGTERM, so the next
  app took a random port and `npm run up` failed with EADDRINUSE. Now the next launch stops what
  the file names — only if the process is alive and still the one the app started (the worker by
  its command line, the board by its working directory, since Next renames its process), never
  a `npm run up` or a reused PID — and also a board of ours that holds 43123 unlisted (a lost
  file, a launcher from before the file existed), and takes 43123 back. When the port is not
  43123 after all,
  the window title says so, and *Help* shows "Board running at http://127.0.0.1:<port>" with
  *Open Board in Browser* next to it.

## 2.0.1 — 2026-12-06

- **Review against the mock-ups** — cards lose their hairline in both themes (they are a step
  lighter than the column already) and show nothing under the pointer; the selected card's accent
  ring is back (a no-op class had been overriding it), drawn 2 px inside the edge so the column
  cannot clip it; a dragged card floats on its shadow alone; the task panel is 340 px wide, as
  drawn; the pencil on an agent's row is always visible, not only on hover. The dark window is
  the flat graphite of the mock-up — no glow, and the frosted columns no longer tint it blue — so
  every dark surface now samples to the Figma variable it is bound to. The sidebar has no edge
  lines; the small icon buttons (⋮, +, ×) light up as rounded squares, not circles.

## 2.0.0 — 2026-12-06

The board's look is new, and the agents' rules from the unreleased 0.2.3 ship with it.

- **A new look** — the board is restyled after the owner's reference: a cool grey-blue window,
  white rounded cards with no shadow and no hard border (a hairline; shadows only under the
  card being dragged, the task panel and the menus), frosted-glass lists and a floating
  task panel, the system font (SF Pro on a Mac), one near-black accent for buttons and the
  selection, green for what is live (an agent running, the worker online), amber only for a card
  that waits for a person, red for failures. The sidebar shows *Agents · N live* and a green dot on
  a board where an agent works; the header shows the board as a tile with its name; the Agents
  page opens with Worker and Memory cards and lists the agents with a live dot and the card each
  one is on. Every screen follows: the task panel and its chat, the create / edit dialogs, Board
  details, Settings, the first-launch welcome, menus and the archive. The icons are Lucide's
  (one line weight, `currentColor`), keyed by the paths boards store, so an old database keeps
  its board icons. The Archive in the sidebar opens as a tree: a trunk drops from its icon and a
  branch reaches into each archive and each archived board.
- **A dark theme** — the same surfaces in graphite: cards a step lighter than the window, the
  accent turns white, status colours brightened a notch so they read on dark. It follows the Mac's
  appearance by default; the Settings menu's last row switches it (the choice is kept in
  the browser's storage and applied before the first paint, so a pinned theme never flashes the
  other one). Every colour in the UI is a token with a light and a dark value, so the two themes
  cannot drift apart.
- **A red dot on the board's tile** — in the sidebar, a board whose cards wait for a person (a
  question from an agent, a decision) wears a red dot on its tile's corner, the count in its
  tooltip; it goes as you answer them.
- **The Mac app's own icon** — "CS" on a graphite tile in the Dock, instead of Electron's atom.
- **Settings is a menu, not a window** — the sidebar's Settings row opens a menu above itself:
  your name and handle, *Profile…* and *Notifications…* (each opens its dialog), and one row that
  offers the other theme — *Dark theme* on a light screen, *Light theme* on a dark one — and
  switches at once. The Workspace tab, whose only field was never saved, is gone.

The agents (from 0.2.3, which was never released on its own):

- **The Architect's approval closes the card on whichever run it comes** — with Autopilot on, "to
  Review" or "to Done" from the board's Architect takes a card in In progress or Review to Done,
  whether the Architect was woken by the coder's hand-off, a mention, the owner's nudge or a reply.
  It used to count only on the hand-off's own review run; on any other the card sat until a human
  moved it. An approval that is not that review runs the board's check first (failed: the card
  stays, the output is in the chat). Autopilot off: "to Done" stops in Review unless the owner
  asked for Done.
- **Done commits what is uncommitted** — when a card's worktree is landed, whatever is still
  uncommitted in it is committed on its branch first, as the board, and the chat says what (never
  again "merged, nothing new" with the fix still in the folder). A commit git refuses stops the
  landing with the reason.
- **Review is still the agents' column** — the Architect's "`@coder`, please fix" in Review wakes
  the coder; a coder's hand-off from Review (or from Ready / Backlog, where a hand drag left it)
  queues the review and brings the card into In progress; a drag into Review keeps the review that
  was waiting, and asks the Architect for one when none was. Only Done is closed to agents.
- **Dependencies hold** — a card that waits for another gets no coder run from anything (a
  dispatch, a mention, a drag into In progress; a run queued earlier waits at the claim, with the
  reason on the badge). When the blocker is done or archived its "waits for" edges go by
  themselves, each dependent says so, and one waiting in In progress gets its run. A move out of
  In progress to Ready or Backlog stops the coder's run in flight.
- **A split keeps its parts in the queue** — the Architect's cards made from a card in Ready or In
  progress go to Ready, one after another (`"column": "backlog"` holds them for the owner); parts
  of a Backlog card stay in Backlog as before.
- **Main comes into the worktree before every coder run** — a worktree that already exists gets
  the main branch merged in by the board, outside the agent's sandbox (a Codex coder cannot write
  to `.git`); a clean merge is committed and noted in the chat, a conflicting one is left in
  progress with the files named in the agent's instructions, and a merge git refuses (uncommitted
  edits in the way) is skipped with a line in the run log.

## 0.2.2 — 2026-11-29

- **A run's processes die with the run** — each agent CLI now leads its own process group and a
  timeout, Stop or the app quitting kills the whole group: the agent's tests, a server it
  started, a test worker left hanging. A CLI that exits leaving something behind is swept, and a
  leftover holding the run's output is killed after a short grace instead of stalling the run.
  Before, only the CLI itself was killed and whatever it had spawned stayed alive — for days.
- **Memory on the Agents page** — the worker reports what it and everything it started weigh
  (*memory 1.3 GB (7 processes)*); above 8 GB the line asks for a restart when no card is in
  work, and orphaned agent-like processes on the machine are counted with their size.

## 0.2.1 — 2026-11-25

- **Up to six coders at once** — *Max coders at once* (Board details) goes to 6, not 3. Existing
  boards keep their value. New: a machine-wide cap, `CS_MAX_CODERS` (default 6), on coder runs
  across all boards, so several boards at their maximum cannot start dozens of processes.
- **Design briefs** — a card whose title starts with `[Design]` is the designer's and the
  owner's: the board wakes no agent on it (no dispatch, no column trigger, no review, not the
  owner's untagged message), the Architect does not see it in the queue it sorts, coders step
  over it. An explicit @mention in its chat still reaches the agent named.
- **A mentioned coder works in a worktree too** — with Parallel work on, a coder's run claimed
  on a card still in Backlog or Ready takes the card to In progress first, so it gets its own
  worktree instead of the board's checkout (a checkout run holds every other coder's run until
  it ends). A queued coder run now says on its card what holds it, and the header's *Coders*
  badge counts held runs (*· 2 waiting*).

## 0.2.0 — 2026-11-04

- **Mac app** — Creative Space ships as a normal macOS app (unsigned arm64 DMG). The board and the
  agent worker run hidden inside it: no terminal, no localhost to open, no Node to install. Data
  lives in `~/Library/Application Support/creative-space`. Git is bundled, so a Mac without the
  developer tools works too. Claude Code and Codex are found in the usual install places.
- **Update check** — the app looks for a newer GitHub Release and offers the download
  (Help → Check for updates…).
- **Parallel work** — optional per board: each card gets its own git worktree and branch, up to
  *Max coders at once* coders run at the same time, the Architect decides what runs in parallel
  and what waits, a merge conflict goes back to the card's coder, stale worktrees are swept.
- **Cost-aware routing** — coders have a tier (Fast / Standard / Strong) with a model and an
  effort; the Architect sizes every card S / M / L and gives it to the cheapest tier that can do it,
  with the reason in the chat. A card that fails the check after its retry goes one tier up, once.
- **The Architect supervises** — a failed run, a timeout, a stopped loop or a failed check wakes
  the Architect, who hints and retries, reassigns or splits the card, or asks the owner; at most two
  interventions per card. *Autopilot* (off by default) lets it move approved cards to Done.
- **Loop detection** — the same call, the same failing command or long stretches without progress
  stop a run with a plain message; agent ping-pong on a card pauses it for the owner. The low turn
  limit is gone.
- **One Architect per board**, **next card after the Architect's approval**, a scrollable
  New board dialog with collapsible sections, and many smaller fixes.
- **Telegram** is off in the Mac app until you enter your own bot in Workspace settings.

## 0.1.0 — 2026-10-13

The first public release.

- **A local kanban board** — Backlog, Ready, In progress, Review, Done; drag and drop, renamable
  columns, several boards, all stored in one SQLite file on your machine. No accounts, no cloud.
- **Agents on the CLIs you already have** — each agent runs on Claude Code or the Codex CLI with
  its own model, effort level, turn limit and extra instructions. No API keys: runs spend quota on
  your own subscription.
- **An Architect and any number of coders** — the Architect plans, dispatches and reviews and is
  read-only by construction; coders implement cards in your repository, one coder run at a time
  per repository.
- **Dispatch by the Architect** — a card entering Ready is assigned to the coder that fits it, put
  in order and chained after the cards it depends on. *Architect: off* runs a board without one.
- **One card at a time** — on by default: the next Ready card starts after the current one is Done.
- **Check before Review, commit by the board** — a board's check command runs when a coder hands a
  card off; only when it passes does the board commit the paths that run changed. Agents never
  commit, push or rewrite history.
- **Card chat with @mentions and images** — `@handle` wakes that agent; pasted images reach the
  agents as files; a guard pauses agent-to-agent threads until a human writes.
- **Asking the owner** — an agent can stop on a question, a paid call, a write to the corpus or a
  deploy; the card waits with a *Needs owner* badge until you answer.
- **Archive** — Done cards can be archived and restored from the sidebar.
- **Notifications** — macOS notifications and, with a bot token in `.env`, Telegram: a card in
  Review, a card waiting for you, a failed run or check. Replies to the bot land in the card's chat.
- **Stub mode** — `CS_AGENT_MODE=stub` runs the whole loop with canned agents and no model calls.
- **Project docs template** — `templates/project-docs/` gives a project the `AGENTS.md` and `docs/`
  files the agents read before every run.
