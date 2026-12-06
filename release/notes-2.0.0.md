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

Apple silicon only, unsigned — on first launch use System Settings → Privacy & Security → Open Anyway. Full notes in CHANGELOG.md.
