import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** Loader row name; the patch references this plugin as @local/dsh-memory-notes. */
export const name = 'memory-notes'

/** Only the system-prompt registry is required. */
export const inject = ['systemPrompt']

const DEFAULT_MEMORY_DIR = join(homedir(), '.dsh', 'memory')
const DEFAULT_MAX_BYTES = 12000

/**
 * Pick a section order without assuming the host exposes one particular name.
 * @param ctx plugin context
 * @returns a numeric order value
 */
function sectionOrder(ctx) {
  for (const key of ['FILE_REFERENCE', 'AGENT_INSTRUCTIONS', 'IDENTITY']) {
    try {
      const value = ctx.systemPrompt.getSectionOrder(key)
      if (typeof value === 'number') return value
    } catch {
      // The host does not define this section; try the next one.
    }
  }
  return 900
}

/**
 * Clamp a configured byte budget to a sane range.
 * @param value configured value
 * @returns a positive byte budget
 */
function byteBudget(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_BYTES
  return Math.min(Math.floor(n), 40000)
}

/**
 * Keep the newest tail of a text file, cutting on a line boundary when possible.
 * @param text file contents
 * @param limit byte budget
 * @returns the tail within the budget
 */
function tailWithin(text, limit) {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text
  const kept = []
  let used = 0
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const size = Buffer.byteLength(lines[i], 'utf8') + 1
    if (used + size > limit) break
    kept.push(lines[i])
    used += size
  }
  return kept.reverse().join('\n')
}

/**
 * Keep the newest whole entries of a Markdown file. An entry starts at a `## `
 * heading, so truncation never leaves a headingless fragment behind; a single
 * oversized entry falls back to a plain line-boundary tail.
 * @param text file contents
 * @param limit byte budget
 * @returns markdown entries that fit
 */
function entriesWithin(text, limit) {
  const size = Buffer.byteLength(text, 'utf8')
  if (size <= limit) return text
  const entries = []
  let current = []
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('## ') && current.length > 0) {
      entries.push(current.join('\n'))
      current = [line]
      continue
    }
    current.push(line)
  }
  if (current.length > 0) entries.push(current.join('\n'))
  const kept = []
  let used = 0
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    const entrySize = Buffer.byteLength(entry, 'utf8') + 1
    if (used + entrySize > limit) {
      if (kept.length === 0) {
        const trimmed = tailWithin(entry, limit)
        if (trimmed) return trimmed
      }
      break
    }
    kept.push(entry)
    used += entrySize
  }
  return kept.reverse().join('\n')
}


/**
 * Read one memory file if it exists.
 * @param path absolute file path
 * @returns file text or an empty string
 */
function readIfPresent(path) {
  try {
    if (!existsSync(path)) return ''
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

/**
 * Compose the injected memory block from fixed facts, hand-written notes, and the
 * machine-generated digest of earlier sessions.
 * @param dir memory directory
 * @param budget total byte budget
 * @returns the prompt section text, or an empty string when there is nothing to inject
 */
function render(dir, budget) {
  const pinned = readIfPresent(join(dir, 'pinned.md'))
  const notes = readIfPresent(join(dir, 'notes.md'))
  const sessions = readIfPresent(join(dir, 'sessions.md'))
  const facts = readIfPresent(join(dir, 'facts.md'))
  if (!pinned && !notes && !sessions && !facts) return ''
  const pinnedLimit = Math.floor(budget * 0.22)
  const factsLimit = Math.floor(budget * 0.24)
  const notesLimit = Math.floor(budget * 0.16)
  const sessionsLimit = budget - pinnedLimit - factsLimit - notesLimit
  const pinnedPart = pinned ? entriesWithin(pinned, pinnedLimit) : ''
  const factsPart = facts ? entriesWithin(facts, factsLimit) : ''
  const notesPart = notes ? entriesWithin(notes, notesLimit) : ''
  const sessionsPart = sessions ? entriesWithin(sessions, sessionsLimit) : ''
  const parts = [
    '## 长期记忆（跨会话，来自本机记忆目录）',
    '',
    `存储目录：${dir}`,
    '固定事实放 pinned.md；自动提炼的事实由本机脚本写 facts.md；手写近况放 notes.md；sessions.md 是历史会话摘要。facts.md 与 sessions.md 由脚本生成，不要手改。',
    '下面是已记录的条目，按内容原样注入；与当前对话冲突时，以对话中的最新说法为准。',
    '',
  ]
  if (pinnedPart) parts.push('### 固定事实（pinned.md）', '', pinnedPart, '')
  if (factsPart) parts.push('### 自动提炼（facts.md）', '', factsPart, '')
  if (notesPart) parts.push('### 手写近况（notes.md）', '', notesPart, '')
  if (sessionsPart) parts.push('### 历史会话（sessions.md，自动）', '', sessionsPart, '')
  return parts.join('\n')
}

/**
 * Register the memory section. Text is recomputed on every prompt assembly, so
 * regenerated sessions.md and freshly written notes show up without a restart.
 * @param ctx plugin context
 * @param config row configuration
 */
export function apply(ctx, config = {}) {
  const dir = typeof config.dir === 'string' && config.dir.trim() ? config.dir.trim() : DEFAULT_MEMORY_DIR
  const budget = byteBudget(config.maxBytes)
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // A read-only profile still renders whatever files already exist.
  }
  ctx.systemPrompt.section({
    name: 'memory:notes',
    order: sectionOrder(ctx),
    text: () => render(dir, budget),
  })
}

/** Exposed for tests. */
export const internals = { render, tailWithin, entriesWithin, byteBudget }


