"use client"

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { ClipboardEvent, ReactNode } from "react"
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  closestCorners,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core"
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import {
  Archive,
  ArrowLeft,
  ArrowUp,
  Bell,
  Bot,
  Calendar,
  ChevronDown,
  CircleUser,
  LayoutGrid,
  MessageCircle,
  Moon,
  Paperclip,
  Pencil,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  SquareKanban,
  Sun,
  Trash2,
  type LucideIcon,
} from "lucide-react"
import { IMAGE_RE, joinImages, splitImages } from "@/lib/attachments"
import { AVATAR_STYLES } from "@/lib/kanban-data"
import { api } from "@/lib/api"
import type { AgentInput, TelegramSettings } from "@/lib/api"
import { AGENT_EFFORTS, AGENT_TIERS, AVATAR_TONES, MAX_SUPERVISIONS, RUN_TIMEOUT_MINUTES, WORKER_MEMORY_WARN_MB } from "@/lib/types"
import type {
  AgentEffort,
  AgentTier,
  AgentEngine,
  AgentRole,
  AvatarTone,
  Board,
  BoardState,
  CardSize,
  ColumnRole,
  Member,
  Message,
  NeedsOwner,
  NeedsOwnerReason,
  QueueRelease,
  RepoCheck,
  Run,
  Task,
  TaskThread,
  WorkerMemory,
  WorkerStatus,
} from "@/lib/types"
import { taskRef } from "@/lib/task-ref"
import { TIER_DEFAULTS, TIER_LABELS } from "@/lib/tiers"
import { cn } from "@/lib/utils"

// ---------------------------------------------------------------------------
// View types — what the board renders. Tasks come from the API; assignees are
// resolved to members here so the card components stay dumb.

type CardView = Task & {
  assignees: Member[]
  selected: boolean
  /** `BI-12` — the board key plus the card's number. */
  ref: string | null
  /** Titles of the open cards this one waits for. */
  waitingFor: string[]
  /** A Ready card on a "one card at a time" board while another card is in In progress — or in Review,
   *  when the next card starts only after Done (`Board.queueRelease` 'done'). */
  queueHeld?: boolean
}

type ColumnView = {
  id: string
  title: string
  role: ColumnRole
  cards: CardView[]
}

type Selection = { selectedId: string | null; panelOpen: boolean }

type ModalState =
  | { mode: "create"; columnId?: string }
  | { mode: "edit"; task: Task }

// ---------------------------------------------------------------------------
// Small helpers

const inputClass =
  "w-full rounded-[10px] border border-transparent bg-cw-fill px-3 py-2.5 text-[13px] text-cw-text placeholder:text-cw-placeholder outline-none focus:border-cw-border focus:bg-cw-surface"

/**
 * The theme: the system's by default, or pinned to light or dark. Kept in localStorage and
 * mirrored to `data-theme` on <html>, which globals.css turns into `color-scheme`; layout.tsx
 * applies the stored choice before the first paint so the window never flashes the wrong one.
 */
const THEME_KEY = "cw.theme"
type Theme = "system" | "light" | "dark"

function readTheme(): Theme {
  try {
    const stored = window.localStorage.getItem(THEME_KEY)
    return stored === "light" || stored === "dark" ? stored : "system"
  } catch {
    return "system"
  }
}

const themeListeners = new Set<() => void>()
function subscribeTheme(listener: () => void) {
  themeListeners.add(listener)
  return () => {
    themeListeners.delete(listener)
  }
}

function applyTheme(theme: Theme) {
  if (theme === "system") delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
  try {
    if (theme === "system") window.localStorage.removeItem(THEME_KEY)
    else window.localStorage.setItem(THEME_KEY, theme)
  } catch {
    // private mode or storage blocked: the choice lasts until the window closes
  }
  for (const listener of themeListeners) listener()
}

/** The theme on screen: the pinned one, else the Mac's. Changes with either. */
function readEffectiveTheme(): "light" | "dark" {
  const pinned = readTheme()
  if (pinned !== "system") return pinned
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

function subscribeEffectiveTheme(listener: () => void) {
  const media = window.matchMedia("(prefers-color-scheme: dark)")
  media.addEventListener("change", listener)
  const unsubscribe = subscribeTheme(listener)
  return () => {
    media.removeEventListener("change", listener)
    unsubscribe()
  }
}

const MENU_ITEM =
  "flex h-9 w-full items-center gap-2.5 rounded-[9px] px-2.5 text-left text-[13px] font-medium text-cw-text hover:bg-cw-fill"

/**
 * The red dot on a board's tile means "cards wait for you that you have not looked at yet".
 * Opening a card's panel marks its current request as seen; the same card asking again (a new
 * reason or text) shows the dot again. Seen keys live in localStorage, per browser, pruned to
 * the cards that still wait so the list cannot grow forever.
 */
const SEEN_KEY = "cw.needsOwner.seen"
const seenListeners = new Set<() => void>()
let seenCache: string | null = null

function needsOwnerKey(task: Pick<Task, "id" | "needsOwner">): string | null {
  return task.needsOwner ? `${task.id}\u0000${task.needsOwner.reason}\u0000${task.needsOwner.text}` : null
}

function readSeen(): string {
  if (seenCache !== null) return seenCache
  try {
    seenCache = window.localStorage.getItem(SEEN_KEY) ?? "[]"
  } catch {
    seenCache = "[]"
  }
  return seenCache
}

function writeSeen(keys: string[]) {
  seenCache = JSON.stringify(keys)
  try {
    window.localStorage.setItem(SEEN_KEY, seenCache)
  } catch {
    // private mode or storage blocked: seen until the window closes
  }
  for (const listener of seenListeners) listener()
}

function subscribeSeen(listener: () => void) {
  seenListeners.add(listener)
  return () => {
    seenListeners.delete(listener)
  }
}

function parseSeen(text: string): Set<string> {
  try {
    const list = JSON.parse(text)
    return new Set(Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [])
  } catch {
    return new Set()
  }
}

/** Mark a card's current request seen, and drop keys of requests that are no longer open. */
function markNeedsOwnerSeen(task: Task, open: Iterable<Task>) {
  const key = needsOwnerKey(task)
  if (!key) return
  const live = new Set<string>()
  for (const t of open) {
    const k = needsOwnerKey(t)
    if (k) live.add(k)
  }
  const seen = parseSeen(readSeen())
  seen.add(key)
  writeSeen([...seen].filter((k) => live.has(k)))
}

/**
 * Settings as a menu, not a window: it opens above the sidebar's Settings row like an account
 * menu. Profile and Notifications open their dialog; the last row offers the other theme —
 * "Dark theme" on a light screen, "Light theme" on a dark one — and switches at once.
 */
function SettingsMenu({ me, onOpen }: { me: Member; onOpen: (tab: SettingsTab) => void }) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  // localStorage and matchMedia are client-only: the server snapshot is "light", the client reads the store.
  const effective = useSyncExternalStore(subscribeEffectiveTheme, readEffectiveTheme, () => "light" as const)
  const other: Theme = effective === "dark" ? "light" : "dark"

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open])

  const pick = (tab: SettingsTab) => {
    setOpen(false)
    onOpen(tab)
  }

  return (
    <div className="relative" ref={menuRef}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "mx-3 flex h-9 w-[calc(100%-24px)] items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[13px] text-cw-text hover:bg-cw-fill",
          open && "bg-cw-fill"
        )}
      >
        <Icon src="/icons/settings.svg" size={16} />
        <span className="min-w-0 flex-1 truncate">Settings</span>
      </button>

      {open && (
        <div role="menu" aria-label="Settings" className="absolute bottom-full left-3 z-40 mb-2 w-[248px] cw-menu-shadow rounded-[14px] bg-cw-surface p-1.5">
          <div className="px-2.5 pt-2 pb-1.5">
            <p className="truncate text-[13px] font-semibold text-cw-text">{me.name}</p>
            <p className="truncate text-[12px] text-cw-secondary">@{me.handle} · owner</p>
          </div>
          <div className="mx-1 my-1 h-px bg-cw-border" />
          <button type="button" role="menuitem" onClick={() => pick("profile")} className={MENU_ITEM}>
            <CircleUser size={16} strokeWidth={1.75} aria-hidden="true" />
            Profile…
          </button>
          <button type="button" role="menuitem" onClick={() => pick("notifications")} className={MENU_ITEM}>
            <Bell size={16} strokeWidth={1.75} aria-hidden="true" />
            Notifications…
          </button>
          <div className="mx-1 my-1 h-px bg-cw-border" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              applyTheme(other)
              setOpen(false)
            }}
            className={MENU_ITEM}
          >
            {other === "dark" ? <Moon size={16} strokeWidth={1.75} aria-hidden="true" /> : <Sun size={16} strokeWidth={1.75} aria-hidden="true" />}
            {other === "dark" ? "Dark theme" : "Light theme"}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * Drop where the pointer is: the card or column under the cursor wins. Only
 * when the pointer is outside every droppable (e.g. over the board's edge)
 * fall back to geometry, so empty columns are as easy to hit as full ones.
 */
// Lists are sortable too; their ids are prefixed so they never clash with a list's card drop zone.
const COLUMN_DRAG_PREFIX = "col:"

const collisionDetection: CollisionDetection = (args) => {
  const draggingColumn = args.active.data.current?.type === "column"
  const droppableContainers = args.droppableContainers.filter(
    (container) => (container.data.current?.type === "column") === draggingColumn
  )
  if (draggingColumn) return closestCenter({ ...args, droppableContainers })
  args = { ...args, droppableContainers }
  const underPointer = pointerWithin(args)
  if (underPointer.length > 0) return underPointer
  return closestCorners(args)
}

const subscribeNoop = () => () => {}
const getClientTrue = () => true
const getServerFalse = () => false

function getMentionQuery(value: string): string | null {
  const match = value.match(/(?:^|\s)@([\w]*)$/)
  return match ? match[1].toLowerCase() : null
}

function renderMessageText(text: string, byHandle: Map<string, Member>, keyPrefix = 0) {
  const parts = text.split(/(@[A-Za-z][\w]*)/g)
  return parts.map((part, index) => {
    if (part.startsWith("@") && part.length > 1) {
      const member = byHandle.get(part.slice(1).toLowerCase())
      const color = member ? AVATAR_STYLES[member.tone].text : "var(--cw-wait)"
      return (
        <span key={`${keyPrefix}-${index}`} className="font-semibold" style={{ color }}>
          {part}
        </span>
      )
    }
    return <span key={`${keyPrefix}-${index}`}>{part}</span>
  })
}

/** Message/description text with @mentions highlighted and pasted images shown inline. */
function renderRichText(text: string, byHandle: Map<string, Member>) {
  const nodes: ReactNode[] = []
  let last = 0
  for (const match of text.matchAll(IMAGE_RE)) {
    const index = match.index ?? 0
    if (index > last) nodes.push(...renderMessageText(text.slice(last, index), byHandle, last))
    nodes.push(
      <a key={`img-${index}`} href={match[1]} target="_blank" rel="noreferrer" className="my-1 block">
        {/* eslint-disable-next-line @next/next/no-img-element -- local user uploads, no optimization needed */}
        <img src={match[1]} alt="Pasted image" className="max-h-60 max-w-full rounded border border-cw-border" />
      </a>
    )
    last = index + match[0].length
  }
  if (last < text.length) nodes.push(...renderMessageText(text.slice(last), byHandle, last))
  return nodes
}

/**
 * The task description in the detail panel: clamped to four lines with "Read more" when the
 * rendered text is taller than that. Overflow is measured on the clamped element (not counted
 * in characters) and re-measured on resize and when an inline image loads; keyed by task id
 * by the caller, so another card opens collapsed again.
 */
function PanelDescription({ text, byHandle }: { text: string; byHandle: Map<string, Member> }) {
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const ref = useRef<HTMLParagraphElement>(null)

  const measure = useCallback(() => {
    const el = ref.current
    if (el && !expanded) setOverflows(el.scrollHeight > el.clientHeight + 1)
  }, [expanded])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [measure, text])

  return (
    <div className="mb-[9px]">
      <p
        ref={ref}
        onLoadCapture={measure}
        className={cn(
          "whitespace-pre-line text-xs leading-[1.4] text-cw-secondary",
          // 4 × line-height: also hides an image that sits below a short text.
          !expanded && "line-clamp-4 max-h-[5.6em] overflow-hidden"
        )}
      >
        {renderRichText(text, byHandle)}
      </p>
      {overflows && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 cursor-pointer text-[12px] font-semibold text-cw-accent hover:underline"
        >
          {expanded ? "Show less" : "Read more"}
        </button>
      )}
    </div>
  )
}

function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 24
}

/** Card previews have no room for images — show a short marker instead of the markdown. */
function stripImages(text: string): string {
  return text.replace(IMAGE_RE, "[image]")
}

/**
 * Ctrl+V handler for text fields: uploads clipboard images and hands their URLs to the
 * field's attachment list, so the typed text stays clean. Plain-text pastes are left
 * to the browser.
 */
function handleImagePaste(
  event: ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  addImages: (update: (prev: string[]) => string[]) => void,
  onError: (message: string) => void
) {
  const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"))
  if (files.length === 0) return
  event.preventDefault()
  void (async () => {
    try {
      const uploads = await Promise.all(files.map((file) => api.uploadImage(file)))
      addImages((prev) => [...prev, ...uploads.map((upload) => upload.url)])
    } catch (err) {
      onError(err instanceof Error ? err.message : "Could not upload the image")
    }
  })()
}

/** Pasted-but-not-yet-saved images under a text field: thumbnails, each removable. */
function AttachmentStrip({
  images,
  onRemove,
  size = 56,
}: {
  images: string[]
  onRemove: (url: string) => void
  size?: number
}) {
  if (images.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5">
      {images.map((url, index) => (
        <div key={`${url}-${index}`} className="relative">
          {/* eslint-disable-next-line @next/next/no-img-element -- local user uploads, no optimization needed */}
          <img
            src={url}
            alt="Pasted image"
            style={{ width: size, height: size }}
            className="rounded border border-cw-border object-cover"
          />
          <button
            type="button"
            onClick={() => onRemove(url)}
            aria-label="Remove image"
            className="absolute -right-1.5 -top-1.5 flex size-[18px] items-center justify-center rounded-full border border-cw-border bg-cw-surface text-[11px] leading-none text-cw-secondary hover:bg-cw-fill"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  if (sameDay) return time
  return `${date.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`
}

/**
 * Board search. The card number is part of what is searched, so `BI-12`, `bi-12` and a
 * bare `12` all find the card — that is the point of giving cards a number.
 */
function matchesSearch(task: Task, boardKey: string, needle: string): boolean {
  if (!needle) return true
  const ref = taskRef(boardKey, task.number)
  return (
    task.title.toLowerCase().includes(needle) ||
    task.description.toLowerCase().includes(needle) ||
    (!!ref && ref.toLowerCase().includes(needle))
  )
}

function findColumnId(columns: ColumnView[], itemId: string): string | undefined {
  if (columns.some((column) => column.id === itemId)) return itemId
  return columns.find((column) => column.cards.some((card) => card.id === itemId))?.id
}

function findCard(columns: ColumnView[], cardId: string): CardView | undefined {
  for (const column of columns) {
    const card = column.cards.find((item) => item.id === cardId)
    if (card) return card
  }
  return undefined
}

function shortName(member: Member | undefined): string {
  if (!member) return "Agent"
  return member.name.replace(/\s*\(.*\)\s*$/, "")
}

function agentStatusLabel(card: Task, byId: Map<string, Member>): string | null {
  if (!card.agentStatus) return null
  const agent = byId.get(card.agentStatus.agentId)
  const verb =
    card.agentStatus.status === "queued"
      ? "queued"
      : card.agentStatus.trigger === "dispatch"
        ? "sorting the queue"
        : agent?.agentRole === "coder"
          ? "working"
          : "thinking"
  return `${shortName(agent)} · ${verb}`
}

const ENGINE_LABELS: Record<AgentEngine, string> = { claude: "Claude Code", codex: "Codex CLI", stub: "Stub (no model)" }
const EFFORT_LABELS: Record<AgentEffort, string> = { low: "Low", medium: "Medium", high: "High", max: "Max" }

/** "Strong tier · Claude Code · opus · High effort · 40 turns · 60 min" */
function agentConfigLabel(agent: Member): string {
  const c = agent.agent
  if (!c) return ""
  return [
    c.tier && `${TIER_LABELS[c.tier]} tier`,
    ENGINE_LABELS[c.engine],
    c.model,
    c.effort && `${EFFORT_LABELS[c.effort]} effort`,
    c.maxTurns && `${c.maxTurns} turns`,
    c.runTimeoutMinutes && `${c.runTimeoutMinutes} min`,
  ]
    .filter(Boolean)
    .join(" · ")
}

// ---------------------------------------------------------------------------
// Presentational pieces (unchanged look from the Figma layout)

/**
 * The icon set is Lucide, keyed by the paths the rest of the UI (and the boards table) still
 * use: `board.icon` is stored as a path, so an old database keeps working. A path with no glyph
 * here falls back to the image it names.
 */
const ICONS: Record<string, LucideIcon> = {
  "/icons/archive.svg": Archive,
  "/icons/arrow-left.svg": ArrowLeft,
  "/icons/avatar.svg": CircleUser,
  "/icons/bot.svg": Bot,
  "/icons/calendar.svg": Calendar,
  "/icons/chevron-down.svg": ChevronDown,
  "/icons/comment.svg": MessageCircle,
  "/icons/edit.svg": Pencil,
  "/icons/filter.svg": SlidersHorizontal,
  "/icons/grid.svg": LayoutGrid,
  "/icons/layout-grid.svg": SquareKanban,
  "/icons/layout-grid-1.svg": LayoutGrid,
  "/icons/paperclip.svg": Paperclip,
  "/icons/plus.svg": Plus,
  "/icons/search.svg": Search,
  "/icons/settings.svg": Settings,
}

function Icon({
  src,
  alt = "",
  size,
  className,
}: {
  src: string
  alt?: string
  size: number
  className?: string
}) {
  const Glyph = ICONS[src]
  if (!Glyph) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={src} alt={alt} width={size} height={size} className={cn("shrink-0", className)} />
    )
  }
  return (
    <Glyph
      size={size}
      strokeWidth={1.75}
      aria-hidden={alt ? undefined : true}
      aria-label={alt || undefined}
      className={cn("shrink-0 text-cw-secondary", className)}
    />
  )
}

/**
 * The board's mark: its card key ("ML") on a black tile, the way cards are named everywhere
 * else on the board. A board without a key falls back to its icon.
 */
function BoardTile({ board, size, className }: { board: Pick<Board, "key" | "icon">; size: number; className?: string }) {
  const key = board.key.trim()
  const radius = Math.round(size * 0.3)
  if (!key) {
    return (
      <span
        className={cn("flex shrink-0 items-center justify-center bg-cw-surface", className)}
        style={{ width: size, height: size, borderRadius: radius }}
      >
        <Icon src={board.icon} size={Math.round(size * 0.55)} className="text-cw-text" />
      </span>
    )
  }
  // Caps render a hair above the middle of their line box at these sizes (measured at 8×, and
  // the browser snaps the line to whole pixels); a little top padding puts them on the tile's
  // optical centre.
  const lift = 2
  return (
    <span
      className={cn("flex shrink-0 items-center justify-center bg-cw-accent font-bold leading-none tracking-tight text-cw-on-accent", className)}
      style={{ width: size, height: size, borderRadius: radius, paddingTop: lift, fontSize: key.length > 2 ? size * 0.3 : size * 0.36 }}
    >
      {key}
    </span>
  )
}

function Avatar({
  initials,
  tone,
  size = 22,
  className,
  title,
}: {
  initials: string
  tone: AvatarTone
  size?: number
  className?: string
  title?: string
}) {
  const style = AVATAR_STYLES[tone]
  return (
    <span
      title={title}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full font-bold",
        className
      )}
      style={{
        width: size,
        height: size,
        backgroundColor: style.bg,
        color: style.text,
        fontSize: size <= 24 ? 9 : 12,
      }}
    >
      {initials}
    </span>
  )
}

function UserMenu({ me, onOpenSettings }: { me: Member; onOpenSettings: () => void }) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open])

  return (
    <div className="relative" ref={menuRef}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Account menu"
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "rounded-full outline-none transition ring-offset-2 hover:opacity-90 focus-visible:ring-2 focus-visible:ring-cw-accent/30",
          open && "ring-2 ring-cw-accent/30"
        )}
      >
        <Avatar initials={me.initials} tone={me.tone} size={32} />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute top-full right-0 z-40 mt-2 w-[220px] overflow-hidden cw-menu-shadow rounded-[14px] bg-cw-surface"
        >
          <div className="flex items-center gap-2.5 border-b border-cw-border px-3 py-3">
            <Avatar initials={me.initials} tone={me.tone} size={36} />
            <div className="min-w-0">
              <p className="truncate text-[13px] font-semibold text-cw-text">{me.name}</p>
              <p className="truncate text-[11px] text-cw-placeholder">@{me.handle} · owner</p>
            </div>
          </div>
          <div className="p-1.5">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                onOpenSettings()
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] font-medium text-cw-text hover:bg-cw-fill"
            >
              <Icon src="/icons/settings.svg" size={14} />
              Settings
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

type SettingsTab = "profile" | "notifications"

function SettingsModal({ me, tab, onClose, onSaved }: { me: Member; tab: SettingsTab; onClose: () => void; onSaved: () => void }) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(tab)
  const [displayName, setDisplayName] = useState(me.name)
  const [handle, setHandle] = useState(me.handle)
  const [mentionAlerts, setMentionAlerts] = useState(true)
  const [telegram, setTelegram] = useState<TelegramSettings | null>(null)
  const [telegramEnabled, setTelegramEnabled] = useState(false)
  const [telegramToken, setTelegramToken] = useState("")
  const [telegramChatId, setTelegramChatId] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const profileChanged = displayName.trim() !== me.name || handle.trim().replace(/^@/, "") !== me.handle
  const telegramChanged = telegram?.app && (telegramEnabled !== telegram.enabled ||
    telegramToken.trim() !== "" || telegramChatId.trim() !== telegram.chatId)

  useEffect(() => {
    let active = true
    api.telegramSettings().then((settings) => {
      if (!active) return
      setTelegram(settings)
      setTelegramEnabled(settings.enabled)
      setTelegramChatId(settings.chatId)
    }).catch(() => {
      if (active) setError("Could not load Telegram settings. Reopen Settings to try again.")
    })
    return () => { active = false }
  }, [])

  const save = async () => {
    if (!profileChanged && !telegramChanged) {
      onClose()
      return
    }
    setBusy(true)
    setError(null)
    try {
      if (telegramChanged) {
        const settings = await api.saveTelegramSettings({ enabled: telegramEnabled, token: telegramToken, chatId: telegramChatId })
        setTelegram(settings)
        setTelegramToken("")
        setTelegramChatId(settings.chatId)
      }
      if (profileChanged) await api.updateMe({ name: displayName.trim(), handle: handle.trim() })
      onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save")
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-cw-scrim backdrop-blur-[4px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      onClick={onClose}
    >
      <div
        className="cw-modal-shadow flex max-h-[min(640px,90vh)] w-[560px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[20px] bg-cw-surface"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-cw-border py-4 pl-5 pr-4">
          <h2 id="settings-title" className="text-[17px] font-semibold tracking-[-0.01em] text-cw-text">
            Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex size-7 items-center justify-center rounded-full bg-cw-fill text-base font-semibold text-cw-secondary hover:bg-cw-fill-strong"
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <div className="flex min-h-0 flex-1">
          <nav className="flex w-[160px] shrink-0 flex-col gap-1 border-r border-cw-border bg-cw-warm-soft p-3">
            {(
              [
                ["profile", "Profile"],
                ["notifications", "Notifications"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={cn(
                  "rounded-[10px] px-3 py-2 text-left text-[12px] font-medium",
                  activeTab === id ? "bg-cw-surface font-semibold text-cw-text" : "text-cw-secondary hover:bg-cw-surface/70"
                )}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
            {activeTab === "profile" && (
              <>
                <div className="flex items-center gap-3">
                  <Avatar initials={me.initials} tone={me.tone} size={48} />
                  <div>
                    <p className="text-[13px] font-semibold text-cw-text">{me.name}</p>
                    <p className="text-[11px] text-cw-placeholder">Avatar colors follow your initials</p>
                  </div>
                </div>
                <label className="flex w-full flex-col gap-1.5">
                  <span className="text-xs font-semibold text-cw-secondary">Display name</span>
                  <input
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    className="w-full rounded-[10px] border border-transparent bg-cw-fill px-3 py-2.5 text-[13px] text-cw-text outline-none focus:border-cw-border focus:bg-cw-surface"
                  />
                </label>
                <label className="flex w-full flex-col gap-1.5">
                  <span className="text-xs font-semibold text-cw-secondary">Handle</span>
                  <input
                    value={handle}
                    onChange={(event) => setHandle(event.target.value)}
                    className="w-full rounded-[10px] border border-transparent bg-cw-fill px-3 py-2.5 text-[13px] text-cw-text outline-none focus:border-cw-border focus:bg-cw-surface"
                  />
                </label>
              </>
            )}

            {activeTab === "notifications" && (
              <>
                {!telegram && <p className="text-xs text-cw-secondary">Loading Telegram settings…</p>}
                {telegram?.app && (
                  <fieldset disabled={busy} className="flex flex-col gap-3">
                    <label className="flex items-center justify-between gap-3">
                      <span className="text-[13px] font-semibold text-cw-text">Telegram notifications and replies</span>
                      <input type="checkbox" checked={telegramEnabled}
                        onChange={(event) => setTelegramEnabled(event.target.checked)}
                        className="size-4 accent-cw-accent" />
                    </label>
                    <p className="text-xs leading-relaxed text-cw-secondary">
                      Connect your own bot from @BotFather. Start a chat with your bot, then enter its token
                      and your numeric chat ID. Settings are saved only in this Mac app’s data folder.
                      Changes apply within a few seconds. Turning this off removes the saved credentials.
                    </p>
                    {telegramEnabled && (
                      <>
                        <label className="flex flex-col gap-1.5 text-xs font-semibold text-cw-secondary">
                          Bot token
                          <input type="password" autoComplete="new-password" spellCheck={false}
                            value={telegramToken} onChange={(event) => setTelegramToken(event.target.value)}
                            placeholder={telegram.enabled ? "Leave blank to keep saved token" : "123456:your-bot-token"}
                            className="w-full rounded-[10px] border border-transparent bg-cw-fill px-3 py-2 text-[13px] font-normal text-cw-text" />
                        </label>
                        <label className="flex flex-col gap-1.5 text-xs font-semibold text-cw-secondary">
                          Chat ID
                          <input value={telegramChatId} onChange={(event) => setTelegramChatId(event.target.value)}
                            autoComplete="off" spellCheck={false} placeholder="123456789"
                            className="w-full rounded-[10px] border border-transparent bg-cw-fill px-3 py-2 text-[13px] font-normal text-cw-text" />
                        </label>
                      </>
                    )}
                    <p className="text-xs text-cw-secondary">macOS notifications work independently of Telegram.</p>
                  </fieldset>
                )}
                {telegram && !telegram.app && (
                  <p className="text-xs leading-relaxed text-cw-secondary">
                    Telegram is configured through TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env
                    when running from the terminal. Restart the worker after changing them.
                  </p>
                )}
                <label className="flex items-center justify-between gap-3 rounded-[12px] bg-cw-fill px-3 py-3">
                  <span>
                    <span className="block text-[13px] font-semibold text-cw-text">Mention notifications</span>
                    <span className="block text-[11px] text-cw-placeholder">When someone tags you in task chat</span>
                  </span>
                  <input
                    type="checkbox"
                    checked={mentionAlerts}
                    onChange={(event) => setMentionAlerts(event.target.checked)}
                    className="size-4 accent-cw-accent"
                  />
                </label>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-cw-border px-5 py-4">
          {error && <p className="mr-auto text-[12px] font-medium text-cw-danger">{error}</p>}
          <button
            type="button"
            onClick={onClose}
            className="whitespace-nowrap rounded-full bg-cw-fill px-4 py-2.5 text-[13px] font-semibold text-cw-text hover:bg-cw-fill-strong"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || displayName.trim().length === 0}
            onClick={() => void save()}
            className="whitespace-nowrap rounded-full bg-cw-accent px-4 py-2.5 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover disabled:opacity-50"
          >
            {busy ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
    </div>
  )
}

/** "Ada Lovelace" → "ada"; names without latin letters fall back to "owner". */
function suggestHandle(name: string): string {
  const first = name.trim().split(/\s+/)[0] ?? ""
  const ascii = first
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
  return ascii || "owner"
}

/**
 * First launch: the workspace has an owner without a name yet. One question, no account —
 * everything stays in the local database.
 */
function WelcomeModal({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState("")
  const [handle, setHandle] = useState("")
  const [handleTouched, setHandleTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const effectiveHandle = handleTouched ? handle : suggestHandle(name)
  const canSave = name.trim().length > 0 && effectiveHandle.trim().length > 0 && !busy

  const submit = async () => {
    if (!canSave) return
    setBusy(true)
    setError(null)
    try {
      await api.updateMe({ name: name.trim(), handle: effectiveHandle.trim() })
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save")
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-cw-scrim backdrop-blur-[4px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-title"
    >
      <form
        className="cw-modal-shadow flex w-[440px] max-w-[calc(100vw-32px)] flex-col gap-4 rounded-[22px] bg-cw-surface p-6"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <div className="flex items-center gap-3">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-[13px] bg-cw-accent pt-px text-[15px] font-bold leading-none tracking-tight text-cw-on-accent">
            CS
          </span>
          <div>
            <h2 id="welcome-title" className="text-[17px] font-semibold tracking-[-0.01em] text-cw-text">
              Welcome to Creative Space
            </h2>
            <p className="text-[12px] text-cw-secondary">A board where you and two coding agents work on a project.</p>
          </div>
        </div>
        <label className="flex w-full flex-col gap-1.5">
          <span className="text-xs font-semibold text-cw-secondary">Your name</span>
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            className={inputClass}
            placeholder="How the agents should address you"
          />
        </label>
        <label className="flex w-full flex-col gap-1.5">
          <span className="text-xs font-semibold text-cw-secondary">Handle</span>
          <div className="flex items-center gap-1">
            <span className="text-[13px] text-cw-placeholder">@</span>
            <input
              value={effectiveHandle}
              onChange={(event) => {
                setHandleTouched(true)
                setHandle(event.target.value.replace(/^@/, ""))
              }}
              className={inputClass}
              spellCheck={false}
            />
          </div>
          <span className="text-[11px] leading-[1.4] text-cw-placeholder">
            Agents mention you as @{effectiveHandle || "…"} in task chats. Latin letters, digits and _ only.
          </span>
        </label>
        <p className="text-[11px] leading-[1.4] text-cw-placeholder">
          No account, no e-mail: this and everything else stays in data/board.db on this computer.
        </p>
        {error && <p className="text-[12px] font-medium text-cw-danger">{error}</p>}
        <button
          type="submit"
          disabled={!canSave}
          className="whitespace-nowrap rounded-full bg-cw-accent px-4 py-2.5 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? "Saving…" : "Continue"}
        </button>
      </form>
    </div>
  )
}

function AgentBadge({ card, byId, large = false }: { card: Task; byId: Map<string, Member>; large?: boolean }) {
  const label = agentStatusLabel(card, byId)
  if (!label || !card.agentStatus) return null
  const agent = byId.get(card.agentStatus.agentId)
  const style = AVATAR_STYLES[agent?.tone ?? "purple"]
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-full font-semibold leading-none",
        large ? "h-[26px] px-3 text-[10px]" : "h-[22px] px-2 text-[9px]"
      )}
      style={{ backgroundColor: style.bg, color: style.text }}
      title={`${label} (${card.agentStatus.trigger})${card.agentStatus.waitingFor ? ` — ${card.agentStatus.waitingFor}` : ""}`}
    >
      <span
        className={cn("inline-block size-1.5 shrink-0 rounded-full", card.agentStatus.status === "running" && "cw-pulse")}
        style={{ backgroundColor: style.text }}
      />
      <span className="truncate">{label}</span>
    </span>
  )
}

/** What each reason reads as on the badge's tooltip. */
const NEEDS_OWNER_REASON_LABEL: Record<NeedsOwnerReason, string> = {
  paid_call: "paid model call",
  corpus_write: "writing to the corpus",
  deploy: "deploy",
  question: "question",
  agents_loop: "agents loop",
}

const SIZE_TITLES: Record<CardSize, string> = {
  S: "Size S — small, for a Fast coder",
  M: "Size M — a normal feature, for a Standard coder",
  L: "Size L — cross-cutting or risky, for a Strong coder",
}

/** The size the Architect gave the card at dispatch; nothing when it was never sized. */
function SizeBadge({ size }: { size: CardSize | null }) {
  if (!size) return null
  return (
    <span
      title={SIZE_TITLES[size]}
      className="cw-mono inline-flex h-4 min-w-4 items-center justify-center rounded-[5px] bg-cw-fill px-1 text-[10px] font-semibold leading-none text-cw-secondary"
    >
      {size}
    </span>
  )
}

/**
 * “Needs owner”: the card stopped on something only a human can allow, and until one writes in
 * its chat no agent is woken on it. `onClear` is the way out of it without writing anything.
 */
function NeedsOwnerBadge({
  needsOwner,
  large = false,
  onClear,
}: {
  needsOwner: NeedsOwner
  large?: boolean
  onClear?: () => void
}) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-cw-wait-tint font-semibold leading-none text-cw-wait-text",
        large ? "h-[26px] px-3 text-[10px]" : "h-[22px] px-2 text-[9px]"
      )}
      title={`Waiting for the owner — ${NEEDS_OWNER_REASON_LABEL[needsOwner.reason]}: ${needsOwner.text}`}
    >
      <span className="inline-block size-1.5 shrink-0 rounded-full bg-cw-wait" />
      <span className="truncate">Needs owner</span>
      {onClear && (
        <button
          type="button"
          onClick={onClear}
          title="Not waiting any more — let the card go on"
          className="shrink-0 text-cw-wait hover:text-cw-wait-text"
        >
          ×
        </button>
      )}
    </span>
  )
}

function NavItem({
  icon,
  label,
  active = false,
  onClick,
  value,
  live = false,
}: {
  icon: string
  label: string
  active?: boolean
  onClick?: () => void
  /** A figure at the right edge — "3 live", "16.6 GB". */
  value?: string
  /** The value is about something running right now: it reads in green. */
  live?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "mx-3 flex h-9 items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[13px] text-cw-text",
        active ? "bg-cw-surface font-semibold" : "hover:bg-cw-fill"
      )}
    >
      <Icon src={icon} size={16} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {value && (
        <span className={cn("shrink-0 text-[12px]", live ? "font-medium text-cw-live-text" : "text-cw-secondary")}>{value}</span>
      )}
    </button>
  )
}

const ARCHIVE_OPEN_KEY = "cw.sidebar.archiveOpen"

/**
 * "Archive" as a collapsible section: one row per live board, opening that board's
 * archive, then one row per archived board with its Unarchive button shown on hover
 * or keyboard focus. Collapsed/expanded
 * is remembered across reloads; it starts expanded so the first render matches the
 * server HTML, then the stored value is applied.
 */
function ArchiveNavSection({
  boards,
  archivedBoards,
  activeBoardId,
  active,
  restoringId,
  onSelect,
  onRestore,
}: {
  boards: Board[]
  archivedBoards: Board[]
  activeBoardId: string | null
  active: boolean
  restoringId: string | null
  onSelect: (boardId: string) => void
  onRestore: (boardId: string) => void
}) {
  const [open, setOpen] = useState(true)

  useEffect(() => {
    // localStorage is client-only — read it after hydration, not during render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (window.localStorage.getItem(ARCHIVE_OPEN_KEY) === "0") setOpen(false)
  }, [])

  const toggle = () => {
    setOpen((prev) => {
      window.localStorage.setItem(ARCHIVE_OPEN_KEY, prev ? "0" : "1")
      return !prev
    })
  }

  return (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className={cn(
          "mx-3 flex h-9 items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[13px] text-cw-text hover:bg-cw-fill",
          active && "font-semibold"
        )}
      >
        <Icon src="/icons/archive.svg" size={16} />
        <span className="min-w-0 flex-1 truncate">Archive</span>
        <Icon
          src="/icons/chevron-down.svg"
          size={16}
          className={cn("transition-transform", !open && "-rotate-90")}
        />
      </button>
      {open &&
        boards.map((board, index) => (
          <button
            key={board.id}
            type="button"
            onClick={() => onSelect(board.id)}
            className={cn(
              treeRow(index === boards.length - 1 && archivedBoards.length === 0),
              active && board.id === activeBoardId ? "bg-cw-surface font-semibold" : "hover:bg-cw-fill"
            )}
          >
            <span className="min-w-0 flex-1 truncate pr-3">{board.name} Archive</span>
          </button>
        ))}
      {open &&
        archivedBoards.map((board, index) => (
          <div key={board.id} className={cn(treeRow(index === archivedBoards.length - 1), "group gap-2 pr-1.5 hover:bg-cw-fill")}>
            <span className="min-w-0 flex-1 truncate font-medium" title={`${board.name} (archived board)`}>
              {board.name}
            </span>
            <button
              type="button"
              disabled={restoringId === board.id}
              onClick={() => onRestore(board.id)}
              className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium text-cw-text opacity-0 group-hover:opacity-100 hover:bg-cw-fill-strong focus-visible:opacity-100 disabled:opacity-50"
            >
              Unarchive
            </button>
          </div>
        ))}
    </div>
  )
}

/**
 * A row under the Archive, drawn as a tree. The trunk runs at the Archive icon's centre —
 * sidebar gutter 12 + row padding 10 + half the icon = 30px, i.e. 18px into a row with its 12px
 * margin. `before` is the elbow: down from the row's top, a rounded corner, then out towards the
 * text; `after` carries the trunk on below the elbow to the next row, and the last row has none.
 * Both sit above the row's own background, so a selected row does not hide them.
 */
function treeRow(last: boolean) {
  return cn(
    "relative mx-3 flex h-8 items-center rounded-[10px] pl-9 text-left text-[12px] text-cw-text",
    "before:absolute before:top-0 before:left-[18px] before:h-1/2 before:w-3 before:rounded-bl-[7px] before:border-b before:border-l before:border-cw-placeholder/55",
    !last && "after:absolute after:top-1/2 after:bottom-0 after:left-[18px] after:w-px after:bg-cw-placeholder/55"
  )
}

// One menu for the sidebar and the board header, so the two never drift apart.
function BoardMenu({
  board,
  onEdit,
  onArchive,
  onDelete,
  className,
}: {
  board: Board
  onEdit: () => void
  onArchive: () => void
  onDelete: () => void
  className?: string
}) {
  // The menu is position:fixed so the sidebar's scroll container never clips it.
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null)
  const open = menuPos != null
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const toggle = () => {
    if (menuPos) {
      setMenuPos(null)
      return
    }
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    setMenuPos({ top: rect.bottom + 4, left: Math.max(8, rect.right - 172) })
  }

  useEffect(() => {
    if (!open) return
    const close = () => setMenuPos(null)
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close()
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    window.addEventListener("resize", close)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("resize", close)
    }
  }, [open])

  const pick = (action: () => void) => {
    setMenuPos(null)
    action()
  }

  return (
    <div ref={rootRef} className="relative flex shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Board menu: ${board.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
        className={cn(
          "flex size-6 shrink-0 items-center justify-center rounded-[7px] text-cw-secondary hover:bg-cw-fill-strong hover:text-cw-text",
          open && "bg-cw-fill-strong opacity-100",
          className
        )}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
          <circle cx="7" cy="2.5" r="1.4" />
          <circle cx="7" cy="7" r="1.4" />
          <circle cx="7" cy="11.5" r="1.4" />
        </svg>
      </button>

      {menuPos && (
        <div
          role="menu"
          style={{ top: menuPos.top, left: menuPos.left }}
          className="fixed z-50 w-[172px] overflow-hidden cw-menu-shadow rounded-[14px] bg-cw-surface p-1.5"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => pick(onEdit)}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] font-medium text-cw-text hover:bg-cw-fill"
          >
            <Icon src="/icons/edit.svg" size={14} />
            Board details
          </button>
          {!board.archived && (
            <button
              type="button"
              role="menuitem"
              onClick={() => pick(onArchive)}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] font-medium text-cw-text hover:bg-cw-fill"
            >
              <Icon src="/icons/archive.svg" size={14} />
              Archive
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => pick(onDelete)}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] font-medium text-cw-danger hover:bg-cw-danger-tint"
          >
            <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
            Delete
          </button>
        </div>
      )}
    </div>
  )
}

function BoardNavItem({
  board,
  active,
  onSelect,
  onEdit,
  onArchive,
  onDelete,
}: {
  board: Board
  active: boolean
  onSelect: () => void
  onEdit: () => void
  onArchive: () => void
  onDelete: () => void
}) {
  const isRunning = board.columns.some((column) =>
    column.tasks.some((task) => task.agentStatus?.status === "running")
  )
  // Cards waiting for a person — a question from an agent, a decision — on the open columns
  // that the owner has not opened since they asked: a red dot on the tile's corner, the count
  // in its tooltip. localStorage is client-only: the server snapshot is "nothing seen".
  const seenText = useSyncExternalStore(subscribeSeen, readSeen, () => "[]")
  const seen = useMemo(() => parseSeen(seenText), [seenText])
  const needsOwner = board.columns.reduce(
    (sum, column) =>
      column.role === "done"
        ? sum
        : sum +
          column.tasks.filter((task) => {
            const key = needsOwnerKey(task)
            return key !== null && !task.archived && !seen.has(key)
          }).length,
    0
  )

  return (
    <div
      className={cn(
        "group/board relative mx-3 flex h-9 items-center rounded-[10px]",
        active ? "bg-cw-surface" : "hover:bg-cw-fill"
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        className={cn(
          "flex h-full min-w-0 flex-1 items-center gap-2.5 pl-2 pr-1 text-left text-[13px] text-cw-text",
          active && "font-semibold"
        )}
      >
        <span className="relative shrink-0">
          <BoardTile board={board} size={24} className={cn(!active && "opacity-80")} />
          {needsOwner > 0 && (
            <span
              role="status"
              aria-label={`${needsOwner} ${needsOwner === 1 ? "card waits" : "cards wait"} for you`}
              title={`${needsOwner} ${needsOwner === 1 ? "card waits" : "cards wait"} for you`}
              className={cn("absolute -top-[2px] -right-[2px] size-[7px] rounded-full bg-cw-danger ring-[1.5px]", active ? "ring-cw-surface" : "ring-cw-bg")}
            />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate pr-7">{board.name}</span>
      </button>
      {/* The live dot sits 8 px from the row's edge, like the tile on the left; the ⋮ menu takes
          its place under the pointer. */}
      {isRunning && (
        <span
          role="status"
          aria-label="Agent working"
          title="Agent working"
          className="pointer-events-none absolute top-1/2 right-2 flex size-2 -translate-y-1/2 items-center justify-center group-hover/board:opacity-0"
        >
          <span aria-hidden="true" className="cw-dot-live cw-pulse size-2 rounded-full motion-reduce:animate-none" />
        </span>
      )}
      <BoardMenu
        board={board}
        onEdit={onEdit}
        onArchive={onArchive}
        onDelete={onDelete}
        className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-hover/board:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100"
      />
    </div>
  )
}

/**
 * A collapsible group of form fields. Closed, its header carries a one-line summary of
 * the settings inside, so they can be read without opening it.
 */
function FormSection({
  title,
  summary,
  open,
  onToggle,
  children,
}: {
  title: string
  summary: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  return (
    <div className="flex w-full shrink-0 flex-col rounded-[12px] bg-cw-fill">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left hover:bg-cw-fill-strong/60"
      >
        <span className="shrink-0 text-[13px] font-semibold text-cw-text">{title}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-cw-placeholder" title={open ? undefined : summary}>
          {open ? "" : summary}
        </span>
        <Icon
          src="/icons/chevron-down.svg"
          size={16}
          className={cn("shrink-0 transition-transform", !open && "-rotate-90")}
        />
      </button>
      {open && <div className="flex flex-col gap-4 border-t border-cw-border p-3">{children}</div>}
    </div>
  )
}

/**
 * Board setup — the same form creates a board (board = null) and edits one.
 * Name, the project folder the agents work in, which agents take part and on which CLI.
 */
function BoardEditModal({
  board,
  members,
  onClose,
  onSaved,
}: {
  board: Board | null
  members: Member[]
  onClose: () => void
  onSaved: (board: Board) => void
}) {
  const creating = board === null
  const agents = members.filter((m) => m.kind === "agent" && !m.archived)
  const [name, setName] = useState(board?.name ?? "")
  // A new board gets its key from the name on the server; here it can only be corrected.
  const [boardKey, setBoardKey] = useState(board?.key ?? "")
  const [repoPath, setRepoPath] = useState(board?.repoPath ?? "")
  // A new board makes its own folder by default; an existing one always points at the folder it has.
  const [ownFolder, setOwnFolder] = useState(!creating)
  const [plannedPath, setPlannedPath] = useState<string | null>(null)
  const architects = agents.filter((a) => a.agentRole === "architect")
  const [architectId, setArchitectId] = useState<string | null>(board ? board.architectId : architects[0]?.id ?? null)
  const [memberIds, setMemberIds] = useState<string[]>(() => {
    const chosen = board?.memberIds ?? agents.filter((a) => a.agentRole === "coder").map((a) => a.id)
    return Array.from(new Set([...(architectId ? [architectId] : []), ...chosen]))
  })
  const [checkCommand, setCheckCommand] = useState(board?.checkCommand ?? "")
  const [architectEnabled, setArchitectEnabled] = useState(board?.architectEnabled ?? !!architectId)
  const [notificationsEnabled, setNotificationsEnabled] = useState(board?.notificationsEnabled ?? true)
  const [notificationsDetailed, setNotificationsDetailed] = useState(board?.notificationsDetailed ?? true)
  const [oneCardAtATime, setOneCardAtATime] = useState(board?.oneCardAtATime ?? true)
  const [queueRelease, setQueueRelease] = useState<QueueRelease>(board?.queueRelease ?? "done")
  // Board details only: a new board starts with Autopilot off, the owner switches it on later.
  const [autopilot, setAutopilot] = useState(board?.autopilot ?? false)
  // Board details only too: worktrees need a repository the board already works in.
  const [parallelWork, setParallelWork] = useState(board?.parallelWork ?? false)
  const [setupCommand, setSetupCommand] = useState(board?.setupCommand ?? "")
  const [maxCoders, setMaxCoders] = useState(board?.maxCoders ?? 2)
  const [starterCard, setStarterCard] = useState(false)
  const [repo, setRepo] = useState<RepoCheck | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const agentsOn = memberIds.some((id) => agents.some((a) => a.id === id))
  const folder = repoPath.trim()
  // Agents need a folder to work in; a board without agents is just a board.
  const folderOk = !ownFolder || !agentsOn || (folder.length > 0 && repo?.path === folder && repo.exists)
  // Only the edit form has the field; a new board gets its key from the server.
  const boardKeyOk = creating || /^[A-Z][A-Z0-9]{1,3}$/.test(boardKey.trim().toUpperCase())
  const canSave = name.trim().length > 0 && folderOk && boardKeyOk && !busy
  // Say out loud why the button is grey — an empty project folder blocks the save silently otherwise.
  const blockedReason = busy
    ? null
    : name.trim().length === 0
      ? "Give the board a name"
      : !boardKeyOk
        ? "Card key: 2–4 characters, letters and digits, starting with a letter"
        : folderOk
          ? null
          : folder.length === 0
            ? "Fill in the project folder — the agents need a folder to work in"
            : !repo || repo.path !== folder
              ? "Checking the folder…"
              : "Folder not found — check the path"

  // In "create the folder for me" mode: ask the server which path this name would get.
  useEffect(() => {
    const wanted = name.trim()
    if (ownFolder || !wanted) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- nothing to suggest yet
      setPlannedPath(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      api
        .suggestRepo(wanted)
        .then((result) => {
          if (!cancelled) setPlannedPath(result.path)
        })
        .catch(() => {
          if (!cancelled) setPlannedPath(null)
        })
    }, 350)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [name, ownFolder])

  // Ask the server what the folder looks like, a moment after typing stops.
  useEffect(() => {
    if (!ownFolder || !folder) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset for an empty field
      setRepo(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      api
        .checkRepo(folder)
        .then((result) => {
          if (!cancelled) setRepo({ ...result, path: folder })
        })
        .catch(() => {
          if (!cancelled) setRepo({ path: folder, exists: false, isGit: false, hasAgentNotes: false })
        })
    }, 350)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [folder, ownFolder])

  const toggleMember = (id: string) => {
    setMemberIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const coderOn = agents.some((a) => a.agentRole === "coder" && memberIds.includes(a.id))
  const offerStarter =
    creating &&
    coderOn &&
    (!ownFolder || (!!repo && repo.path === folder && repo.exists && !repo.hasAgentNotes))

  // Sections start closed every time; their summaries follow the form as it is now.
  const [workflowOpen, setWorkflowOpen] = useState(false)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [agentsOpen, setAgentsOpen] = useState(false)
  const checkedAgents = agents.filter((a) => memberIds.includes(a.id)).length
  const workflowSummary = [
    architectEnabled ? "Architect on" : "Architect off",
    ...(oneCardAtATime ? ["one card at a time"] : []),
    ...(board && autopilot ? ["Autopilot"] : []),
    ...(board && parallelWork ? [`parallel work, ${maxCoders} ${maxCoders === 1 ? "coder" : "coders"} at once`] : []),
    checkCommand.trim() ? `check: ${checkCommand.trim()}` : "no check",
  ].join(" · ")
  const notificationsSummary = !notificationsEnabled ? "Off" : notificationsDetailed ? "On, detailed" : "On"
  const agentsSummary = `${checkedAgents} ${checkedAgents === 1 ? "agent" : "agents"}`

  // The one block that comes from a closed section: agents are on but the folder is empty.
  // Open Agents once as that block appears, so it can still be closed — and not on
  // "Checking the folder…", or the section would flash while the path is typed.
  const folderMissing = !folderOk && folder.length === 0
  const [prevFolderMissing, setPrevFolderMissing] = useState(false)
  if (folderMissing !== prevFolderMissing) {
    setPrevFolderMissing(folderMissing)
    if (folderMissing) setAgentsOpen(true)
  }

  const submit = async () => {
    if (!canSave) return
    setBusy(true)
    setError(null)
    try {
      if (board) {
        onSaved(
          await api.updateBoard(board.id, {
            name: name.trim(),
            key: boardKey.trim(),
            repoPath: folder,
            memberIds,
            checkCommand: checkCommand.trim(),
            architectId,
            architectEnabled,
            notificationsEnabled,
            notificationsDetailed,
            oneCardAtATime,
            queueRelease,
            autopilot,
            parallelWork,
            setupCommand: setupCommand.trim(),
            maxCoders,
          })
        )
      } else {
        onSaved(
          await api.createBoard({
            name: name.trim(),
            ...(ownFolder ? { repoPath: folder } : { createRepo: true }),
            memberIds,
            checkCommand: checkCommand.trim(),
            architectId,
            architectEnabled,
            notificationsEnabled,
            notificationsDetailed,
            oneCardAtATime,
            queueRelease,
            starterCard: starterCard && offerStarter,
          })
        )
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the board")
      setBusy(false)
    }
  }

  const folderStatus = !folder
    ? agentsOn
      ? { tone: "warn", text: "Agents on this board need a project folder — without it the board cannot be saved." }
      : null
    : !repo || repo.path !== folder
      ? { tone: "muted", text: "Checking…" }
      : !repo.exists
        ? { tone: "bad", text: "Folder not found — use an absolute path (or ~/…)" }
        : !repo.isGit
          ? { tone: "warn", text: "Folder found, but it is not a git repository — the Coder commits its work, so run git init there first" }
          : repo.hasAgentNotes
            ? { tone: "good", text: "Git repository with CLAUDE.md / AGENTS.md — the agents will read it" }
            : { tone: "good", text: "Git repository. No CLAUDE.md yet — see below" }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-cw-scrim backdrop-blur-[4px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="board-edit-title"
      onClick={onClose}
    >
      <div
        className="cw-modal-shadow flex max-h-[calc(100dvh-64px)] w-[480px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[20px] bg-cw-surface"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-cw-border py-4 pl-5 pr-4">
          <h2 id="board-edit-title" className="text-[17px] font-semibold tracking-[-0.01em] text-cw-text">
            {creating ? "New board" : "Board details"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex size-7 items-center justify-center rounded-full bg-cw-fill text-base font-semibold text-cw-secondary hover:bg-cw-fill-strong"
            aria-label="Close"
          >
            ×
          </button>
        </div>
        <form
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5"
          // Enter in a lone text field (Board name, sections closed) would submit the form and
          // create the board on the spot; the footer button is the only way to save.
          onSubmit={(event) => event.preventDefault()}
        >
          <label className="flex w-full flex-col gap-1.5">
            <span className="text-xs font-semibold text-cw-secondary">Board name</span>
            <input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              className={inputClass}
              placeholder="e.g. Merge game UI"
            />
          </label>
          {!creating && (
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Card key</span>
              <input
                value={boardKey}
                onChange={(event) => setBoardKey(event.target.value.toUpperCase().slice(0, 4))}
                className={cn(inputClass, "cw-mono w-24 text-[12px] uppercase")}
                placeholder="BI"
                spellCheck={false}
              />
              <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                The prefix of the card numbers on this board: {boardKeyOk ? boardKey : "BI"}-12. 2–4 characters,
                letters and digits. Changing it only changes how the numbers are shown — the numbers themselves stay.
              </span>
            </label>
          )}
          {ownFolder ? (
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Project folder</span>
              <input
                value={repoPath}
                onChange={(event) => setRepoPath(event.target.value)}
                className={inputClass}
                placeholder="/Users/you/Projects/my-app"
                spellCheck={false}
              />
              <span
                className={cn(
                  "text-[11px] leading-[1.4]",
                  !folderStatus && "text-cw-placeholder",
                  folderStatus?.tone === "muted" && "text-cw-placeholder",
                  folderStatus?.tone === "good" && "text-cw-live-text",
                  folderStatus?.tone === "warn" && "text-cw-wait-text",
                  folderStatus?.tone === "bad" && "text-cw-danger"
                )}
              >
                {folderStatus?.text ??
                  (agentsOn
                    ? "Required with agents on the board: where the Coder works and the Architect reads — the folder with the code, on this computer."
                    : "Optional without agents.")}
              </span>
              {creating && (
                <button
                  type="button"
                  onClick={() => {
                    setOwnFolder(false)
                    setStarterCard(false)
                  }}
                  className="self-start text-[11px] font-semibold text-cw-secondary underline hover:text-cw-text"
                >
                  create a new folder instead
                </button>
              )}
            </label>
          ) : (
            <div className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Project folder</span>
              <div className={cn(inputClass, "cw-mono break-all bg-cw-bg text-[12px] text-cw-secondary")}>
                {plannedPath ?? (name.trim() ? "…" : "name the board first")}
              </div>
              <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                Created when you press Create board: a git repository with CLAUDE.md and AGENTS.md in the first
                commit.
              </span>
              <button
                type="button"
                onClick={() => {
                  setOwnFolder(true)
                  setStarterCard(true)
                }}
                className="self-start text-[11px] font-semibold text-cw-secondary underline hover:text-cw-text"
              >
                use an existing folder
              </button>
            </div>
          )}
          {offerStarter && (
            <label className="flex cursor-pointer items-start gap-2.5 rounded-[12px] bg-cw-fill px-3 py-2.5">
              <input
                type="checkbox"
                checked={starterCard}
                onChange={(event) => setStarterCard(event.target.checked)}
                className="mt-0.5 size-4 accent-cw-accent"
              />
              <span className="min-w-0">
                <span className="block text-[13px] text-cw-text">Let the Coder describe the project first</span>
                <span className="block text-[11px] leading-[1.4] text-cw-placeholder">
                  Adds a Ready card: the Coder reads the code and {ownFolder ? "writes" : "fills in"} CLAUDE.md (stack,
                  structure, how to run and check). Both agents read it on every run after that. Starts right away and
                  spends one run.
                </span>
              </span>
            </label>
          )}
          <FormSection
            title="Workflow"
            summary={workflowSummary}
            open={workflowOpen}
            onToggle={() => setWorkflowOpen((prev) => !prev)}
          >
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Check before Review</span>
              <input
                value={checkCommand}
                onChange={(event) => setCheckCommand(event.target.value)}
                className={cn(inputClass, "cw-mono text-[12px]")}
                placeholder="npm run typecheck && npm run lint"
                spellCheck={false}
              />
              <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                Runs in the project folder after a coder hands a card to Review. If it fails, the card stays in In
                progress with the output in its chat and the coder gets one retry. Empty = no check.
              </span>
            </label>
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Architect</span>
              <select
                value={architectId ?? ""}
                disabled={architects.length === 0}
                onChange={(event) => {
                  const id = event.target.value
                  setArchitectId(id)
                  setMemberIds((prev) => Array.from(new Set([...prev, id])))
                }}
                className={inputClass}
              >
                {!architectId && <option value="">No architect available</option>}
                {architects.map((agent) => (
                  <option key={agent.id} value={agent.id}>{agent.name} (@{agent.handle})</option>
                ))}
              </select>
              <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                Dispatches, reviews and supervises this board. Different architects can work on different boards at once.
              </span>
            </label>
            <label className="flex w-full cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={!architectEnabled}
                disabled={!architectId}
                onChange={(event) => setArchitectEnabled(!event.target.checked)}
                className="mt-0.5 size-4 accent-cw-accent"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] text-cw-text">Architect: off</span>
                <span className="block text-[11px] leading-[1.4] text-cw-placeholder">
                  For a board somebody plans and reviews from the outside. A card entering Ready goes straight to its
                  coder with no dispatch, a coder that finishes puts the card in Review itself once the check is green,
                  and @mentions of the Architect start nothing here. Other boards are not affected.
                </span>
              </span>
            </label>
            <label className="flex w-full cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={oneCardAtATime}
                onChange={(event) => setOneCardAtATime(event.target.checked)}
                className="mt-0.5 size-4 accent-cw-accent"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] text-cw-text">One card at a time</span>
                <span className="block text-[11px] leading-[1.4] text-cw-placeholder">
                  {queueRelease === "review"
                    ? "The next Ready card starts only after the Architect approves the current one. Only cards with an agent count"
                    : "The next Ready card starts only after the current one is Done. Only cards with an agent count"}
                </span>
              </span>
            </label>
            {oneCardAtATime && (
              <label className="flex w-full flex-col gap-1.5 pl-6.5">
                <span className="text-xs font-semibold text-cw-secondary">Next card starts after</span>
                <div className="relative">
                  <select
                    value={queueRelease}
                    onChange={(event) => setQueueRelease(event.target.value as QueueRelease)}
                    className={cn(inputClass, "appearance-none pr-10")}
                  >
                    <option value="done">Owner moves it to Done</option>
                    <option value="review">Architect approves it (Review)</option>
                  </select>
                  <Icon
                    src="/icons/chevron-down.svg"
                    size={16}
                    className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2"
                  />
                </div>
              </label>
            )}
            {board && (
              <label className="flex w-full cursor-pointer items-start gap-2.5">
                <input
                  type="checkbox"
                  checked={autopilot}
                  onChange={(event) => setAutopilot(event.target.checked)}
                  className="mt-0.5 size-4 accent-cw-accent"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] text-cw-text">Autopilot</span>
                  <span className="block text-[11px] leading-[1.4] text-cw-placeholder">
                    {autopilot
                      ? "A card the Architect approves goes straight to Done — nobody has to move it."
                      : "A card the Architect approves waits in Review until you move it to Done."}
                  </span>
                </span>
              </label>
            )}
            {board && (
              <label className="flex w-full cursor-pointer items-start gap-2.5">
                <input
                  type="checkbox"
                  checked={parallelWork}
                  onChange={(event) => setParallelWork(event.target.checked)}
                  className="mt-0.5 size-4 accent-cw-accent"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] text-cw-text">Parallel work</span>
                  <span className="block text-[11px] leading-[1.4] text-cw-placeholder">
                    Each card in In progress gets its own copy of the project — a git worktree next to the folder, on
                    branch cs/{board.key || "KEY"}-N. The coder, the check and the commit work there; when the card is
                    released the branch is merged into the main branch and the copy is removed.
                  </span>
                </span>
              </label>
            )}
            {board && parallelWork && (
              <label className="flex w-full flex-col gap-1.5 pl-6.5">
                <span className="text-xs font-semibold text-cw-secondary">Setup command</span>
                <input
                  value={setupCommand}
                  onChange={(event) => setSetupCommand(event.target.value)}
                  className={cn(inputClass, "cw-mono text-[12px]")}
                  placeholder="npm ci"
                  spellCheck={false}
                />
                <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                  Runs once in a fresh copy before the coder starts. Empty = the project’s node_modules is cloned
                  copy-on-write, if the disk can do that; otherwise nothing.
                </span>
              </label>
            )}
            {board && parallelWork && (
              <label className="flex w-full flex-col gap-1.5 pl-6.5">
                <span className="text-xs font-semibold text-cw-secondary">Max coders at once</span>
                <div className="relative">
                  <select
                    value={maxCoders}
                    onChange={(event) => setMaxCoders(Number(event.target.value))}
                    className={cn(inputClass, "appearance-none pr-10")}
                  >
                    {[1, 2, 3, 4, 5, 6].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                  <Icon
                    src="/icons/chevron-down.svg"
                    size={16}
                    className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2"
                  />
                </div>
                <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                  How many coders work in the project side by side, each on its own card. With one card at a time on,
                  this many cards can be in work before the next waits. A coder still takes one card at a time.
                </span>
                <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                  More coders finish faster only when their cards touch different files. Each one also runs the
                  project’s tests on this machine.
                </span>
              </label>
            )}
          </FormSection>
          <FormSection
            title="Notifications"
            summary={notificationsSummary}
            open={notificationsOpen}
            onToggle={() => setNotificationsOpen((prev) => !prev)}
          >
            <label className="flex w-full cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={notificationsEnabled}
                onChange={(event) => setNotificationsEnabled(event.target.checked)}
                className="mt-0.5 size-4 accent-cw-accent"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] text-cw-text">Notify me</span>
                <span className="block text-[11px] leading-[1.4] text-cw-placeholder">
                  A macOS notification (and Telegram, if its token is in <span className="cw-mono">.env</span>) for the
                  few things that need you: a card in Review, a card waiting for you, a failed run, a check that failed
                  twice, a commit git refused. The card number, what happened and its title — never the chat, the
                  log or the diff. At most one per card every two minutes.
                </span>
              </span>
            </label>
            {notificationsEnabled && (
              <label className="flex w-full cursor-pointer items-start gap-2.5 pl-6">
                <input
                  type="checkbox"
                  checked={notificationsDetailed}
                  onChange={(event) => setNotificationsDetailed(event.target.checked)}
                  className="mt-0.5 size-4 accent-cw-accent"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] text-cw-text">Detailed notifications</span>
                  <span className="block text-[11px] leading-[1.4] text-cw-placeholder">
                    The notification also carries the one line the agent wrote for you about what it did or what it
                    needs — in plain words, still never the chat, the log or the diff. Off = the card number, what
                    happened and the title only, for a board whose text should not leave this machine.
                  </span>
                </span>
              </label>
            )}
          </FormSection>
          <FormSection
            title="Agents"
            summary={agentsSummary}
            open={agentsOpen}
            onToggle={() => setAgentsOpen((prev) => !prev)}
          >
            <div className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Agents on this board</span>
              <div className="flex flex-col gap-2 rounded-[12px] bg-cw-surface px-3 py-2.5 ring-1 ring-cw-border">
                {agents.map((agent) => {
                  const pinned = agent.id === architectId
                  const on = memberIds.includes(agent.id)
                  return (
                    <label
                      key={agent.id}
                      className={cn(
                        "flex min-w-0 items-center gap-2.5",
                        pinned ? "cursor-default" : "cursor-pointer"
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={pinned}
                        onChange={() => toggleMember(agent.id)}
                        className="size-4 accent-cw-accent"
                      />
                      <Avatar initials={agent.initials} tone={agent.tone} size={22} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-cw-text">
                          {agent.name} <span className="text-cw-placeholder">@{agent.handle}</span>
                        </span>
                        <span className="block truncate text-[11px] text-cw-placeholder">
                          {pinned && !architectEnabled
                            ? "architect · off on this board"
                            : `${agent.agentRole === "coder" ? "coder" : "architect"} · ${agentConfigLabel(agent)}${
                                agent.agent?.description ? ` — ${agent.agent.description}` : ""
                              }`}
                        </span>
                      </span>
                    </label>
                  )
                })}
                {agents.length === 0 && (
                  <span className="text-[12px] text-cw-placeholder">No agents yet — add them under Agents in the sidebar.</span>
                )}
              </div>
              <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                The selected Architect cannot be unchecked: it dispatches and reviews this board. Other architects
                can join to answer mentions. Switch the Architect off above to run without one. Unchecked agents ignore this board:
                no @mentions, no column triggers. The first coder in this list takes untagged cards.
              </span>
            </div>
          </FormSection>
        </form>
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-cw-border px-5 py-4">
          {/* The save error lives here, not under the form — it would sit out of sight below the scroll. */}
          <div className="mr-auto flex min-w-0 flex-col gap-0.5">
            {error && <p className="text-[12px] font-medium text-cw-danger">{error}</p>}
            {blockedReason && <p className="text-[12px] font-medium text-cw-wait-text">{blockedReason}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="whitespace-nowrap rounded-full bg-cw-fill px-4 py-2.5 text-[13px] font-semibold text-cw-text hover:bg-cw-fill-strong"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canSave}
            title={blockedReason ?? undefined}
            onClick={() => void submit()}
            className="whitespace-nowrap rounded-full bg-cw-accent px-4 py-2.5 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? (creating ? "Creating…" : "Saving…") : creating ? "Create board" : "Save changes"}
          </button>
        </div>
      </div>
    </div>
  )
}

function ConfirmDialog({
  title,
  text,
  confirmLabel,
  busy = false,
  error,
  tone = "danger",
  alternative,
  onCancel,
  onConfirm,
}: {
  title: string
  text: string
  confirmLabel: string
  busy?: boolean
  error?: string | null
  tone?: "danger" | "accent"
  /** A second, non-destructive way out, shown between Cancel and the confirm button. */
  alternative?: { label: string; onClick: () => void }
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-cw-scrim backdrop-blur-[4px]"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="confirm-title"
      onClick={onCancel}
    >
      <div
        className="cw-modal-shadow flex w-[420px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[20px] bg-cw-surface"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex flex-col gap-2 p-5">
          <h2 id="confirm-title" className="text-[17px] font-semibold tracking-[-0.01em] text-cw-text">
            {title}
          </h2>
          <p className="text-[13px] leading-[1.45] text-cw-secondary">{text}</p>
          {error && <p className="text-[12px] font-medium text-cw-danger">{error}</p>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-cw-border px-5 py-4">
          <button
            type="button"
            onClick={onCancel}
            className="whitespace-nowrap rounded-full bg-cw-fill px-4 py-2.5 text-[13px] font-semibold text-cw-text hover:bg-cw-fill-strong"
          >
            Cancel
          </button>
          {alternative && (
            <button
              type="button"
              disabled={busy}
              onClick={alternative.onClick}
              className="whitespace-nowrap rounded-full bg-cw-accent px-4 py-2.5 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {alternative.label}
            </button>
          )}
          <button
            type="button"
            autoFocus
            disabled={busy}
            onClick={onConfirm}
            className={cn(
              "whitespace-nowrap rounded-full px-4 py-2.5 text-[13px] font-semibold disabled:cursor-not-allowed disabled:opacity-50",
              tone === "danger" ? "bg-cw-danger text-white hover:bg-[#cc3d42]" : "bg-cw-accent text-cw-on-accent hover:bg-cw-accent-hover"
            )}
          >
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

function TaskCardContent({
  card,
  byId,
  dragging = false,
}: {
  card: CardView
  byId: Map<string, Member>
  dragging?: boolean
}) {
  const showComments = card.commentCount > 0
  const showAttachments = card.attachments > 0
  const hasStats = showComments || showAttachments

  return (
    <div
      className={cn(
        "flex w-full flex-col gap-[9px] rounded-[14px] bg-cw-surface p-[14px] text-left",
        card.selected && "ring-2 ring-inset ring-cw-accent/80",
        dragging && "cw-drag-shadow"
      )}
    >
      <div className="flex w-full flex-col gap-[3px]">
        <h3 className="w-full text-[14px] font-semibold leading-[1.3] text-cw-text">{card.title}</h3>
        {(card.ref || card.size || card.worktree) && (
          <div className="flex min-w-0 items-center gap-1.5">
            {card.ref && <span className="cw-mono text-[11px] font-medium text-cw-placeholder">{card.ref}</span>}
            <SizeBadge size={card.size} />
            {card.worktree && (
              <span
                className="cw-mono min-w-0 truncate text-[11px] text-cw-secondary"
                title={`Worktree: ${card.worktree.path} — merges into ${card.worktree.base}`}
              >
                {card.worktree.branch}
              </span>
            )}
          </div>
        )}
      </div>
      {card.description && (
        <p className="cw-line-clamp-2 w-full text-[12px] leading-[1.4] text-cw-secondary">{stripImages(card.description)}</p>
      )}
      {card.queueHeld && !card.needsOwner && (
        <span className="text-[11px] leading-none text-cw-placeholder">Waiting for the current card</span>
      )}
      {card.agentStatus?.status === "queued" && card.agentStatus.waitingFor && (
        <span className="text-[11px] leading-[1.3] text-cw-placeholder">{card.agentStatus.waitingFor}</span>
      )}
      <div className="flex w-full items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {card.needsOwner && <NeedsOwnerBadge needsOwner={card.needsOwner} />}
          <AgentBadge card={card} byId={byId} />
          {card.worktree &&
            card.agentStatus?.status === "running" &&
            byId.get(card.agentStatus.agentId)?.agentRole === "coder" && (
            <span
              className="inline-flex h-[22px] shrink-0 items-center whitespace-nowrap rounded-full bg-cw-info-tint px-2 text-[9px] font-semibold leading-none text-cw-info-text"
              title={`Running in its own worktree on ${card.worktree.branch}, alongside other coders`}
            >
              In parallel
            </span>
          )}
          {card.waitingFor.length > 0 && !card.agentStatus && !card.needsOwner && (
            <span
              className="inline-flex h-[22px] min-w-0 items-center gap-1 whitespace-nowrap rounded-full bg-cw-fill px-2 text-[9px] font-semibold leading-none text-cw-secondary"
              title={`Waits for: ${card.waitingFor.join(", ")}`}
            >
              <span className="truncate">after “{card.waitingFor[0]}”{card.waitingFor.length > 1 ? ` +${card.waitingFor.length - 1}` : ""}</span>
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {hasStats && (
            <>
              {showComments && (
                <span className="flex h-[22px] items-center gap-[3px] text-[11px] font-medium leading-none text-cw-secondary">
                  <Icon src="/icons/comment.svg" size={13} />
                  {card.commentCount}
                </span>
              )}
              {showComments && showAttachments && <span className="h-3 w-px bg-cw-border" />}
              {showAttachments && (
                <span className="flex h-[22px] items-center gap-[3px] text-[11px] font-medium leading-none text-cw-secondary">
                  <Icon src="/icons/paperclip.svg" size={13} />
                  {card.attachments}
                </span>
              )}
              {card.assignees.length > 0 && <span className="h-3 w-px bg-cw-border" />}
            </>
          )}
          <div className="flex items-center">
            {card.assignees.map((person, index) => (
              <span
                key={`${card.id}-${person.id}`}
                className={cn("flex", index < card.assignees.length - 1 && "-mr-[5px]")}
              >
                <Avatar initials={person.initials} tone={person.tone} title={person.name} />
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function StaticTaskCard({
  card,
  byId,
  onSelect,
}: {
  card: CardView
  byId: Map<string, Member>
  onSelect: (id: string) => void
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(card.id)}
      className="w-full cursor-grab touch-none rounded-[14px] text-left active:cursor-grabbing"
    >
      <TaskCardContent card={card} byId={byId} />
    </button>
  )
}

function SortableTaskCard({
  card,
  byId,
  onSelect,
}: {
  card: CardView
  byId: Map<string, Member>
  onSelect: (id: string) => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: card.id,
  })

  return (
    <button
      ref={setNodeRef}
      type="button"
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...attributes}
      {...listeners}
      onClick={() => onSelect(card.id)}
      className={cn(
        "w-full cursor-grab touch-none rounded-[14px] text-left active:cursor-grabbing",
        isDragging && "z-10 opacity-40"
      )}
    >
      <TaskCardContent card={card} byId={byId} />
    </button>
  )
}

type ColumnProps = {
  column: ColumnView
  columnIndex: number
  byId: Map<string, Member>
  onSelectCard: (id: string) => void
  onAddCard: (columnId: string) => void
  onRenameColumn: (columnId: string, title: string) => Promise<void>
  onDeleteColumn: (columnId: string) => Promise<void>
  onArchiveColumn: (column: ColumnView) => void
  /** Clicking the empty space under the cards drops the selection. */
  onClearSelection: () => void
}

/**
 * Handlers for an element that acts as "background": the click counts only when
 * press and release both land on the element itself and the pointer barely
 * moved — so a card drag or a board pan that ends over empty space, or a click
 * bubbling up from a card, leaves the selection alone.
 */
function useBackgroundClick(onBackgroundClick: () => void) {
  const origin = useRef<{ x: number; y: number } | null>(null)

  const onPointerDown = (event: React.PointerEvent) => {
    origin.current =
      event.button === 0 && event.target === event.currentTarget
        ? { x: event.clientX, y: event.clientY }
        : null
  }

  const onClick = (event: React.MouseEvent) => {
    const start = origin.current
    origin.current = null
    if (!start || event.target !== event.currentTarget) return
    if (Math.abs(event.clientX - start.x) > 4 || Math.abs(event.clientY - start.y) > 4) return
    onBackgroundClick()
  }

  return { onPointerDown, onClick }
}

function columnClass(columnIndex: number) {
  void columnIndex
  return cn(
    "relative flex min-h-0 min-w-0 flex-col",
    // Fixed width, never stretched: a list is the same size whether or not the
    // task panel is open. A list is a frosted panel on the window, its cards inside it.
    "cw-glass-soft w-[312px] shrink-0 rounded-[20px] p-2.5"
  )
}

function ColumnHeader({
  column,
  onRename,
  onDelete,
  onArchiveAll,
  handleProps,
}: {
  column: ColumnView
  onRename: (title: string) => Promise<void>
  onDelete: () => Promise<void>
  onArchiveAll: () => void
  /** Drag-handle listeners: the header is where a list is picked up. */
  handleProps?: React.HTMLAttributes<HTMLDivElement>
}) {
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(column.title)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const open = menuPos != null

  useEffect(() => {
    if (!open) return
    const close = () => setMenuPos(null)
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close()
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    window.addEventListener("resize", close)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("resize", close)
    }
  }, [open])

  const toggle = () => {
    if (menuPos) {
      setMenuPos(null)
      return
    }
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    setMenuPos({ top: rect.bottom + 4, left: Math.max(8, rect.right - 172) })
  }

  const startRename = () => {
    setMenuPos(null)
    setDraft(column.title)
    setError(null)
    setEditing(true)
  }

  const commitRename = async () => {
    const title = draft.trim()
    setEditing(false)
    if (!title || title === column.title) return
    try {
      await onRename(title)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rename")
    }
  }

  const remove = async () => {
    setMenuPos(null)
    setError(null)
    try {
      await onDelete()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete")
    }
  }

  return (
    <div
      ref={rootRef}
      {...(handleProps && !editing ? { ...handleProps, "data-column-handle": "" } : {})}
      className={cn(
        "group/col mb-2 shrink-0 select-none px-1.5 pt-1.5",
        handleProps && !editing && "cursor-grab touch-none active:cursor-grabbing"
      )}
    >
      <div className="flex items-start justify-between gap-2">
        {editing ? (
          <input
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                void commitRename()
              } else if (event.key === "Escape") {
                event.preventDefault()
                setEditing(false)
              }
            }}
            className="-ml-1 min-w-0 flex-1 rounded-[8px] bg-cw-surface px-1 text-[15px] font-semibold text-cw-text outline-none ring-1 ring-cw-border"
          />
        ) : (
          <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-cw-text">{column.title}</h2>
        )}
        <div className="flex shrink-0 items-center gap-1">
          <span className="cw-mono min-w-5 rounded-full bg-cw-fill px-1.5 py-[1px] text-center text-[11px] font-medium text-cw-secondary">{column.cards.length}</span>
          {!editing && (
            <button
              ref={triggerRef}
              type="button"
              aria-label={`List menu: ${column.title}`}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
              className={cn(
                "flex size-6 items-center justify-center rounded-[7px] text-cw-secondary transition-colors hover:bg-cw-fill-strong hover:text-cw-text",
                open && "bg-cw-fill-strong"
              )}
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
                <circle cx="7" cy="2.5" r="1.4" />
                <circle cx="7" cy="7" r="1.4" />
                <circle cx="7" cy="11.5" r="1.4" />
              </svg>
            </button>
          )}
        </div>
      </div>
      {error && <p className="mt-1 text-[11px] font-medium text-cw-danger">{error}</p>}

      {menuPos && (
        <div
          role="menu"
          style={{ top: menuPos.top, left: menuPos.left }}
          className="fixed z-50 w-[172px] overflow-hidden cw-menu-shadow rounded-[14px] bg-cw-surface p-1.5"
        >
          <button
            type="button"
            role="menuitem"
            onClick={startRename}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] font-medium text-cw-text hover:bg-cw-fill"
          >
            <Icon src="/icons/edit.svg" size={14} />
            Rename
          </button>
          {column.cards.length > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuPos(null)
                onArchiveAll()
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] font-medium text-cw-text hover:bg-cw-fill"
            >
              <Archive size={14} strokeWidth={1.75} aria-hidden="true" />
              Archive all cards
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => void remove()}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] font-medium text-cw-danger hover:bg-cw-danger-tint"
          >
            <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
            Delete list
          </button>
        </div>
      )}
    </div>
  )
}

/** Trello-style "Add another list" slot after the last column. */
function AddListSlot({ onAdd }: { onAdd: (title: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    const value = title.trim()
    if (!value || busy) return
    setBusy(true)
    setError(null)
    try {
      await onAdd(value)
      setTitle("")
      setEditing(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add the list")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex w-[312px] shrink-0 flex-col">
      {editing ? (
        <form
          className="flex w-full flex-col gap-2 rounded-[20px] bg-cw-surface p-2.5"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <input
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault()
                setEditing(false)
                setTitle("")
              }
            }}
            placeholder="Enter list name…"
            className="w-full rounded-[10px] bg-cw-fill px-2.5 py-2 text-[13px] font-semibold text-cw-text placeholder:font-normal placeholder:text-cw-placeholder outline-none focus:bg-cw-surface focus:ring-1 focus:ring-cw-border"
          />
          {error && <p className="text-[11px] font-medium text-cw-danger">{error}</p>}
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={!title.trim() || busy}
              className="rounded-full bg-cw-accent px-3.5 py-1.5 text-[12px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              Add list
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false)
                setTitle("")
              }}
              className="flex size-7 items-center justify-center rounded-[8px] text-base font-semibold text-cw-secondary hover:bg-cw-fill-strong"
              aria-label="Cancel"
            >
              ×
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="flex h-11 w-full items-center gap-2 rounded-[20px] border border-dashed border-cw-text/15 px-4 text-[13px] font-medium text-cw-secondary hover:bg-cw-surface/40 hover:text-cw-text"
        >
          <Icon src="/icons/plus.svg" size={12} />
          Add another list
        </button>
      )}
    </div>
  )
}

function AddCardButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mt-0.5 flex h-9 items-center gap-2 rounded-[12px] px-3 text-[12px] font-medium text-cw-secondary hover:bg-cw-surface/60 hover:text-cw-text"
    >
      <Icon src="/icons/plus.svg" size={12} />
      Add a card
    </button>
  )
}

function StaticKanbanColumn({
  column,
  columnIndex,
  byId,
  onSelectCard,
  onAddCard,
  onRenameColumn,
  onDeleteColumn,
  onArchiveColumn,
  onClearSelection,
}: ColumnProps) {
  // Two instances on purpose: each keeps its own press origin, so the gutter
  // around the list and the empty space under the cards never arm each other.
  const background = useBackgroundClick(onClearSelection)
  const gutter = useBackgroundClick(onClearSelection)

  return (
    <div {...gutter} className={columnClass(columnIndex)}>
      <ColumnHeader
        column={column}
        onRename={(title) => onRenameColumn(column.id, title)}
        onDelete={() => onDeleteColumn(column.id)}
        onArchiveAll={() => onArchiveColumn(column)}
      />
      <div {...background} className="cw-scrollbar flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-[14px] pb-2">
        {column.cards.map((card) => (
          <StaticTaskCard key={card.id} card={card} byId={byId} onSelect={onSelectCard} />
        ))}
        {column.role !== "done" && <AddCardButton onClick={() => onAddCard(column.id)} />}
      </div>
    </div>
  )
}

function SortableKanbanColumn({
  column,
  columnIndex,
  byId,
  onSelectCard,
  onAddCard,
  onRenameColumn,
  onDeleteColumn,
  onArchiveColumn,
  onClearSelection,
}: ColumnProps) {
  const background = useBackgroundClick(onClearSelection)
  const gutter = useBackgroundClick(onClearSelection)
  const { setNodeRef, isOver } = useDroppable({ id: column.id })
  const {
    attributes,
    listeners,
    setNodeRef: setColumnRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: COLUMN_DRAG_PREFIX + column.id, data: { type: "column" } })
  const cardIds = useMemo(() => column.cards.map((card) => card.id), [column.cards])

  return (
    <div
      ref={setColumnRef}
      {...gutter}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(columnClass(columnIndex), isDragging && "z-20 opacity-60")}
    >
      <ColumnHeader
        column={column}
        onRename={(title) => onRenameColumn(column.id, title)}
        onDelete={() => onDeleteColumn(column.id)}
        onArchiveAll={() => onArchiveColumn(column)}
        handleProps={{ ...attributes, ...listeners }}
      />
      <div
        ref={setNodeRef}
        {...background}
        className={cn(
          "cw-scrollbar flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-[14px] pb-2 transition-colors",
          isOver && "bg-cw-surface/40"
        )}
      >
        <SortableContext items={cardIds} strategy={verticalListSortingStrategy}>
          {column.cards.map((card) => (
            <SortableTaskCard key={card.id} card={card} byId={byId} onSelect={onSelectCard} />
          ))}
        </SortableContext>
        {column.role !== "done" && <AddCardButton onClick={() => onAddCard(column.id)} />}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Assignees: chips with an × and an input that autocompletes board members

function AssigneePicker({
  candidates,
  selectedIds,
  onChange,
  disabled,
  placeholder = "Add someone…",
  size = "md",
  bare = false,
}: {
  /** Everyone who may be assigned — usually the members of the board. */
  candidates: Member[]
  selectedIds: string[]
  onChange: (ids: string[]) => void
  disabled?: boolean
  placeholder?: string
  /** "sm" for the task panel, "md" for the modal. */
  size?: "sm" | "md"
  /** Drop the input-like frame so the chips line up with the surrounding text. */
  bare?: boolean
}) {
  const [query, setQuery] = useState("")
  const [highlight, setHighlight] = useState(0)
  const [open, setOpen] = useState(false)

  const selected = useMemo(
    () => selectedIds.map((id) => candidates.find((m) => m.id === id)).filter((m): m is Member => !!m),
    [selectedIds, candidates]
  )

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return candidates
      .filter((member) => !selectedIds.includes(member.id))
      .filter(
        (member) =>
          !needle ||
          member.name.toLowerCase().includes(needle) ||
          member.handle.toLowerCase().includes(needle) ||
          member.initials.toLowerCase().includes(needle)
      )
  }, [candidates, selectedIds, query])

  const add = (member: Member) => {
    onChange([...selectedIds, member.id])
    setQuery("")
    setHighlight(0)
  }

  const removeAt = (id: string) => onChange(selectedIds.filter((x) => x !== id))

  const small = size === "sm"
  const showList = open && matches.length > 0

  return (
    <div className="relative flex w-full flex-col gap-1.5">
      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5",
          bare
            ? "py-0.5"
            : cn("rounded-[10px] bg-cw-fill", small ? "px-2 py-1.5" : "px-3 py-2.5")
        )}
      >
        {selected.map((member) => (
          <span
            key={member.id}
            title={member.name}
            className={cn(
              "flex items-center gap-1.5 rounded-full bg-cw-surface py-0.5 pl-0.5 font-semibold text-cw-text ring-1 ring-cw-border",
              small ? "pr-1.5 text-[10px]" : "pr-1.5 text-[11px]"
            )}
          >
            <Avatar initials={member.initials} tone={member.tone} size={small ? 20 : 22} />
            {shortName(member)}
            <button
              type="button"
              disabled={disabled}
              onClick={() => removeAt(member.id)}
              aria-label={`Remove ${member.name}`}
              title={`Remove ${member.name}`}
              className="flex size-4 items-center justify-center rounded-full text-cw-secondary hover:bg-cw-fill hover:text-cw-danger disabled:opacity-50"
            >
              ×
            </button>
          </span>
        ))}
        <input
          value={query}
          disabled={disabled}
          onChange={(event) => {
            setQuery(event.target.value)
            setHighlight(0)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(event) => {
            if (event.key === "Backspace" && query === "" && selectedIds.length > 0) {
              event.preventDefault()
              removeAt(selectedIds[selectedIds.length - 1])
              return
            }
            if (!showList) return
            if (event.key === "ArrowDown") {
              event.preventDefault()
              setHighlight((index) => (index + 1) % matches.length)
            } else if (event.key === "ArrowUp") {
              event.preventDefault()
              setHighlight((index) => (index - 1 + matches.length) % matches.length)
            } else if (event.key === "Enter" || event.key === "Tab") {
              event.preventDefault()
              add(matches[Math.min(highlight, matches.length - 1)])
            } else if (event.key === "Escape") {
              event.preventDefault()
              setOpen(false)
            }
          }}
          placeholder={selected.length === 0 ? placeholder : ""}
          className={cn(
            "min-w-[80px] flex-1 bg-transparent text-cw-text outline-none placeholder:text-cw-placeholder",
            small ? "text-[11px]" : "text-[13px]"
          )}
        />
      </div>
      {showList && (
        <div className="absolute top-full left-0 z-30 mt-1 w-full overflow-hidden cw-menu-shadow rounded-[14px] bg-cw-surface">
          <ul className="max-h-40 overflow-y-auto py-1">
            {matches.map((member, index) => (
              <li key={member.id}>
                <button
                  type="button"
                  onMouseDown={(event) => {
                    event.preventDefault()
                    add(member)
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-cw-fill",
                    index === highlight && "bg-cw-fill"
                  )}
                >
                  <Avatar initials={member.initials} tone={member.tone} size={22} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12px] font-semibold text-cw-text">{member.name}</span>
                    <span className="block text-[10px] text-cw-placeholder">@{member.handle}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/** Max avatars shown in the chat header before the rest collapse into "+N". */
const CHAT_PARTICIPANTS_SHOWN = 4

/**
 * The participants of a task, as an overlapping avatar stack in the "Task chat"
 * header. Clicking the stack opens the assignee editor in a popover.
 */
function ChatParticipants({
  members,
  count,
  candidates,
  selectedIds,
  onChange,
}: {
  /** Everyone taking part — assignees first, then the other message authors. */
  members: Member[]
  /** Participants we know of, including the ones we could not resolve to a member. */
  count: number
  candidates: Member[]
  selectedIds: string[]
  onChange: (ids: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    // The picker's own dropdown eats Escape first, so only close once it is gone.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setOpen(false)
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open])

  const shown = members.slice(0, CHAT_PARTICIPANTS_SHOWN)
  const overflow = Math.max(count - shown.length, 0)

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label="Edit members"
        aria-expanded={open}
        className="flex items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-cw-accent"
      >
        {shown.length > 0 ? (
          shown.map((member, index) => (
            <Avatar
              key={member.id}
              initials={member.initials}
              tone={member.tone}
              size={22}
              title={member.name}
              className={cn("ring-2 ring-cw-surface", index > 0 && "-ml-1.5")}
            />
          ))
        ) : (
          <Icon src="/icons/avatar.svg" size={18} />
        )}
        {overflow > 0 && (
          <span className="-ml-1.5 inline-flex size-[22px] items-center justify-center rounded-full bg-cw-fill-strong text-[9px] font-bold text-cw-secondary ring-2 ring-cw-surface">
            +{overflow}
          </span>
        )}
      </button>
      <span className="text-[10px] text-cw-secondary">{Math.max(count, 1)} participants</span>
      {open && (
        <div className="absolute top-full right-0 z-30 mt-2 w-[236px] cw-menu-shadow rounded-[14px] bg-cw-surface p-2">
          <AssigneePicker
            size="sm"
            candidates={candidates}
            selectedIds={selectedIds}
            onChange={onChange}
            placeholder="Nobody assigned yet — type a name…"
          />
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Create / edit task modal — writes through the API


function TaskModal({
  state: modal,
  board,
  members,
  onClose,
  onTaskSaved,
  onTaskDeleted,
  onCreateBoard,
}: {
  state: ModalState
  board: Board
  members: Member[]
  onClose: () => void
  onTaskSaved: (task: Task) => void
  onTaskDeleted: (taskId: string) => void
  /** "Board" in the type switch: close this dialog and open the board setup instead. */
  onCreateBoard: () => void
}) {
  const editing = modal.mode === "edit" ? modal.task : null
  const [title, setTitle] = useState(editing?.title ?? "")
  // Pasted images live next to the text as thumbnails; they go back into the
  // description markdown on save.
  const initialDescription = splitImages(editing?.description)
  const [description, setDescription] = useState(initialDescription.text)
  const [images, setImages] = useState<string[]>(initialDescription.images)
  const [columnId, setColumnId] = useState(
    editing?.columnId ?? (modal.mode === "create" ? modal.columnId : undefined) ?? board.columns[0]?.id ?? ""
  )
  // A new card starts with the board's architect and the owner on it — both removable
  // like any other chip.
  const [assigneeIds, setAssigneeIds] = useState<string[]>(() => {
    if (editing) return editing.assigneeIds
    const onBoard = board.memberIds.map((id) => members.find((m) => m.id === id))
    const defaults = [onBoard.find((m) => board.architectEnabled && m?.id === board.architectId), onBoard.find((m) => m?.isOwner)]
    return defaults.filter((m): m is Member => !!m).map((m) => m.id)
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const boardMembers = useMemo(
    () => board.memberIds.map((id) => members.find((m) => m.id === id)).filter((m): m is Member => !!m),
    [board.memberIds, members]
  )

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      if (editing) {
        const saved = await api.updateTask(editing.id, {
          title,
          description: joinImages(description, images),
          assigneeIds,
          ...(columnId !== editing.columnId ? { columnId } : {}),
        })
        onTaskSaved(saved)
      } else {
        const created = await api.createTask({
          boardId: board.id,
          columnId,
          title,
          description: joinImages(description, images),
          assigneeIds,
        })
        onTaskSaved(created)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong")
    } finally {
      setBusy(false)
    }
  }

  const archive = async () => {
    if (!editing) return
    setBusy(true)
    try {
      await api.updateTask(editing.id, { archived: true })
      onTaskDeleted(editing.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not archive")
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!editing) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setBusy(true)
    try {
      await api.deleteTask(editing.id)
      onTaskDeleted(editing.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete")
      setBusy(false)
    }
  }

  const canSubmit = title.trim().length > 0

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-cw-scrim backdrop-blur-[4px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-task-title"
      onClick={onClose}
    >
      <div
        className="cw-modal-shadow flex max-h-[calc(100vh-32px)] w-[480px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[20px] bg-cw-surface"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-cw-border py-4 pl-5 pr-4">
          <h2 id="create-task-title" className="text-[17px] font-semibold tracking-[-0.01em] text-cw-text">
            {editing ? "Edit task" : "Create new task"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex size-7 items-center justify-center rounded-full bg-cw-fill text-base font-semibold text-cw-secondary hover:bg-cw-fill-strong"
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <form
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (canSubmit && !busy) void submit()
          }}
        >
          {!editing && (
            <div className="flex gap-1 rounded-[13px] bg-cw-fill p-1">
              {(["task", "board"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => (option === "board" ? onCreateBoard() : undefined)}
                  className={cn(
                    "flex flex-1 items-center justify-center rounded-[10px] px-3 py-2 text-[13px]",
                    option === "task"
                      ? "bg-cw-surface font-semibold text-cw-text"
                      : "font-medium text-cw-secondary hover:text-cw-text"
                  )}
                >
                  {option === "task" ? "Task" : "Board"}
                </button>
              ))}
            </div>
          )}

          <label className="flex w-full flex-col gap-1.5">
                <span className="text-xs font-semibold text-cw-secondary">Task title</span>
                <input
                  autoFocus
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  className={inputClass}
                  placeholder="Enter task title"
                />
              </label>

              <label className="flex w-full flex-col gap-1.5">
                <span className="text-xs font-semibold text-cw-secondary">Description</span>
                <textarea
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  onPaste={(event) => handleImagePaste(event, setImages, setError)}
                  className={cn(inputClass, "h-24 resize-none leading-[1.4]")}
                  placeholder="Add a brief description of the task…"
                />
                <AttachmentStrip
                  images={images}
                  onRemove={(url) => setImages((prev) => prev.filter((item) => item !== url))}
                />
              </label>

              <label className="flex w-full flex-col gap-1.5">
                <span className="text-xs font-semibold text-cw-secondary">Status / Column</span>
                <div className="relative">
                  <select
                    value={columnId}
                    onChange={(event) => setColumnId(event.target.value)}
                    className={cn(inputClass, "appearance-none pr-10")}
                  >
                    {board.columns.map((column) => (
                      <option key={column.id} value={column.id}>
                        {column.title}
                      </option>
                    ))}
                  </select>
                  <Icon
                    src="/icons/chevron-down.svg"
                    size={16}
                    className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2"
                  />
                </div>
              </label>

              <div className="flex w-full flex-col gap-1.5">
                <span className="text-xs font-semibold text-cw-secondary">Assignees</span>
                {boardMembers.length > 0 ? (
                  <AssigneePicker
                    candidates={boardMembers}
                    selectedIds={assigneeIds}
                    onChange={setAssigneeIds}
                    placeholder="Type a name to assign…"
                  />
                ) : (
                  <div className="rounded-[10px] bg-cw-fill px-3 py-2.5">
                    <span className="text-[13px] text-cw-placeholder">No members on this board</span>
                  </div>
                )}
              </div>

          {error && <p className="text-[12px] font-medium text-cw-danger">{error}</p>}
        </form>

        <div className="flex items-center justify-between gap-2 border-t border-cw-border px-5 py-4">
          <button
            type="button"
            disabled={!editing || busy}
            onClick={remove}
            className={cn(
              "whitespace-nowrap rounded-full px-4 py-2.5 text-[13px] font-semibold",
              editing
                ? confirmDelete
                  ? "bg-cw-danger text-white hover:bg-[#cc3d42]"
                  : "text-cw-danger hover:bg-cw-danger-tint"
                : "text-cw-danger opacity-65"
            )}
          >
            {confirmDelete ? "Confirm delete" : "Delete"}
          </button>
          {editing && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void archive()}
              className="mr-auto rounded-full bg-cw-fill px-4 py-2.5 text-[13px] font-semibold text-cw-secondary hover:bg-cw-fill-strong"
            >
              Archive
            </button>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="whitespace-nowrap rounded-full bg-cw-fill px-4 py-2.5 text-[13px] font-semibold text-cw-text hover:bg-cw-fill-strong"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!canSubmit || busy}
              onClick={() => void submit()}
              className="whitespace-nowrap rounded-full bg-cw-accent px-4 py-2.5 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? "Saving…" : editing ? "Save changes" : "Create task"}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Agent runs block in the task panel

const RUN_STATUS_STYLE: Record<Run["status"], { bg: string; text: string }> = {
  queued: { bg: "var(--cw-fill)", text: "var(--cw-secondary)" },
  running: { bg: "var(--cw-live-tint)", text: "var(--cw-live-text)" },
  done: { bg: "var(--cw-fill)", text: "var(--cw-text)" },
  failed: { bg: "var(--cw-danger-tint)", text: "var(--cw-danger-text)" },
  cancelled: { bg: "var(--cw-fill)", text: "var(--cw-placeholder)" },
  timeout: { bg: "var(--cw-wait-tint)", text: "var(--cw-wait-text)" },
}

function triggerLabel(trigger: string): string {
  if (trigger.startsWith("mention:")) return "mention"
  if (trigger.startsWith("reply:")) return "answer"
  if (trigger === "column:in_progress") return "in progress"
  if (trigger === "column:review") return "review"
  if (trigger === "dispatch") return "dispatch"
  if (trigger.startsWith("supervise:")) return "stuck card"
  if (trigger.startsWith("reassign:")) return "handed over"
  return trigger
}

function RunsBlock({ runs, byId, supervisions }: { runs: Run[]; byId: Map<string, Member>; supervisions: number }) {
  const [open, setOpen] = useState(false)
  if (runs.length === 0) return null
  const active = runs.filter((run) => run.status === "queued" || run.status === "running").length
  return (
    <div className="shrink-0 border-b border-cw-border px-4 py-3">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between text-left"
      >
        <span className="text-[13px] font-semibold text-cw-text">Agent runs</span>
        <span className="text-[10px] text-cw-secondary">
          {runs.length}
          {active > 0 ? ` · ${active} active` : ""}
          {/* The Architect's interventions on this card; past the last one the owner is asked. */}
          {supervisions > 0 ? ` · Architect stepped in ${supervisions} of ${MAX_SUPERVISIONS}` : ""} {open ? "▴" : "▾"}
        </span>
      </button>
      {open && (
        <ul className="mt-2 flex max-h-56 flex-col gap-2 overflow-y-auto">
          {runs.map((run) => {
            const agent = byId.get(run.agentId)
            const style = RUN_STATUS_STYLE[run.status]
            return (
              <li key={run.id} className="rounded-[12px] bg-cw-fill px-2.5 py-2">
                <div className="flex items-center gap-1.5">
                  {agent && <Avatar initials={agent.initials} tone={agent.tone} size={18} title={agent.name} />}
                  <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-cw-text">
                    {shortName(agent)} · {triggerLabel(run.trigger)}
                  </span>
                  <span
                    className="rounded-full px-2 py-[2px] text-[9px] font-bold uppercase"
                    style={{ backgroundColor: style.bg, color: style.text }}
                  >
                    {run.status}
                  </span>
                </div>
                <p className="mt-1 text-[9px] text-cw-placeholder">
                  {formatTime(run.startedAt ?? run.createdAt)}
                  {run.finishedAt ? ` → ${formatTime(run.finishedAt)}` : ""}
                </p>
                {run.summary && (
                  <p className="mt-1 text-[11px] leading-[1.35] text-cw-secondary">{run.summary}</p>
                )}
                {run.log && (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-[10px] font-semibold text-cw-secondary">Log</summary>
                    <pre className="cw-mono mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-[10px] bg-cw-surface p-2 text-[10px] leading-[1.45] text-cw-secondary ring-1 ring-cw-border">
                      {run.log}
                    </pre>
                  </details>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Archive view — the archived cards of a board as one list; each card can be
// opened in the task panel, restored to Done (its own list on a board without
// a Done list) or deleted for good.

function ArchiveView({
  boardName,
  cards,
  byId,
  loading,
  error,
  busyId,
  restoreLabel,
  onSelect,
  onRestore,
  onDelete,
}: {
  boardName: string
  cards: CardView[]
  byId: Map<string, Member>
  loading: boolean
  error: string | null
  busyId: string | null
  restoreLabel: string
  onSelect: (id: string) => void
  onRestore: (card: CardView) => void
  onDelete: (card: CardView) => void
}) {
  return (
    <div className="cw-hscroll flex min-w-0 flex-1 gap-0 overflow-x-auto overflow-y-hidden px-5 pb-5 pt-1">
      <div className={columnClass(0)}>
        <div className="mb-2 flex shrink-0 items-center justify-between gap-2 px-1.5 pt-1.5">
          <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-cw-text">{boardName} Archive</h2>
          <span className="cw-mono shrink-0 whitespace-nowrap rounded-full bg-cw-fill px-1.5 py-[1px] text-[11px] font-medium text-cw-secondary">{cards.length}</span>
        </div>
        <div className="cw-scrollbar flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-[14px] pb-2">
          {error && <p className="text-[11px] font-medium text-cw-danger">{error}</p>}
          {loading ? (
            <p className="text-[12px] text-cw-placeholder">Loading…</p>
          ) : cards.length === 0 ? (
            <p className="text-[12px] text-cw-placeholder">Nothing archived on this board.</p>
          ) : (
            cards.map((card) => (
              <div key={card.id} className="flex shrink-0 flex-col gap-[4px]">
                <button
                  type="button"
                  onClick={() => onSelect(card.id)}
                  className="w-full rounded-[14px] text-left"
                >
                  <TaskCardContent card={card} byId={byId} />
                </button>
                <div className="flex items-center gap-1.5 pl-[10px] text-[12px] font-medium text-cw-secondary">
                  <button
                    type="button"
                    disabled={busyId === card.id}
                    onClick={() => onRestore(card)}
                    className="hover:text-cw-text disabled:opacity-50"
                  >
                    {restoreLabel}
                  </button>
                  <span className="text-cw-placeholder">•</span>
                  <button
                    type="button"
                    disabled={busyId === card.id}
                    onClick={() => onDelete(card)}
                    className="hover:text-cw-danger disabled:opacity-50"
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Agents — the workspace's agents and their configuration. Functional for now; the
// screen gets its own design later.

const ROLE_LABELS: Record<AgentRole, string> = { architect: "Architect", coder: "Coder" }

/** Engines at least one live agent runs on — the only ones a missing CLI is a problem for. */
function enginesInUse(members: Member[]): Set<string> {
  const used = new Set<string>()
  for (const m of members) if (m.kind === "agent" && !m.archived && m.agent) used.add(m.agent.engine)
  return used
}

function workerLine(worker: WorkerStatus | null, inUse: Set<string>): { tone: "good" | "warn" | "bad"; text: string } {
  if (!worker || !worker.online) {
    return { tone: "bad", text: "Worker offline — nothing runs until you start it: npm run up (board + agents) or npm run worker:live" }
  }
  const engines = Object.entries(worker.engines)
  const missing = engines.filter(([e, v]) => !v && inUse.has(e)).map(([e]) => ENGINE_LABELS[e as AgentEngine] ?? e)
  const found = engines.filter(([, v]) => v).map(([e, v]) => `${ENGINE_LABELS[e as AgentEngine] ?? e} ${v}`)
  const memory = memoryLine(worker.memory)
  if (worker.mode === "stub") return { tone: "warn", text: "Worker online in stub mode — agents answer without a model (CS_AGENT_MODE=stub)" }
  if (missing.length > 0) {
    return { tone: "warn", text: `Worker online · ${found.join(" · ") || "no CLI found"} · missing: ${missing.join(", ")} — install and log in, the worker re-checks every minute` }
  }
  // The memory figure has a card of its own on the Agents page; here only its warning counts.
  if (memory.warn) return { tone: "warn", text: `Worker online · ${found.join(" · ") || "live"} · ${memory.text}` }
  return { tone: "good", text: `Worker online · ${found.join(" · ") || "live"}` }
}

/** "memory 1.3 GB (7 processes)", and the restart hint once it grows past the threshold. */
function memoryLine(memory: WorkerMemory | null): { warn: boolean; text: string } {
  if (!memory) return { warn: false, text: "" }
  const gb = (mb: number) => `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB`
  const base = `memory ${gb(memory.totalMb)} (${memory.processes} process${memory.processes === 1 ? "" : "es"})`
  const leftovers =
    memory.leftovers > 0
      ? `${memory.leftovers} orphaned agent process${memory.leftovers === 1 ? "" : "es"} on this Mac holding ${gb(memory.leftoverMb)} — not the worker's any more, kill them by hand`
      : ""
  if (memory.totalMb >= WORKER_MEMORY_WARN_MB) {
    return {
      warn: true,
      text: `${base} — more than a few agents need: quit and reopen Creative Space when no card is in work${leftovers ? `; ${leftovers}` : ""}`,
    }
  }
  return { warn: memory.leftovers > 0, text: leftovers ? `${base}; ${leftovers}` : base }
}

function StopRunButton({ runId, requested, onStopped }: { runId: number; requested: boolean; onStopped: () => void }) {
  const [busy, setBusy] = useState(false)
  const stop = async () => {
    setBusy(true)
    try {
      await api.cancelRun(runId)
      onStopped()
    } catch {
      // the run may have just finished; the next refetch shows it
    } finally {
      setBusy(false)
    }
  }
  return (
    <button
      type="button"
      aria-label="Stop"
      disabled={busy || requested}
      onClick={() => void stop()}
      title={requested ? "Stopping…" : "Stop this run; the card stays where it is"}
      className="absolute right-[7px] bottom-[7px] flex size-[26px] cursor-pointer items-center justify-center rounded-full bg-cw-danger disabled:cursor-default disabled:opacity-50"
    >
      <span className="inline-block size-2.5 rounded-[2px] bg-[#ffffff]" />
    </button>
  )
}

function AgentsView({
  agents,
  boards,
  worker,
  onEdit,
  onCreate,
}: {
  agents: Member[]
  boards: Board[]
  worker: WorkerStatus | null
  onEdit: (agent: Member) => void
  onCreate: () => void
}) {
  const boardsOf = (agent: Member) => boards.filter((b) => b.memberIds.includes(agent.id))
  const status = workerLine(worker, enginesInUse(agents))
  const coderIds = new Set(agents.filter((a) => a.agentRole === "coder").map((a) => a.id))
  const tasks = boards.flatMap((b) => b.columns.flatMap((c) => c.tasks))
  const running = new Map<string, Task>()
  for (const task of tasks) {
    if (task.agentStatus?.status === "running" && !running.has(task.agentStatus.agentId)) running.set(task.agentStatus.agentId, task)
  }
  const codersRunning = [...running.keys()].filter((id) => coderIds.has(id)).length
  const live = running.size
  const memory = worker?.online ? worker.memory : null
  const gb = (mb: number) => `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB`
  return (
    <div className="cw-scrollbar flex min-w-0 flex-1 flex-col overflow-y-auto px-5 pb-5 pt-1">
      <div className="flex w-full max-w-[820px] flex-col gap-4">
        {/* The worker: how it is, and what it weighs — the window's own status card. */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="flex flex-col gap-2 rounded-[20px] bg-cw-surface p-5">
            <span className="flex items-center gap-2 text-[13px] font-medium text-cw-secondary">
              <span
                className={cn(
                  "size-2 rounded-full",
                  status.tone === "good" && "cw-dot-live",
                  status.tone === "warn" && "bg-cw-wait",
                  status.tone === "bad" && "bg-cw-placeholder"
                )}
              />
              Worker
            </span>
            <span className="text-[32px] font-semibold leading-none tracking-[-0.02em] text-cw-text">
              {!worker?.online ? "offline" : worker.mode === "stub" ? "stub" : "online"}
              {worker?.online && (
                <span className="ml-1.5 text-[15px] font-medium text-cw-secondary">
                  · {live} live
                </span>
              )}
            </span>
            <p className="text-[12px] leading-[1.45] text-cw-secondary">
              {status.text}
              {status.tone !== "bad" && ` · ${codersRunning === 1 ? "1 coder" : `${codersRunning} coders`} running now`}
            </p>
          </div>
          <div className="flex flex-col gap-2 rounded-[20px] bg-cw-surface p-5">
            <span className="text-[13px] font-medium text-cw-secondary">Memory</span>
            <span className="text-[32px] font-semibold leading-none tracking-[-0.02em] text-cw-text">
              {memory ? gb(memory.totalMb) : "—"}
              {memory && (
                <span className="ml-1.5 text-[15px] font-medium text-cw-secondary">
                  · {memory.processes} process{memory.processes === 1 ? "" : "es"}
                </span>
              )}
            </span>
            <p className="text-[12px] leading-[1.45] text-cw-secondary">
              {memory
                ? memory.totalMb >= WORKER_MEMORY_WARN_MB
                  ? "More than a few agents need — quit and reopen Creative Space when no card is in work."
                  : memory.leftovers > 0
                    ? `${memory.leftovers} orphaned agent process${memory.leftovers === 1 ? "" : "es"} on this Mac holding ${gb(memory.leftoverMb)}.`
                    : "The worker and everything it started, measured with each heartbeat."
                : "Reported by the worker while it runs."}
            </p>
          </div>
        </div>

        <div className="flex flex-col rounded-[20px] bg-cw-surface">
          <div className="flex items-center justify-between gap-4 px-5 pt-4 pb-3">
            <h2 className="flex items-center gap-2 text-[15px] font-semibold text-cw-text">
              Agents
              {live > 0 && <span className="text-[13px] font-medium text-cw-live-text">{live} running</span>}
            </h2>
            <button
              type="button"
              onClick={onCreate}
              className="flex size-7 items-center justify-center rounded-[8px] text-lg leading-none text-cw-secondary hover:bg-cw-fill hover:text-cw-text"
              aria-label="New agent"
              title="New agent"
            >
              +
            </button>
          </div>
          {agents.length === 0 && (
            <p className="px-5 pb-5 text-[13px] text-cw-placeholder">
              No agents yet. Create an Architect and at least one Coder, then add them to a board.
            </p>
          )}
          <div className="flex flex-col">
            {agents.map((agent, index) => {
              const on = boardsOf(agent)
              const busy = running.get(agent.id)
              return (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => onEdit(agent)}
                  className={cn(
                    "group/agent flex w-full items-center gap-3.5 px-5 py-3 text-left hover:bg-cw-fill/60",
                    index === 0 && "border-t border-cw-border",
                    index === agents.length - 1 ? "rounded-b-[20px]" : "border-b border-cw-border"
                  )}
                >
                  <span className="relative flex shrink-0">
                    <Avatar initials={agent.initials} tone={agent.tone} size={36} />
                    <span
                      className={cn(
                        "absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-cw-surface",
                        busy ? "cw-dot-live cw-pulse" : "bg-cw-placeholder/50"
                      )}
                      title={busy ? `Running on “${busy.title}”` : "Idle"}
                    />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-[14px] font-semibold text-cw-text">{agent.name}</span>
                      <span className="shrink-0 text-[12px] text-cw-placeholder">@{agent.handle}</span>
                      <span className="shrink-0 rounded-full bg-cw-fill px-2 py-0.5 text-[10px] font-medium leading-none text-cw-secondary">
                        {agent.agentRole ? ROLE_LABELS[agent.agentRole] : "agent"}
                      </span>
                    </div>
                    <span className="cw-mono truncate text-[11px] text-cw-secondary">
                      {busy ? `${busy.title}` : agentConfigLabel(agent)}
                    </span>
                    <span className="truncate text-[11px] text-cw-placeholder">
                      {busy ? `${agentConfigLabel(agent)} · ` : ""}
                      {on.length === 0 ? "on no board" : `on ${on.map((b) => b.name).join(", ")}`}
                      {agent.agentRole === "architect" &&
                        ` · sorts ${boards.filter((b) => b.architectId === agent.id).map((b) =>
                          `${b.name}${!b.architectEnabled ? " (off)" : ""}${b.archived ? " (archived)" : ""}`
                        ).join(", ") || "no boards"}`}
                    </span>
                  </div>
                  <Icon src="/icons/edit.svg" size={14} className="shrink-0 text-cw-placeholder group-hover/agent:text-cw-secondary" />
                </button>
              )
            })}
          </div>
        </div>

        <p className="px-1 text-[12px] leading-[1.5] text-cw-placeholder">
          Each agent is a member with a role and its own engine, model, effort and instructions. Boards pick which
          agents take part and which Architect sorts their Ready queue; coders take their cards one after another —
          one coder at a time per repository, or up to a board’s “Max coders at once” with Parallel work, each in its
          own card’s worktree.
        </p>
      </div>
    </div>
  )
}

const MODEL_HINTS: Record<AgentEngine, string> = {
  claude: "opus, sonnet, haiku or a full model name — empty = the CLI's default",
  codex: "gpt-6-luna, gpt-6.1-sol, gpt-6-astra or another Codex model — empty = the CLI's default",
  stub: "ignored in stub mode",
}

function AgentEditModal({
  agent,
  worker,
  onClose,
  onSaved,
}: {
  agent: Member | null
  worker: WorkerStatus | null
  onClose: () => void
  onSaved: () => void
}) {
  const creating = agent === null
  const config = agent?.agent ?? null
  const [name, setName] = useState(agent?.name ?? "")
  const [handle, setHandle] = useState(agent?.handle ?? "")
  const [handleTouched, setHandleTouched] = useState(!creating)
  const [role, setRole] = useState<AgentRole>(agent?.agentRole ?? "coder")
  const [engine, setEngine] = useState<AgentEngine>(config?.engine ?? "claude")
  // A new agent opens as a Standard coder, so it starts with that tier's model and effort —
  // otherwise it would save as Standard and run on whatever the CLI defaults to.
  const [model, setModel] = useState(creating ? (TIER_DEFAULTS.claude.standard.model ?? "") : (config?.model ?? ""))
  const [effort, setEffort] = useState<AgentEffort | "">(
    creating ? TIER_DEFAULTS.claude.standard.effort : (config?.effort ?? "")
  )
  const [tier, setTier] = useState<AgentTier>(config?.tier ?? "standard")
  const tierDefaults = TIER_DEFAULTS[engine][tier]
  const offDefaults = (model.trim() || null) !== tierDefaults.model || effort !== tierDefaults.effort
  const applyTier = (nextEngine: AgentEngine, nextTier: AgentTier) => {
    const defaults = TIER_DEFAULTS[nextEngine][nextTier]
    setModel(defaults.model ?? "")
    setEffort(defaults.effort)
  }
  // On an engine switch a coder's model follows only if it is still the old engine's default
  // for its tier: `haiku` means nothing to Codex. A model typed by hand is left alone.
  const changeEngine = (next: AgentEngine) => {
    if (role === "coder" && (model.trim() || null) === TIER_DEFAULTS[engine][tier].model) {
      setModel(TIER_DEFAULTS[next][tier].model ?? "")
    }
    setEngine(next)
  }
  const [maxTurns, setMaxTurns] = useState(config?.maxTurns ? String(config.maxTurns) : "")
  const [runTimeout, setRunTimeout] = useState(config?.runTimeoutMinutes ? String(config.runTimeoutMinutes) : "")
  const [description, setDescription] = useState(config?.description ?? "")
  const [instructions, setInstructions] = useState(config?.instructions ?? "")
  const [tone, setTone] = useState<AvatarTone>(agent?.tone ?? "blue")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const engineMissing = !!worker && worker.online && worker.mode === "live" && engine in worker.engines && !worker.engines[engine]

  const canSave = name.trim().length > 0 && !busy

  const submit = async () => {
    if (!canSave) return
    setBusy(true)
    setError(null)
    const input: AgentInput = {
      name: name.trim(),
      handle: handle.trim() || undefined,
      role,
      engine,
      model: model.trim() || null,
      effort: effort || null,
      tier: role === "coder" ? tier : null,
      maxTurns: maxTurns.trim() ? Number(maxTurns) : null,
      runTimeoutMinutes: runTimeout.trim() ? Number(runTimeout) : null,
      description: description.trim(),
      instructions: instructions.trim(),
      tone,
    }
    try {
      if (agent) await api.updateAgent(agent.id, input)
      else await api.createAgent(input)
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the agent")
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!agent) return
    setBusy(true)
    setError(null)
    try {
      await api.removeAgent(agent.id)
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the agent")
      setBusy(false)
      setConfirmRemove(false)
    }
  }

  const selectClass =
    "w-full appearance-none rounded-[10px] border border-transparent bg-cw-fill px-3 py-2.5 pr-9 text-[13px] text-cw-text outline-none focus:border-cw-border focus:bg-cw-surface"

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-cw-scrim backdrop-blur-[4px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-edit-title"
      onClick={onClose}
    >
      <div
        className="cw-modal-shadow flex max-h-[min(760px,92vh)] w-[520px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[20px] bg-cw-surface"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-cw-border py-4 pl-5 pr-4">
          <h2 id="agent-edit-title" className="text-[17px] font-semibold tracking-[-0.01em] text-cw-text">
            {creating ? "New agent" : "Agent"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex size-7 items-center justify-center rounded-full bg-cw-fill text-base font-semibold text-cw-secondary hover:bg-cw-fill-strong"
            aria-label="Close"
          >
            ×
          </button>
        </div>
        <form
          className="cw-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <div className="flex items-center gap-3">
            <Avatar initials={name.trim() ? initialsOfName(name) : "?"} tone={tone} size={40} />
            <div className="flex flex-wrap items-center gap-1.5">
              {AVATAR_TONES.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTone(t)}
                  title={t}
                  aria-label={`Color ${t}`}
                  className={cn(
                    "size-5 rounded-full border-2",
                    tone === t ? "border-cw-text" : "border-transparent hover:border-cw-border"
                  )}
                  style={{ backgroundColor: AVATAR_STYLES[t].bg }}
                />
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Name</span>
              <input
                autoFocus
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  if (!handleTouched) setHandle(slugHandle(event.target.value))
                }}
                className={inputClass}
                placeholder="e.g. Coder (fast)"
              />
            </label>
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Handle</span>
              <input
                value={handle}
                onChange={(event) => {
                  setHandleTouched(true)
                  setHandle(event.target.value)
                }}
                className={inputClass}
                placeholder="coder_fast"
                spellCheck={false}
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Role</span>
              <div className="relative">
                <select value={role} onChange={(event) => setRole(event.target.value as AgentRole)} className={selectClass}>
                  <option value="coder">Coder — implements cards</option>
                  <option value="architect">Architect — plans, dispatches, reviews</option>
                </select>
                <Icon src="/icons/chevron-down.svg" size={16} className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2" />
              </div>
            </label>
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Engine</span>
              <div className="relative">
                <select value={engine} onChange={(event) => changeEngine(event.target.value as AgentEngine)} className={selectClass}>
                  <option value="claude">Claude Code</option>
                  <option value="codex">Codex CLI</option>
                  <option value="stub">Stub (no model)</option>
                </select>
                <Icon src="/icons/chevron-down.svg" size={16} className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2" />
              </div>
            </label>
          </div>

          {role === "coder" && (
            <div className="flex w-full flex-col gap-1.5">
              <span className="flex items-center justify-between">
                <label htmlFor="agent-tier" className="text-xs font-semibold text-cw-secondary">
                  Tier
                </label>
                {offDefaults && (
                  <button
                    type="button"
                    onClick={() => applyTier(engine, tier)}
                    className="text-[11px] font-semibold text-cw-accent hover:underline"
                  >
                    Use defaults
                  </button>
                )}
              </span>
              <div className="relative">
                <select
                  id="agent-tier"
                  value={tier}
                  onChange={(event) => {
                    const next = event.target.value as AgentTier
                    setTier(next)
                    applyTier(engine, next)
                  }}
                  className={selectClass}
                >
                  {AGENT_TIERS.map((level) => {
                    const defaults = TIER_DEFAULTS[engine][level]
                    return (
                      <option key={level} value={level}>
                        {TIER_LABELS[level]} — {defaults.model ? `${defaults.model}, ` : ""}
                        {EFFORT_LABELS[defaults.effort].toLowerCase()} effort
                      </option>
                    )
                  })}
                </select>
                <Icon src="/icons/chevron-down.svg" size={16} className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2" />
              </div>
              <span className="text-[11px] leading-[1.4] text-cw-placeholder">
                How capable and how costly this coder is. Picking a tier fills Model and Effort below; both stay
                editable.
              </span>
            </div>
          )}

          <div className="grid grid-cols-[1fr_124px_84px_96px] gap-3">
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Model</span>
              <input
                value={model}
                onChange={(event) => setModel(event.target.value)}
                className={inputClass}
                placeholder="default"
                spellCheck={false}
              />
            </label>
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Effort</span>
              <div className="relative">
                <select
                  value={effort}
                  onChange={(event) => setEffort(event.target.value as AgentEffort | "")}
                  className={selectClass}
                >
                  <option value="">Default</option>
                  {AGENT_EFFORTS.map((level) => (
                    <option key={level} value={level}>
                      {EFFORT_LABELS[level]}
                    </option>
                  ))}
                </select>
                <Icon src="/icons/chevron-down.svg" size={16} className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2" />
              </div>
            </label>
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Max turns</span>
              <input
                value={maxTurns}
                onChange={(event) => setMaxTurns(event.target.value.replace(/[^0-9]/g, ""))}
                className={inputClass}
                placeholder="200"
                inputMode="numeric"
              />
            </label>
            <label className="flex w-full flex-col gap-1.5">
              <span className="text-xs font-semibold text-cw-secondary">Timeout, min</span>
              <input
                value={runTimeout}
                onChange={(event) => setRunTimeout(event.target.value.replace(/[^0-9]/g, ""))}
                className={inputClass}
                placeholder={String(RUN_TIMEOUT_MINUTES.default)}
                inputMode="numeric"
              />
            </label>
          </div>
          <span className="-mt-2 text-[11px] leading-[1.4] text-cw-placeholder">
            {MODEL_HINTS[engine]}. Effort: Claude Code low / medium / high / max; Codex low / medium / high / xhigh
            (Max). Which levels exist depends on the model. Timeout: how long one run may take before the worker stops
            it, {RUN_TIMEOUT_MINUTES.min}–{RUN_TIMEOUT_MINUTES.max} min.
          </span>
          {engineMissing && (
            <span className="-mt-2 text-[11px] leading-[1.4] font-medium text-cw-wait-text">
              The worker could not find {ENGINE_LABELS[engine]} on this computer — runs of this agent will fail until it is
              installed and logged in ({engine === "claude" ? "npm i -g @anthropic-ai/claude-code, then claude" : "npm i -g @openai/codex, then codex login"}).
            </span>
          )}

          <label className="flex w-full flex-col gap-1.5">
            <span className="text-xs font-semibold text-cw-secondary">What this agent is for</span>
            <input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              className={inputClass}
              placeholder={role === "coder" ? "e.g. Small UI fixes, fast and cheap" : "e.g. Plans, dispatches the queue, reviews"}
            />
            <span className="text-[11px] leading-[1.4] text-cw-placeholder">
              One line. The Architect reads it when it decides which coder takes a card.
            </span>
          </label>

          <label className="flex w-full flex-col gap-1.5">
            <span className="text-xs font-semibold text-cw-secondary">Instructions</span>
            <textarea
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              rows={5}
              className={cn(inputClass, "resize-y leading-[1.45]")}
              placeholder="Extra rules for this agent, appended to its role prompt. e.g. Never touch src/components/kanban-app.tsx without asking. Always run npm run typecheck before committing."
            />
          </label>

          {error && <p className="text-[12px] font-medium text-cw-danger">{error}</p>}
        </form>

        <div className="flex items-center justify-between gap-2 border-t border-cw-border px-5 py-4">
          <div>
            {agent && !confirmRemove && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmRemove(true)}
                className="text-[13px] font-semibold text-cw-danger hover:underline disabled:opacity-50"
              >
                Remove agent
              </button>
            )}
            {agent && confirmRemove && (
              <span className="flex items-center gap-2 text-[12px] text-cw-secondary">
                Off every board, tags removed?
                <button type="button" disabled={busy} onClick={() => void remove()} className="font-semibold text-cw-danger hover:underline">
                  Yes, remove
                </button>
                <button type="button" onClick={() => setConfirmRemove(false)} className="font-semibold text-cw-text hover:underline">
                  No
                </button>
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="whitespace-nowrap rounded-full bg-cw-fill px-4 py-2.5 text-[13px] font-semibold text-cw-text hover:bg-cw-fill-strong"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!canSave}
              onClick={() => void submit()}
              className="whitespace-nowrap rounded-full bg-cw-accent px-4 py-2.5 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover disabled:opacity-50"
            >
              {busy ? "Saving…" : creating ? "Create agent" : "Save changes"}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Mirrors the server: "Coder (fast)" → "CF". */
function initialsOfName(name: string): string {
  const parts = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const letters = parts.length >= 2 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] ?? name.trim()).slice(0, 2)
  return letters.toUpperCase()
}

/** Mirrors the server: "Coder (fast)" → "coder_fast". */
function slugHandle(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32)
}

// ---------------------------------------------------------------------------
// Board viewport — columns stretch to fill the width and never shrink below
// 300px; when they don't fit, the board scrolls sideways and empty space can be
// dragged with the mouse to pan (cards keep their own drag-and-drop).

function BoardScroller({
  children,
  onClearSelection,
}: {
  children: React.ReactNode
  onClearSelection: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const pan = useRef<{ pointerId: number; startX: number; startLeft: number } | null>(null)
  const background = useBackgroundClick(onClearSelection)

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    background.onPointerDown(event)
    if (event.button !== 0 || !ref.current) return
    if (ref.current.scrollWidth <= ref.current.clientWidth) return
    const target = event.target as HTMLElement
    if (target.closest("button, input, textarea, select, a, [role='button'], [data-column-handle]")) return
    pan.current = { pointerId: event.pointerId, startX: event.clientX, startLeft: ref.current.scrollLeft }
    ref.current.setPointerCapture(event.pointerId)
    ref.current.classList.add("cursor-grabbing", "select-none")
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!pan.current || !ref.current || event.pointerId !== pan.current.pointerId) return
    ref.current.scrollLeft = pan.current.startLeft - (event.clientX - pan.current.startX)
  }

  const endPan = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!pan.current || !ref.current || event.pointerId !== pan.current.pointerId) return
    pan.current = null
    try {
      ref.current.releasePointerCapture(event.pointerId)
    } catch {
      // capture already released
    }
    ref.current.classList.remove("cursor-grabbing", "select-none")
  }

  return (
    <div
      ref={ref}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPan}
      onPointerCancel={endPan}
      onClick={background.onClick}
      className="cw-hscroll flex min-w-0 flex-1 gap-3 overflow-x-auto overflow-y-hidden px-5 pb-5 pt-1"
    >
      {children}
    </div>
  )
}

// ---------------------------------------------------------------------------
// The app

export function KanbanApp() {
  const [state, setState] = useState<BoardState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  /** Latest heartbeat from the agent worker (SSE); null until the first state load. */
  const [worker, setWorker] = useState<WorkerStatus | null>(null)
  const workerSeen = useRef(0)
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null)
  const [selection, setSelection] = useState<Record<string, Selection>>({})
  const [thread, setThread] = useState<TaskThread | null>(null)
  const [search, setSearch] = useState("")
  const [modal, setModal] = useState<ModalState | null>(null)
  const [boardDialog, setBoardDialog] = useState<
    { mode: "edit" | "archive" | "delete"; board: Board } | { mode: "create"; board: null } | null
  >(null)
  const [restoringBoardId, setRestoringBoardId] = useState<string | null>(null)
  const [archiveColumn, setArchiveColumn] = useState<ColumnView | null>(null)
  const [archiveBusy, setArchiveBusy] = useState(false)
  const [deleteColumn, setDeleteColumn] = useState<ColumnView | null>(null)
  const [deleteColumnBusy, setDeleteColumnBusy] = useState(false)
  const [deleteColumnError, setDeleteColumnError] = useState<string | null>(null)
  /** "board" shows the lists, "archive" the board's archived cards, "agents" the workspace's agents. */
  const [view, setView] = useState<"board" | "archive" | "agents">("board")
  const [agentDialog, setAgentDialog] = useState<{ agent: Member | null } | null>(null)
  const [archived, setArchived] = useState<{ boardId: string; tasks: Task[] } | null>(null)
  const [archivedError, setArchivedError] = useState<string | null>(null)
  const [archivedBusyId, setArchivedBusyId] = useState<string | null>(null)
  const [boardBusy, setBoardBusy] = useState(false)
  const [boardError, setBoardError] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState<SettingsTab | null>(null)
  const [activeCard, setActiveCard] = useState<CardView | null>(null)
  const [activeCardWidth, setActiveCardWidth] = useState<number | null>(null)
  // Gate @dnd-kit until after hydration so SSR HTML matches the first client paint.
  const dndReady = useSyncExternalStore(subscribeNoop, getClientTrue, getServerFalse)
  const [draftMessage, setDraftMessage] = useState("")
  /** Images pasted into the composer, shown as thumbnails until the message is sent. */
  const [draftImages, setDraftImages] = useState<string[]>([])
  const [mentionIndex, setMentionIndex] = useState(0)
  const [sending, setSending] = useState(false)
  const [localColumns, setLocalColumnsState] = useState<ColumnView[] | null>(null)
  const localColumnsRef = useRef<ColumnView[] | null>(null)
  /** True for one frame after a card changed column mid-drag; see handleDragOver. */
  const justCrossed = useRef(false)
  const panelScrollRef = useRef<HTMLDivElement>(null)
  const atBottomRef = useRef(false)
  const justSentRef = useRef(false)
  /** The card whose chat the panel shows, and how many messages it had; -1 until its thread loads. */
  const chatSeenRef = useRef<{ taskId: string | null; count: number }>({ taskId: null, count: -1 })
  const selectedTaskRef = useRef<string | null>(null)

  const setLocalColumns = useCallback((next: ColumnView[] | null) => {
    localColumnsRef.current = next
    setLocalColumnsState(next)
  }, [])

  // --- data loading ---------------------------------------------------------

  const refreshState = useCallback(async () => {
    try {
      const next = await api.state()
      setState(next)
      setLoadError(null)
      if (next.worker) {
        setWorker(next.worker)
        if (next.worker.online) workerSeen.current = Date.now()
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load the board")
    }
  }, [])

  const refreshThread = useCallback(async (taskId: string | null) => {
    if (!taskId) {
      setThread(null)
      return
    }
    try {
      const next = await api.thread(taskId)
      // The user may have switched tasks while we were fetching.
      if (selectedTaskRef.current === taskId) setThread(next)
    } catch {
      if (selectedTaskRef.current === taskId) setThread(null)
    }
  }, [])

  useEffect(() => {
    // Initial load + subscription to the board's change stream (external system).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshState()

    let timer: ReturnType<typeof setTimeout> | null = null
    const source = new EventSource("/api/events")
    source.onmessage = (event) => {
      let payload: { type?: string; scope?: string; taskId?: string; status?: WorkerStatus } = {}
      try {
        payload = JSON.parse(event.data)
      } catch {
        return
      }
      if (payload.type === "worker" && payload.status) {
        workerSeen.current = Date.now()
        setWorker(payload.status)
        return
      }
      if (payload.type !== "change") return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        void refreshState()
        const open = selectedTaskRef.current
        if (open && (!payload.taskId || payload.taskId === open || payload.scope === "board")) {
          void refreshThread(open)
        }
      }, 120)
    }
    // No heartbeat for a while → the worker is gone; say so without waiting for a refetch.
    const stale = setInterval(() => {
      if (workerSeen.current && Date.now() - workerSeen.current > 15000) {
        setWorker((prev) => (prev && prev.online ? { ...prev, online: false } : prev))
      }
    }, 5000)
    return () => {
      if (timer) clearTimeout(timer)
      clearInterval(stale)
      source.close()
    }
  }, [refreshState, refreshThread])

  // `/?task=t_…` (or `/?task=BI-12`) — what a notification links to: open that card, on its
  // board, once, then take the parameter out of the address bar so a reload is just the board.
  const deepLinked = useRef(false)
  useEffect(() => {
    if (deepLinked.current || !state) return
    deepLinked.current = true
    const wanted = new URLSearchParams(window.location.search).get("task")?.trim().toLowerCase()
    if (!wanted) return
    for (const board of state.boards) {
      for (const column of board.columns) {
        const task = column.tasks.find(
          (t) => t.id.toLowerCase() === wanted || taskRef(board.key, t.number)?.toLowerCase() === wanted
        )
        if (!task) continue
        // eslint-disable-next-line react-hooks/set-state-in-effect -- the address bar is external state
        setActiveBoardId(board.id)
        setSelection((prev) => ({ ...prev, [board.id]: { selectedId: task.id, panelOpen: true } }))
        break
      }
    }
    window.history.replaceState(null, "", window.location.pathname)
  }, [state])

  // --- derived --------------------------------------------------------------

  const members = useMemo(() => state?.members ?? [], [state])
  const byId = useMemo(() => new Map(members.map((m) => [m.id, m])), [members])
  const byHandle = useMemo(() => new Map(members.map((m) => [m.handle.toLowerCase(), m])), [members])

  const liveBoards = useMemo(() => (state?.boards ?? []).filter((b) => !b.archived), [state])
  /** Agents with a run in flight right now, across the boards — the sidebar's "N live". */
  const agentsLive = useMemo(() => {
    const ids = new Set<string>()
    for (const board of state?.boards ?? []) {
      for (const column of board.columns) {
        for (const task of column.tasks) {
          if (task.agentStatus?.status === "running") ids.add(task.agentStatus.agentId)
        }
      }
    }
    return ids.size
  }, [state])
  const archivedBoards = useMemo(() => (state?.boards ?? []).filter((b) => b.archived), [state])

  // An archived board still opens when asked for by id (a link from a notification);
  // with nothing asked for, the first live board does.
  const activeBoard: Board | null = useMemo(() => {
    if (!state) return null
    return state.boards.find((b) => b.id === activeBoardId) ?? liveBoards[0] ?? null
  }, [state, activeBoardId, liveBoards])

  const boardRunning = activeBoard?.columns.some((column) =>
    column.tasks.some((task) => task.agentStatus?.status === "running")
  ) ?? false

  useEffect(() => {
    if (!boardRunning) return

    const icons = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'))
    const originals = icons.map((icon) => ({
      icon,
      href: icon.getAttribute("href"),
      type: icon.getAttribute("type"),
      sizes: icon.getAttribute("sizes"),
    }))
    const fallback = icons.length ? null : document.createElement("link")
    if (fallback) {
      fallback.rel = "icon"
      document.head.appendChild(fallback)
      icons.push(fallback)
    }
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="13" fill="#22c55e" stroke="white" stroke-width="3"/></svg>'
    for (const icon of icons) {
      icon.href = `data:image/svg+xml,${encodeURIComponent(svg)}`
      icon.type = "image/svg+xml"
      icon.setAttribute("sizes", "any")
    }

    return () => {
      for (const { icon, ...attributes } of originals) {
        for (const [name, value] of Object.entries(attributes)) {
          if (value === null) icon.removeAttribute(name)
          else icon.setAttribute(name, value)
        }
      }
      fallback?.remove()
    }
  }, [boardRunning])

  const boardSelection: Selection = (activeBoard && selection[activeBoard.id]) || {
    selectedId: null,
    panelOpen: false,
  }
  const { selectedId, panelOpen } = boardSelection

  const updateSelection = useCallback(
    (patch: Partial<Selection>) => {
      if (!activeBoard) return
      setSelection((prev) => ({
        ...prev,
        [activeBoard.id]: { ...(prev[activeBoard.id] ?? { selectedId: null, panelOpen: false }), ...patch },
      }))
      // A different task (or a closed panel) starts with an empty composer.
      setDraftMessage("")
      setDraftImages([])
      setMentionIndex(0)
    },
    [activeBoard]
  )

  const selectedTask: Task | null = useMemo(() => {
    if (!activeBoard || !selectedId) return null
    for (const column of activeBoard.columns) {
      const task = column.tasks.find((t) => t.id === selectedId)
      if (task) return task
    }
    // An archived card is not in any list, but it can still be open in the panel.
    if (archived?.boardId !== activeBoard.id) return null
    return archived.tasks.find((t) => t.id === selectedId) ?? null
  }, [activeBoard, selectedId, archived])

  const openTaskId = panelOpen && selectedTask ? selectedTask.id : null

  // Looking at a card that waits for you clears its dot on the board's tile.
  useEffect(() => {
    if (!openTaskId || !selectedTask?.needsOwner || !state) return
    const open = state.boards.flatMap((b) => b.columns.flatMap((c) => c.tasks))
    markNeedsOwnerSeen(selectedTask, open)
  }, [openTaskId, selectedTask, state])

  useEffect(() => {
    selectedTaskRef.current = openTaskId
    // Fetch the thread of the task that just opened (external system).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshThread(openTaskId)
  }, [openTaskId, refreshThread])

  /** Titles of the board's open cards (not in Review / Done) by id — for "waits for …" labels.
   *  A card with its own worktree is open until it is released (store.ts `isBlocked`): in
   *  Review it still is, unless Review frees the queue. */
  const openCardTitles = useMemo(() => {
    const map = new Map<string, string>()
    for (const column of activeBoard?.columns ?? []) {
      if (column.role === "done") continue
      for (const task of column.tasks) {
        if (column.role === "review" && (!task.worktree || activeBoard?.queueRelease === "review")) continue
        map.set(task.id, task.title)
      }
    }
    return map
  }, [activeBoard])
  const allCardTitles = useMemo(() => {
    const map = new Map<string, string>()
    for (const column of activeBoard?.columns ?? []) for (const task of column.tasks) map.set(task.id, task.title)
    return map
  }, [activeBoard])
  const waitingFor = useCallback(
    (task: Task) => task.blockedBy.map((id) => openCardTitles.get(id)).filter((t): t is string => !!t),
    [openCardTitles]
  )

  /**
   * The split an agent made: a card's parent and its children, both with the column they
   * sit in. Built from the board's columns only — an archived parent or child drops out of
   * the panel by itself, which is what we want.
   */
  const cardsOnBoard = useMemo(() => {
    const map = new Map<string, { title: string; column: string }>()
    for (const column of activeBoard?.columns ?? []) {
      for (const task of column.tasks) map.set(task.id, { title: task.title, column: column.title })
    }
    return map
  }, [activeBoard])
  const childrenOf = useMemo(() => {
    const map = new Map<string, Array<{ id: string; title: string; column: string }>>()
    for (const column of activeBoard?.columns ?? []) {
      for (const task of column.tasks) {
        if (!task.parentId) continue
        const list = map.get(task.parentId) ?? []
        list.push({ id: task.id, title: task.title, column: column.title })
        map.set(task.parentId, list)
      }
    }
    return map
  }, [activeBoard])

  const serverColumns: ColumnView[] = useMemo(() => {
    if (!activeBoard) return []
    const needle = search.trim().toLowerCase()
    const boardKey = activeBoard.key
    // The same rule as `queueHeld` in the store: a card with an agent on it in In progress
    // (and, unless the Architect's approval releases the queue, in Review) holds Ready — with
    // Parallel work, once `maxCoders` of them do.
    const holding: ColumnRole[] =
      activeBoard.queueRelease === "review" ? ["in_progress"] : ["in_progress", "review"]
    const slots = activeBoard.parallelWork ? activeBoard.maxCoders : 1
    const held =
      activeBoard.oneCardAtATime &&
      activeBoard.columns
        .filter((c) => holding.includes(c.role))
        .flatMap((c) => c.tasks)
        .filter((task) => task.assigneeIds.some((id) => byId.get(id)?.kind === "agent")).length >= slots
    return activeBoard.columns.map((column) => ({
      id: column.id,
      title: column.title,
      role: column.role,
      cards: column.tasks
        .filter((task) => matchesSearch(task, boardKey, needle))
        .map((task) => ({
          ...task,
          ref: taskRef(boardKey, task.number),
          assignees: task.assigneeIds.map((id) => byId.get(id)).filter((m): m is Member => !!m),
          selected: task.id === selectedId && panelOpen,
          waitingFor: waitingFor(task),
          queueHeld: held && column.role === "ready",
        })),
    }))
  }, [activeBoard, byId, selectedId, panelOpen, search, waitingFor])

  const columns = localColumns ?? serverColumns

  // --- archive --------------------------------------------------------------

  const archiveBoardId = view === "archive" ? activeBoard?.id ?? null : null
  const archivedCount = activeBoard?.archivedCount ?? 0

  const loadArchived = useCallback(async (boardId: string) => {
    try {
      const result = await api.archivedTasks(boardId)
      setArchived({ boardId, tasks: result.tasks })
      setArchivedError(null)
    } catch (err) {
      setArchivedError(err instanceof Error ? err.message : "Could not load the archive")
    }
  }, [])

  useEffect(() => {
    // Archived cards are not part of /api/state — fetch them while the view is open,
    // and again whenever the board's archived count changes (external system).
    if (!archiveBoardId) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadArchived(archiveBoardId)
  }, [archiveBoardId, archivedCount, loadArchived])

  // Cards of another board (or of a closed archive) are not shown while the new ones load.
  const archivedTasks = archived && archived.boardId === archiveBoardId ? archived.tasks : null

  const archivedCards: CardView[] = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const boardKey = activeBoard?.key ?? ""
    return (archivedTasks ?? [])
      .filter((task) => matchesSearch(task, boardKey, needle))
      .map((task) => ({
        ...task,
        ref: taskRef(boardKey, task.number),
        assignees: task.assigneeIds.map((id) => byId.get(id)).filter((m): m is Member => !!m),
        selected: task.id === selectedId && panelOpen,
        waitingFor: [],
      }))
  }, [archivedTasks, activeBoard, byId, selectedId, panelOpen, search])

  const boardMembers = useMemo(
    () => (activeBoard ? activeBoard.memberIds.map((id) => byId.get(id)).filter((m): m is Member => !!m) : []),
    [activeBoard, byId]
  )

  // --- drag & drop ----------------------------------------------------------

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }))

  const handleDragStart = (event: DragStartEvent) => {
    if (event.active.data.current?.type === "column") return
    justCrossed.current = false
    const base = localColumnsRef.current ?? serverColumns
    setLocalColumns(base)
    setActiveCard(findCard(base, String(event.active.id)) ?? null)

    const target =
      event.activatorEvent.target instanceof Element ? event.activatorEvent.target.closest("button") : null
    const width =
      target?.getBoundingClientRect().width ??
      event.active.rect.current.initial?.width ??
      event.active.rect.current.translated?.width ??
      null
    setActiveCardWidth(width)
  }

  const handleDragOver = (event: DragOverEvent) => {
    const { active, over } = event
    if (!over || active.data.current?.type === "column") return
    const activeId = String(active.id)
    const overId = String(over.id)
    if (activeId === overId) return

    const prev = localColumnsRef.current ?? serverColumns
    const activeColumnId = findColumnId(prev, activeId)
    const overColumnId = findColumnId(prev, overId)
    if (!activeColumnId || !overColumnId) return
    const sourceIndex = prev.findIndex((column) => column.id === activeColumnId)
    const destIndex = prev.findIndex((column) => column.id === overColumnId)
    if (sourceIndex < 0 || destIndex < 0) return

    // Inside one column the sortable strategy already shifts the cards visually; the real
    // reorder happens on drop. Reordering state here too makes the layout and `over` chase
    // each other on fast drags until React gives up ("Maximum update depth exceeded").
    if (activeColumnId === overColumnId) return

    const sourceCards = [...prev[sourceIndex].cards]
    const destCards = [...prev[destIndex].cards]
    const cardIndex = sourceCards.findIndex((card) => card.id === activeId)
    if (cardIndex < 0) return
    const [moved] = sourceCards.splice(cardIndex, 1)
    const overCardIndex = destCards.findIndex((card) => card.id === overId)
    let insertAt: number
    if (overId === overColumnId) {
      insertAt = destCards.length
    } else if (overCardIndex >= 0) {
      const isBelowOverItem =
        active.rect.current.translated && active.rect.current.translated.top > over.rect.top + over.rect.height
      insertAt = overCardIndex + (isBelowOverItem ? 1 : 0)
    } else {
      insertAt = destCards.length
    }
    destCards.splice(Math.min(insertAt, destCards.length), 0, moved)
    // Let the layout settle for a frame after a crossing before reacting to `over` again
    // (dnd-kit's own multi-container recipe), otherwise a fast drag can ping-pong between columns.
    if (justCrossed.current) return
    justCrossed.current = true
    requestAnimationFrame(() => {
      justCrossed.current = false
    })
    setLocalColumns(
      prev.map((column, index) => {
        if (index === sourceIndex) return { ...column, cards: sourceCards }
        if (index === destIndex) return { ...column, cards: destCards }
        return column
      })
    )
  }

  const persistMove = async (taskId: string, columnId: string, position: number) => {
    try {
      await api.updateTask(taskId, { columnId, position })
      await refreshState()
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not move the task")
      await refreshState()
    } finally {
      setLocalColumns(null)
    }
  }

  const persistColumnMove = async (columnId: string, position: number) => {
    try {
      await api.updateColumn(columnId, { position })
      await refreshState()
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not move the list")
      await refreshState()
    } finally {
      setLocalColumns(null)
    }
  }

  const handleColumnDragEnd = ({ active, over }: DragEndEvent) => {
    const cols = localColumnsRef.current ?? serverColumns
    const fromIndex = cols.findIndex((column) => COLUMN_DRAG_PREFIX + column.id === active.id)
    const toIndex = over ? cols.findIndex((column) => COLUMN_DRAG_PREFIX + column.id === over.id) : -1
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return
    setLocalColumns(arrayMove(cols, fromIndex, toIndex))
    void persistColumnMove(cols[fromIndex].id, toIndex)
  }

  const handleDragEnd = (event: DragEndEvent) => {
    if (event.active.data.current?.type === "column") {
      handleColumnDragEnd(event)
      return
    }
    const { active, over } = event
    setActiveCard(null)
    setActiveCardWidth(null)
    const activeId = String(active.id)
    let cols = localColumnsRef.current ?? serverColumns

    if (over) {
      const overId = String(over.id)
      const columnId = findColumnId(cols, activeId)
      const overColumnId = findColumnId(cols, overId)
      if (columnId && overColumnId && columnId === overColumnId && activeId !== overId) {
        const columnIndex = cols.findIndex((column) => column.id === columnId)
        const cards = cols[columnIndex].cards
        const oldIndex = cards.findIndex((card) => card.id === activeId)
        const newIndex = overId === overColumnId ? cards.length - 1 : cards.findIndex((card) => card.id === overId)
        if (oldIndex >= 0 && newIndex >= 0 && oldIndex !== newIndex) {
          cols = cols.map((column, index) =>
            index === columnIndex ? { ...column, cards: arrayMove(cards, oldIndex, newIndex) } : column
          )
        }
      }
    }

    const target = cols.find((column) => column.cards.some((card) => card.id === activeId))
    if (!target) {
      setLocalColumns(null)
      return
    }
    const index = target.cards.findIndex((card) => card.id === activeId)
    const before = serverColumns.find((column) => column.cards.some((card) => card.id === activeId))
    const beforeIndex = before ? before.cards.findIndex((card) => card.id === activeId) : -1
    if (before && before.id === target.id && beforeIndex === index) {
      setLocalColumns(null)
      return
    }
    setLocalColumns(cols)
    void persistMove(activeId, target.id, index)
  }

  const handleDragCancel = () => {
    setActiveCard(null)
    setActiveCardWidth(null)
    setLocalColumns(null)
  }

  // --- chat -----------------------------------------------------------------

  const mentionCandidates = useMemo(() => {
    const seen = new Map<string, Member>()
    for (const member of boardMembers) seen.set(member.id, member)
    if (selectedTask) {
      for (const id of selectedTask.assigneeIds) {
        const member = byId.get(id)
        if (member) seen.set(member.id, member)
      }
    }
    return Array.from(seen.values()).filter((member) => member.id !== state?.me.id)
  }, [boardMembers, selectedTask, byId, state?.me.id])

  const mentionQuery = getMentionQuery(draftMessage)
  const filteredMentions =
    mentionQuery == null
      ? []
      : mentionCandidates.filter(
          (member) =>
            member.handle.toLowerCase().startsWith(mentionQuery) ||
            member.name.toLowerCase().startsWith(mentionQuery) ||
            member.initials.toLowerCase().startsWith(mentionQuery)
        )

  const messages: Message[] = thread && thread.task.id === openTaskId ? thread.messages : []
  const runs: Run[] = thread && thread.task.id === openTaskId ? thread.runs : []

  // The panel is one scroll: a card opens at the top (title and description), and the scroll
  // follows a new message only when the reader was already at the bottom or just sent it.
  const threadReady = thread?.task.id === openTaskId
  useEffect(() => {
    const el = panelScrollRef.current
    const seen = chatSeenRef.current
    if (!el || !openTaskId) {
      chatSeenRef.current = { taskId: null, count: -1 }
      return
    }
    if (seen.taskId !== openTaskId) {
      el.scrollTop = 0
      chatSeenRef.current = { taskId: openTaskId, count: threadReady ? messages.length : -1 }
      atBottomRef.current = isNearBottom(el)
      return
    }
    if (!threadReady) return
    if (seen.count < 0) {
      // The thread of the card just opened has loaded: stay on top.
      seen.count = messages.length
      atBottomRef.current = isNearBottom(el)
      return
    }
    if (messages.length > seen.count && (atBottomRef.current || justSentRef.current)) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
    }
    seen.count = messages.length
    justSentRef.current = false
  }, [messages.length, openTaskId, threadReady])

  const insertMention = (member: Member) => {
    setDraftMessage((prev) =>
      prev.replace(/(?:^|\s)@([\w]*)$/, (match) => {
        const prefix = match.startsWith(" ") ? " " : ""
        return `${prefix}@${member.handle} `
      })
    )
    setMentionIndex(0)
  }

  const sendMessage = async () => {
    const text = joinImages(draftMessage, draftImages)
    if (!text || !openTaskId || sending) return
    setSending(true)
    try {
      await api.sendMessage(openTaskId, text)
      justSentRef.current = true
      setDraftMessage("")
      setDraftImages([])
      setMentionIndex(0)
      await refreshThread(openTaskId)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not send the message")
    } finally {
      setSending(false)
    }
  }

  // --- board switching & modal ----------------------------------------------

  const switchBoard = (boardId: string) => {
    if (boardId === activeBoardId) return
    setActiveCard(null)
    setActiveCardWidth(null)
    setLocalColumns(null)
    setSearch("")
    setDraftMessage("")
    setDraftImages([])
    setMentionIndex(0)
    setActiveBoardId(boardId)
  }

  const selectCard = (id: string) => updateSelection({ selectedId: id, panelOpen: true })
  /** Empty space and the panel's Back button both drop the card and the panel. */
  const clearSelection = () => updateSelection({ selectedId: null, panelOpen: false })

  const onTaskSaved = async (task: Task) => {
    setModal(null)
    // A card that is not archived lives on the board — follow it there.
    if (!task.archived) setView("board")
    await refreshState()
    if (task.boardId === activeBoard?.id) {
      updateSelection({ selectedId: task.id, panelOpen: true })
    }
  }

  const onTaskDeleted = async () => {
    setModal(null)
    updateSelection({ selectedId: null, panelOpen: false })
    await refreshState()
  }

  const onBoardCreated = async (board: Board) => {
    setModal(null)
    setBoardDialog(null)
    await refreshState()
    switchBoard(board.id)
  }

  const openNewBoard = () => {
    setModal(null)
    setBoardError(null)
    setBoardDialog({ mode: "create", board: null })
  }

  const openBoardDialog = (mode: "edit" | "archive" | "delete", board: Board) => {
    setBoardError(null)
    setBoardDialog({ mode, board })
  }

  // ⌘, opens Board details. In the desktop app the File menu item owns that key and fires the
  // window event instead, so the page listens for both.
  const openActiveBoardDetails = useEffectEvent(() => {
    // Don't replace a form the owner may be typing into.
    if (view !== "agents" && activeBoard && !boardDialog) openBoardDialog("edit", activeBoard)
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key === ",") {
        event.preventDefault()
        openActiveBoardDetails()
      }
    }
    const onMenu = () => openActiveBoardDetails()
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("cs:board-details", onMenu)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("cs:board-details", onMenu)
    }
  }, [])

  const confirmDeleteBoard = async () => {
    if (!boardDialog || boardDialog.mode !== "delete") return
    setBoardBusy(true)
    setBoardError(null)
    try {
      await api.deleteBoard(boardDialog.board.id)
      setBoardDialog(null)
      if (boardDialog.board.id === activeBoard?.id) {
        setActiveBoardId(null)
        setLocalColumns(null)
      }
      await refreshState()
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : "Could not delete the board")
    } finally {
      setBoardBusy(false)
    }
  }

  const confirmArchiveBoard = async () => {
    if (!boardDialog || boardDialog.mode !== "archive") return
    setBoardBusy(true)
    setBoardError(null)
    try {
      await api.updateBoard(boardDialog.board.id, { archived: true })
      setBoardDialog(null)
      if (boardDialog.board.id === activeBoard?.id) {
        setActiveBoardId(null)
        setLocalColumns(null)
        setView("board")
      }
      await refreshState()
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : "Could not archive the board")
    } finally {
      setBoardBusy(false)
    }
  }

  const restoreBoard = async (boardId: string) => {
    setRestoringBoardId(boardId)
    try {
      await api.updateBoard(boardId, { archived: false })
      await refreshState()
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not restore the board")
    } finally {
      setRestoringBoardId(null)
    }
  }

  // --- render ---------------------------------------------------------------

  const me = state?.me ?? null
  const panelTask = openTaskId ? (thread && thread.task.id === openTaskId ? thread.task : selectedTask) : null
  const panelAssignees = panelTask
    ? panelTask.assigneeIds.map((id) => byId.get(id)).filter((m): m is Member => !!m)
    : []
  const participants = new Set<string>([...panelAssignees.map((m) => m.id), ...messages.map((m) => m.authorId)])
  // Same set, as members and in the same order — assignees first — for the chat header.
  const participantMembers = Array.from(participants)
    .map((id) => byId.get(id))
    .filter((m): m is Member => !!m)
  // Board members plus anyone already assigned, so a member who left the board can still be removed.
  const panelMemberCandidates = (() => {
    const seen = new Map<string, Member>()
    for (const member of boardMembers) seen.set(member.id, member)
    for (const member of panelAssignees) seen.set(member.id, member)
    return Array.from(seen.values())
  })()

  const setPanelAssignees = async (taskId: string, assigneeIds: string[]) => {
    try {
      await api.updateTask(taskId, { assigneeIds })
      await refreshState()
      await refreshThread(taskId)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not update the members")
    }
  }

  const columnProps = {
    byId,
    onSelectCard: selectCard,
    onClearSelection: clearSelection,
    onAddCard: (columnId: string) => setModal({ mode: "create", columnId }),
    onRenameColumn: async (columnId: string, title: string) => {
      await api.updateColumn(columnId, { title })
      await refreshState()
    },
    onDeleteColumn: async (columnId: string) => {
      const column = columns.find((c) => c.id === columnId)
      if (column && column.cards.length > 0) {
        setDeleteColumnError(null)
        setDeleteColumn(column)
        return
      }
      await api.deleteColumn(columnId)
      await refreshState()
    },
    onArchiveColumn: (column: ColumnView) => setArchiveColumn(column),
  }

  const confirmDeleteColumn = async (cards: "delete" | "archive") => {
    if (!deleteColumn) return
    setDeleteColumnBusy(true)
    setDeleteColumnError(null)
    try {
      await api.deleteColumn(deleteColumn.id, cards)
      setDeleteColumn(null)
      await refreshState()
    } catch (err) {
      setDeleteColumnError(err instanceof Error ? err.message : "Could not delete")
    } finally {
      setDeleteColumnBusy(false)
    }
  }

  const confirmArchiveColumn = async () => {
    if (!archiveColumn) return
    setArchiveBusy(true)
    try {
      await api.archiveColumn(archiveColumn.id)
      setArchiveColumn(null)
      await refreshState()
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not archive")
    } finally {
      setArchiveBusy(false)
    }
  }

  const actOnArchived = async (task: Task, action: "restore" | "delete") => {
    setArchivedBusyId(task.id)
    setArchivedError(null)
    try {
      if (action === "restore") {
        // Out of the archive a card lands in Done, not back in the middle of the
        // board. A board without a Done list keeps the card's own list.
        const done = activeBoard?.columns.find((c) => c.role === "done") ?? null
        await api.updateTask(task.id, done ? { archived: false, columnId: done.id } : { archived: false })
      }
      else {
        await api.deleteTask(task.id)
        if (selectedId === task.id) updateSelection({ selectedId: null, panelOpen: false })
      }
      if (activeBoard) await loadArchived(activeBoard.id)
      await refreshState()
    } catch (err) {
      setArchivedError(err instanceof Error ? err.message : "Something went wrong")
    } finally {
      setArchivedBusyId(null)
    }
  }

  const addColumn = async (title: string) => {
    if (!activeBoard) return
    await api.createColumn(activeBoard.id, { title })
    await refreshState()
  }

  return (
    <div className="flex h-dvh min-h-[700px] w-full overflow-hidden">
      {/* Sidebar — a lighter region of the window, parted from it by a hairline */}
      {/* No overflow clipping here: the Settings menu opens past the sidebar's right edge. */}
      <aside className="cw-sidebar-shadow relative z-10 flex w-[232px] shrink-0 flex-col cw-sidebar">
        <div className="cw-scrollbar flex w-full flex-1 flex-col overflow-y-auto pb-3">
          <div className="flex h-16 shrink-0 items-center gap-2.5 px-5">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-cw-accent text-[12px] font-bold leading-none tracking-tight text-cw-on-accent">
              CS
            </span>
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-[13px] font-semibold text-cw-text">Creative Space</span>
              <span className="text-[11px] text-cw-secondary">Workspace</span>
            </div>
          </div>

          <nav className="flex flex-col gap-0.5 pt-2">
            <NavItem
              icon="/icons/bot.svg"
              label="Agents"
              active={view === "agents"}
              onClick={() => setView(view === "agents" ? "board" : "agents")}
              value={agentsLive > 0 ? `${agentsLive} live` : undefined}
              live
            />
            <ArchiveNavSection
              boards={liveBoards}
              archivedBoards={archivedBoards}
              activeBoardId={activeBoardId}
              active={view === "archive"}
              restoringId={restoringBoardId}
              onRestore={(boardId) => void restoreBoard(boardId)}
              onSelect={(boardId) => {
                // Same row again closes the archive and goes back to that board.
                if (view === "archive" && boardId === activeBoardId) {
                  setView("board")
                  return
                }
                setView("archive")
                switchBoard(boardId)
              }}
            />
          </nav>

          <div className="flex items-center justify-between pl-[22px] pr-4 pt-6 pb-1.5">
            <p className="text-[12px] font-semibold text-cw-secondary">Your boards</p>
            <button
              type="button"
              onClick={openNewBoard}
              aria-label="New board"
              title="New board"
              className="flex size-6 items-center justify-center rounded-[7px] text-lg leading-none text-cw-secondary hover:bg-cw-fill hover:text-cw-text"
            >
              +
            </button>
          </div>
          <nav className="flex flex-col gap-0.5">
            {liveBoards.map((board) => (
              <BoardNavItem
                key={board.id}
                board={board}
                active={view === "board" && board.id === activeBoard?.id}
                onSelect={() => {
                  setView("board")
                  switchBoard(board.id)
                }}
                onEdit={() => openBoardDialog("edit", board)}
                onArchive={() => openBoardDialog("archive", board)}
                onDelete={() => openBoardDialog("delete", board)}
              />
            ))}
            {liveBoards.length === 0 && (
              <button
                type="button"
                onClick={openNewBoard}
                className="mx-3 flex h-9 items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[13px] text-cw-secondary hover:bg-cw-fill hover:text-cw-text"
              >
                <span className="flex size-6 items-center justify-center rounded-[7px] bg-cw-surface/70 text-base leading-none ring-1 ring-cw-border">+</span>
                New board
              </button>
            )}
          </nav>
        </div>
        <div className="shrink-0 pt-2 pb-3">
          {me && <SettingsMenu me={me} onOpen={(tab) => setSettingsOpen(tab)} />}
        </div>
      </aside>

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* z-20: above the task panel, so its shadow can't bleed under the header */}
        <header className="relative z-20 flex h-16 shrink-0 items-center justify-between gap-4 px-5">
          <div className="flex min-w-0 items-center gap-3">
            {view === "agents" ? (
              <span className="flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-cw-accent">
                <Icon src="/icons/bot.svg" size={18} className="text-cw-on-accent" />
              </span>
            ) : activeBoard ? (
              <BoardTile board={activeBoard} size={36} />
            ) : null}
            <h1 className="min-w-0 truncate text-[19px] font-semibold tracking-[-0.01em] text-cw-text">
              {view === "agents" ? "Agents" : activeBoard?.name ?? "…"}
              {view === "archive" && <span className="font-normal text-cw-secondary"> / Archive</span>}
            </h1>
            {view !== "agents" && activeBoard && (
              <BoardMenu
                board={activeBoard}
                onEdit={() => openBoardDialog("edit", activeBoard)}
                onArchive={() => openBoardDialog("archive", activeBoard)}
                onDelete={() => openBoardDialog("delete", activeBoard)}
                className="-ml-1"
              />
            )}
            {view !== "agents" && activeBoard?.autopilot && (
              <span
                title="Cards the Architect approves go straight to Done"
                className="shrink-0 rounded-full bg-cw-fill px-2.5 py-[3px] text-[11px] font-medium text-cw-secondary"
              >
                Autopilot
              </span>
            )}
            {view !== "agents" && activeBoard?.parallelWork && (
              <span
                title={
                  `Coder runs working in this repository right now, of ${activeBoard.maxCoders} at once — each in its own card’s worktree` +
                  (activeBoard.codersWaiting > 0
                    ? `; ${activeBoard.codersWaiting} queued run${activeBoard.codersWaiting === 1 ? " is" : "s are"} held — the card says by what`
                    : "")
                }
                className="flex shrink-0 items-center gap-1.5 rounded-full bg-cw-fill px-2.5 py-[3px] text-[11px] font-medium text-cw-secondary"
              >
                {activeBoard.codersRunning > 0 && <span className="cw-dot-live size-1.5 rounded-full" />}
                Coders {activeBoard.codersRunning}/{activeBoard.maxCoders}
                {activeBoard.codersWaiting > 0 && ` · ${activeBoard.codersWaiting} waiting`}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {loadError && (
              <button
                type="button"
                onClick={() => void refreshState()}
                title={loadError}
                className="max-w-[260px] truncate rounded-full bg-cw-danger-tint px-3 py-2 text-[11px] font-semibold text-cw-danger"
              >
                {loadError} · retry
              </button>
            )}
            {view !== "agents" && (
              <label className="flex h-9 w-[220px] max-w-full items-center gap-2 rounded-full bg-cw-surface/60 px-3.5 ring-1 ring-cw-border focus-within:bg-cw-surface">
                <Icon src="/icons/search.svg" size={14} />
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  className="w-full bg-transparent text-[13px] text-cw-text outline-none placeholder:text-cw-placeholder"
                  placeholder="Search"
                />
              </label>
            )}
            {view === "agents" ? (
              <button
                type="button"
                onClick={() => setAgentDialog({ agent: null })}
                className="h-9 rounded-full bg-cw-accent px-4 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover"
              >
                + New agent
              </button>
            ) : (
              <button
                type="button"
                disabled={!activeBoard}
                onClick={() => setModal({ mode: "create" })}
                className="h-9 rounded-full bg-cw-accent px-4 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover disabled:opacity-50"
              >
                + Create
              </button>
            )}
            {me && <UserMenu me={me} onOpenSettings={() => setSettingsOpen("profile")} />}
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          {!state ? (
            <div className="flex min-w-0 flex-1 items-center justify-center text-[13px] text-cw-placeholder">
              {loadError ?? "Loading board…"}
            </div>
          ) : view === "agents" ? (
            <AgentsView
              agents={members.filter((m) => m.kind === "agent" && !m.archived)}
              boards={state.boards}
              worker={worker}
              onEdit={(agent) => setAgentDialog({ agent })}
              onCreate={() => setAgentDialog({ agent: null })}
            />
          ) : !activeBoard ? (
            <div className="flex min-w-0 flex-1 items-center justify-center px-5 pb-5">
              <div className="flex w-[400px] max-w-full flex-col items-center gap-3 rounded-[20px] bg-cw-surface p-8 text-center">
                <p className="text-[19px] font-semibold tracking-[-0.01em] text-cw-text">No boards yet</p>
                <p className="text-[13px] leading-[1.5] text-cw-secondary">
                  A board is one project: the folder with its code and the agents that work in it. Cards in
                  Ready are picked up by the Coder; the Architect plans and reviews.
                </p>
                <button
                  type="button"
                  onClick={openNewBoard}
                  className="mt-2 whitespace-nowrap rounded-full bg-cw-accent px-4 py-2.5 text-[13px] font-semibold text-cw-on-accent hover:bg-cw-accent-hover"
                >
                  Create your first board
                </button>
              </div>
            </div>
          ) : view === "archive" ? (
            <ArchiveView
              boardName={activeBoard.name}
              cards={archivedCards}
              byId={byId}
              loading={archivedTasks == null && !archivedError}
              error={archivedError}
              busyId={archivedBusyId}
              restoreLabel={activeBoard.columns.some((c) => c.role === "done") ? "Restore to Done" : "Restore"}
              onSelect={selectCard}
              onRestore={(card) => void actOnArchived(card, "restore")}
              onDelete={(card) => void actOnArchived(card, "delete")}
            />
          ) : dndReady ? (
            <DndContext
              key={activeBoard.id}
              sensors={sensors}
              collisionDetection={collisionDetection}
              onDragStart={handleDragStart}
              onDragOver={handleDragOver}
              onDragEnd={handleDragEnd}
              onDragCancel={handleDragCancel}
            >
              <BoardScroller onClearSelection={clearSelection}>
                <SortableContext
                  items={columns.map((column) => COLUMN_DRAG_PREFIX + column.id)}
                  strategy={horizontalListSortingStrategy}
                >
                  {columns.map((column, columnIndex) => (
                    <SortableKanbanColumn
                      key={`${activeBoard.id}-${column.id}`}
                      column={column}
                      columnIndex={columnIndex}
                      {...columnProps}
                    />
                  ))}
                </SortableContext>
                <AddListSlot onAdd={addColumn} />
              </BoardScroller>
              <DragOverlay dropAnimation={null}>
                {activeCard ? (
                  <div
                    className="w-full rotate-[2deg] cursor-grabbing"
                    style={activeCardWidth != null ? { width: activeCardWidth } : undefined}
                  >
                    <TaskCardContent card={{ ...activeCard, selected: false }} byId={byId} dragging />
                  </div>
                ) : null}
              </DragOverlay>
            </DndContext>
          ) : (
            <BoardScroller onClearSelection={clearSelection}>
              {columns.map((column, columnIndex) => (
                <StaticKanbanColumn
                  key={`${activeBoard?.id}-${column.id}`}
                  column={column}
                  columnIndex={columnIndex}
                  {...columnProps}
                />
              ))}
              <AddListSlot onAdd={addColumn} />
            </BoardScroller>
          )}

          {/* Detail panel — driven by the selected card */}
          {panelTask && activeBoard && (
            <aside className="cw-panel-shadow cw-glass relative z-10 mr-5 mb-5 mt-1 flex w-[24%] min-w-[340px] shrink-0 flex-col overflow-hidden rounded-[20px]">
              <div className="flex h-12 shrink-0 items-center justify-between border-b border-cw-border pl-2 pr-4">
                <button
                  type="button"
                  onClick={clearSelection}
                  className="flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-cw-secondary hover:bg-cw-fill hover:text-cw-text"
                >
                  <Icon src="/icons/arrow-left.svg" size={14} />
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => setModal({ mode: "edit", task: panelTask })}
                  className="flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-cw-secondary hover:bg-cw-fill hover:text-cw-text"
                  aria-label="Edit task"
                >
                  <Icon src="/icons/edit.svg" size={14} />
                  Edit
                </button>
              </div>

              {/* Everything between Back and the message field scrolls as one; the field stays pinned below. */}
              <div
                ref={panelScrollRef}
                onScroll={(event) => {
                  atBottomRef.current = isNearBottom(event.currentTarget)
                }}
                className="cw-scrollbar min-h-0 flex-1 overflow-y-auto"
              >
                <div className="border-b border-cw-border p-4">
                  <div className="mb-[9px] flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-col gap-[3px]">
                      <h2 className="min-w-0 text-[17px] font-semibold leading-tight tracking-[-0.01em] text-cw-text">{panelTask.title}</h2>
                      {(taskRef(activeBoard.key, panelTask.number) || panelTask.size) && (
                        <div className="flex items-center gap-1.5">
                          {taskRef(activeBoard.key, panelTask.number) && (
                            <span className="cw-mono text-[12px] font-medium text-cw-placeholder">
                              {taskRef(activeBoard.key, panelTask.number)}
                            </span>
                          )}
                          <SizeBadge size={panelTask.size} />
                        </div>
                      )}
                      {panelTask.worktree && (
                        <span
                          className="cw-mono min-w-0 truncate text-[11px] text-cw-secondary"
                          title={`Worktree: ${panelTask.worktree.path} — merges into ${panelTask.worktree.base}`}
                        >
                          {panelTask.worktree.branch}
                        </span>
                      )}
                    </div>
                  </div>
                  {panelTask.description && (
                    <PanelDescription key={panelTask.id} text={panelTask.description} byHandle={byHandle} />
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {panelTask.needsOwner && (
                      <NeedsOwnerBadge
                        needsOwner={panelTask.needsOwner}
                        large
                        onClear={() =>
                          void api.clearNeedsOwner(panelTask.id).then(() => {
                            void refreshThread(panelTask.id)
                            void refreshState()
                          })
                        }
                      />
                    )}
                    <AgentBadge card={panelTask} byId={byId} large />
                  </div>
                  {panelTask.needsOwner && (
                    <p className="mt-2.5 text-[11px] leading-[1.4] text-cw-secondary">
                      <span className="font-semibold">
                        Waiting for you ({NEEDS_OWNER_REASON_LABEL[panelTask.needsOwner.reason]}):
                      </span>{" "}
                      {panelTask.needsOwner.text} Answer in the chat below, or take the flag off.
                    </p>
                  )}
                  {panelTask.blockedBy.length > 0 && (
                    <div className="mt-2.5 flex flex-col gap-1">
                      <span className="text-[11px] font-semibold text-cw-secondary">Waits for</span>
                      {panelTask.blockedBy.map((id) => {
                        const open = openCardTitles.has(id)
                        const title = openCardTitles.get(id) ?? allCardTitles.get(id) ?? id
                        return (
                          <span key={id} className="flex items-center gap-1.5 text-[11px] text-cw-text">
                            <span className={cn("min-w-0 truncate", !open && "text-cw-placeholder line-through")}>{title}</span>
                            <button
                              type="button"
                              title="Stop waiting for this card"
                              onClick={() =>
                                void api
                                  .updateTask(panelTask.id, { blockedBy: panelTask.blockedBy.filter((b) => b !== id) })
                                  .then(() => refreshState())
                              }
                              className="shrink-0 text-cw-placeholder hover:text-cw-danger"
                            >
                              ×
                            </button>
                          </span>
                        )
                      })}
                    </div>
                  )}
                  {(() => {
                    const parent = panelTask.parentId ? cardsOnBoard.get(panelTask.parentId) : undefined
                    if (!parent) return null
                    return (
                      <button
                        type="button"
                        onClick={() => panelTask.parentId && selectCard(panelTask.parentId)}
                        className="mt-2.5 flex w-full min-w-0 items-center gap-1 text-left text-[11px] text-cw-secondary hover:text-cw-text"
                      >
                        <span className="shrink-0 font-semibold">Part of</span>
                        <span className="min-w-0 truncate underline decoration-dotted">{parent.title}</span>
                      </button>
                    )
                  })()}
                  {(childrenOf.get(panelTask.id) ?? []).length > 0 && (
                    <div className="mt-2.5 flex flex-col gap-1">
                      <span className="text-[11px] font-semibold text-cw-secondary">Split into</span>
                      {(childrenOf.get(panelTask.id) ?? []).map((child) => (
                        <button
                          key={child.id}
                          type="button"
                          onClick={() => selectCard(child.id)}
                          className="flex min-w-0 items-center gap-1.5 text-left text-[11px] text-cw-text hover:text-cw-secondary"
                        >
                          <span className="min-w-0 truncate underline decoration-dotted">{child.title}</span>
                          <span className="shrink-0 text-cw-placeholder">{child.column}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <RunsBlock runs={runs} byId={byId} supervisions={panelTask.supervisions} />

                <div className="flex flex-col gap-3 p-4">
                  <div className="flex items-center justify-between">
                    <p className="text-[13px] font-semibold text-cw-text">Task chat</p>
                    <ChatParticipants
                      members={participantMembers}
                      count={participants.size}
                      candidates={panelMemberCandidates}
                      selectedIds={panelTask.assigneeIds}
                      onChange={(ids) => void setPanelAssignees(panelTask.id, ids)}
                    />
                  </div>

                  <div className="flex flex-col gap-2.5">
                    {messages.length > 0 ? (
                      messages.map((message) => {
                        if (message.kind === "system") {
                          return (
                            <p
                              key={message.id}
                              className="px-2 text-center text-[10px] leading-[1.4] text-cw-placeholder"
                            >
                              {message.text} · {formatTime(message.createdAt)}
                            </p>
                          )
                        }
                        const author = byId.get(message.authorId)
                        return (
                          <div key={message.id} className="flex items-end gap-2">
                            <Avatar
                              initials={author?.initials ?? "?"}
                              tone={author?.tone ?? "amber"}
                              size={24}
                              title={author?.name}
                              className="mb-4"
                            />
                            <div className="flex min-w-0 flex-1 flex-col gap-1">
                              <div className={cn("rounded-[14px] px-3 py-2", author?.kind === "agent" ? "bg-cw-fill" : "bg-cw-surface ring-1 ring-cw-border")}>
                                <p className="whitespace-pre-line text-[12px] leading-[1.4] text-cw-text">
                                  {renderRichText(message.text, byHandle)}
                                </p>
                              </div>
                              <p className="flex items-center gap-1 text-[9px] text-cw-placeholder">
                                <span>
                                  {author?.name ?? message.authorId} · {formatTime(message.createdAt)}
                                </span>
                                {/* Not typed on the board: the owner answered a notification in the bot. */}
                                {message.source === "telegram" && (
                                  <span className="rounded-sm bg-cw-fill-strong px-1 text-[8px] uppercase tracking-wide">
                                    telegram
                                  </span>
                                )}
                              </p>
                            </div>
                          </div>
                        )
                      })
                    ) : (
                      <p className="text-[11px] text-cw-placeholder">
                        No messages yet for this task. Mention @architect or @coder to bring them in.
                      </p>
                    )}
                  </div>
                </div>
              </div>

              <form
                className="relative flex shrink-0 flex-col gap-2 border-t border-cw-border p-3"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (filteredMentions.length > 0) {
                    insertMention(filteredMentions[Math.min(mentionIndex, filteredMentions.length - 1)])
                    return
                  }
                  void sendMessage()
                }}
              >
                {filteredMentions.length > 0 && (
                  <div className="cw-menu-shadow absolute right-3 bottom-full left-3 z-20 mb-2 overflow-hidden rounded-[14px] bg-cw-surface">
                    <p className="border-b border-cw-border px-3 py-2 text-[10px] font-semibold uppercase tracking-wide text-cw-placeholder">
                      Mention someone
                    </p>
                    <ul className="max-h-40 overflow-y-auto py-1">
                      {filteredMentions.map((member, index) => (
                        <li key={member.id}>
                          <button
                            type="button"
                            onMouseDown={(event) => {
                              event.preventDefault()
                              insertMention(member)
                            }}
                            className={cn(
                              "flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-cw-fill",
                              index === mentionIndex && "bg-cw-fill"
                            )}
                          >
                            <Avatar initials={member.initials} tone={member.tone} size={22} />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12px] font-semibold text-cw-text">
                                {member.name}
                              </span>
                              <span className="block text-[10px] text-cw-placeholder">@{member.handle}</span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <AttachmentStrip
                  images={draftImages}
                  size={48}
                  onRemove={(url) => setDraftImages((prev) => prev.filter((item) => item !== url))}
                />
                <div className="relative h-[98px]">
                  <textarea
                    value={draftMessage}
                    onChange={(event) => {
                      setDraftMessage(event.target.value)
                      setMentionIndex(0)
                    }}
                    onPaste={(event) =>
                      handleImagePaste(event, setDraftImages, (message) => setLoadError(message))
                    }
                    onKeyDown={(event) => {
                      // Enter sends (or picks the highlighted mention), Shift+Enter is a new line;
                      // an IME composition keeps its own Enter.
                      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        event.currentTarget.form?.requestSubmit()
                        return
                      }
                      if (filteredMentions.length === 0) return
                      if (event.key === "ArrowDown") {
                        event.preventDefault()
                        setMentionIndex((index) => (index + 1) % filteredMentions.length)
                      } else if (event.key === "ArrowUp") {
                        event.preventDefault()
                        setMentionIndex(
                          (index) => (index - 1 + filteredMentions.length) % filteredMentions.length
                        )
                      } else if (event.key === "Escape") {
                        event.preventDefault()
                        setDraftMessage((prev) =>
                          prev.replace(/(?:^|\s)@[\w]*$/, (match) => (match.startsWith(" ") ? " " : ""))
                        )
                      }
                    }}
                    className="cw-scrollbar block h-full w-full resize-none rounded-[14px] border border-transparent bg-cw-surface py-[10px] pr-[36px] pl-3 text-[12px] leading-[1.4] text-cw-text outline-none ring-1 ring-cw-input-ring placeholder:text-cw-placeholder focus:ring-cw-text/40"
                    placeholder="Write a message… use @ to mention"
                  />
                  {/* While a run is live the corner button stops it; Enter still sends. */}
                  {panelTask.agentStatus ? (
                    <StopRunButton
                      key={panelTask.agentStatus.runId}
                      runId={panelTask.agentStatus.runId}
                      requested={runs.some((r) => r.id === panelTask.agentStatus?.runId && r.cancelRequested)}
                      onStopped={() => void refreshThread(panelTask.id)}
                    />
                  ) : (
                    <button
                      type="submit"
                      aria-label="Send"
                      disabled={(!draftMessage.trim() && draftImages.length === 0) || sending}
                      className="absolute right-[7px] bottom-[7px] flex size-[26px] cursor-pointer items-center justify-center rounded-full bg-cw-accent text-cw-on-accent hover:bg-cw-accent-hover disabled:cursor-default disabled:bg-cw-fill-strong disabled:text-cw-placeholder"
                    >
                      <ArrowUp size={14} strokeWidth={2} />
                    </button>
                  )}
                </div>
              </form>
            </aside>
          )}
        </div>
      </div>

      {modal && activeBoard && (
        <TaskModal
          key={modal.mode === "edit" ? `edit-${modal.task.id}` : `create-${modal.columnId ?? ""}`}
          state={modal}
          board={activeBoard}
          members={members}
          onClose={() => setModal(null)}
          onTaskSaved={(task) => void onTaskSaved(task)}
          onTaskDeleted={() => void onTaskDeleted()}
          onCreateBoard={openNewBoard}
        />
      )}
      {boardDialog?.mode === "edit" && (
        <BoardEditModal
          key={boardDialog.board.id}
          board={boardDialog.board}
          members={members}
          onClose={() => setBoardDialog(null)}
          onSaved={() => {
            setBoardDialog(null)
            void refreshState()
          }}
        />
      )}
      {boardDialog?.mode === "create" && (
        <BoardEditModal
          key="new-board"
          board={null}
          members={members}
          onClose={() => setBoardDialog(null)}
          onSaved={(board) => void onBoardCreated(board)}
        />
      )}
      {me && me.name === "" && <WelcomeModal onDone={() => void refreshState()} />}
      {boardDialog?.mode === "delete" && (
        <ConfirmDialog
          title={`Delete “${boardDialog.board.name}”?`}
          text={`${boardDialog.board.columns.reduce((n, column) => n + column.tasks.length, 0)} task(s) with their chat and agent runs will be removed. This cannot be undone.`}
          confirmLabel="Delete board"
          busy={boardBusy}
          error={boardError}
          onCancel={() => (boardBusy ? undefined : setBoardDialog(null))}
          onConfirm={() => void confirmDeleteBoard()}
        />
      )}
      {boardDialog?.mode === "archive" && (
        <ConfirmDialog
          title={`Archive “${boardDialog.board.name}”?`}
          text="The board leaves the sidebar and its agents take no more cards from it. Its cards and chats stay — you can restore it any time from “Archive” in the sidebar."
          confirmLabel="Archive board"
          tone="accent"
          busy={boardBusy}
          error={boardError}
          onCancel={() => (boardBusy ? undefined : setBoardDialog(null))}
          onConfirm={() => void confirmArchiveBoard()}
        />
      )}
      {archiveColumn && (
        <ConfirmDialog
          title={`Archive all cards in “${archiveColumn.title}”?`}
          text={`${archiveColumn.cards.length} card(s) leave the board but stay in the archive — you can restore them any time from “Archive” in the sidebar.`}
          confirmLabel="Archive cards"
          tone="accent"
          busy={archiveBusy}
          onCancel={() => (archiveBusy ? undefined : setArchiveColumn(null))}
          onConfirm={() => void confirmArchiveColumn()}
        />
      )}
      {deleteColumn && (
        <ConfirmDialog
          title={`Delete list “${deleteColumn.title}”?`}
          text={`It still has ${deleteColumn.cards.length} card(s). Archive them to keep them under “Archive” in the sidebar, or delete them with their chat and agent runs — that cannot be undone.`}
          confirmLabel="Delete cards"
          busy={deleteColumnBusy}
          error={deleteColumnError}
          alternative={{ label: "Archive cards", onClick: () => void confirmDeleteColumn("archive") }}
          onCancel={() => (deleteColumnBusy ? undefined : setDeleteColumn(null))}
          onConfirm={() => void confirmDeleteColumn("delete")}
        />
      )}
      {settingsOpen && me && (
        <SettingsModal me={me} tab={settingsOpen} onClose={() => setSettingsOpen(null)} onSaved={() => void refreshState()} />
      )}
      {agentDialog && (
        <AgentEditModal
          agent={agentDialog.agent}
          worker={worker}
          onClose={() => setAgentDialog(null)}
          onSaved={() => {
            setAgentDialog(null)
            void refreshState()
          }}
        />
      )}
    </div>
  )
}
