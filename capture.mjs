/**
 * Build an automatic digest of past DeepSeek Harness (DSH) sessions.
 *
 * Reads every session.v4.jsonl.zstd under ~/.dsh/sessions, decodes only the frames it
 * needs (first frames for the opening request, last frames for the latest exchange),
 * and writes ~/.dsh/memory/sessions.md. Plain Node built-ins; no dependencies.
 *
 * Usage: node capture.mjs [--limit 12] [--out <path>]
 */
import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SESSION_ROOT = join(homedir(), '.dsh', 'sessions')
const MEMORY_DIR = join(homedir(), '.dsh', 'memory')
const TAIL_FRAMES = 120
const HEAD_FRAMES = 12

/**
 * List frame offsets of a multi-frame zstd file.
 * @param {Buffer} buf file bytes
 * @returns {number[]} frame start offsets
 */
function frameOffsets(buf) {
  const offsets = []
  let i = 0
  while ((i = buf.indexOf(MAGIC, i)) !== -1) {
    offsets.push(i)
    i += 4
  }
  return offsets
}

/**
 * Decode one frame, returning an empty buffer when the frame is unreadable.
 * @param {Buffer} buf file bytes
 * @param {number} start frame offset
 * @param {number} end next frame offset or end of file
 * @returns {Buffer} decompressed bytes
 */
function frameText(buf, start, end) {
  try {
    return zlib.zstdDecompressSync(buf.subarray(start, end))
  } catch {
    return Buffer.alloc(0)
  }
}

/**
 * Collect JSON events from a frame chunk.
 * @param {Buffer} chunk decompressed bytes
 * @param {object[]} into destination array
 */
function pushEvents(chunk, into) {
  if (chunk.length === 0) return
  for (const line of chunk.toString('utf8').split('\n')) {
    if (!line.startsWith('{')) continue
    try {
      into.push(JSON.parse(line))
    } catch {
      // A frame boundary can split a line; ignore the fragment.
    }
  }
}

/** Secret shapes that must never reach memory files. */
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._-]{16,}/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
]

/**
 * Mask credentials that a user pasted into a conversation.
 * @param {string} text source text
 * @returns {string} text with secrets replaced
 */
function redactSecrets(text) {
  let out = text
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[已隐藏密钥]')
  return out
}

/** User messages injected by the harness rather than typed by the user. */
const INJECTED_PREFIXES = [
  '<system-reminder>',
  'The user changed',
  'Time sampled while preparing turn',
  'The approval policy',
  'The available skill catalog changed',
  'Updated instructions from:',
  '(no content)',
]

/**
 * Tell whether a piece of user text was typed by the person or injected by the harness.
 * @param {string} text candidate text
 * @returns {boolean} true when it looks injected
 */
function looksInjected(text) {
  const trimmed = text.trimStart()
  return INJECTED_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) || trimmed.startsWith('## ')
}

/**
 * Extract the visible text of a message event.
 * @param {object} event session event
 * @returns {string} joined text
 */
function messageText(event) {
  const data = event?.data
  const content = data?.message?.content ?? data?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return redactSecrets(parts.join(' ').replace(/\s+/g, ' ').trim())
}

/**
 * Trim text to a readable length without breaking mid-word too early.
 * @param {string} text source text
 * @param {number} limit maximum characters
 * @returns {string} trimmed text
 */
function clip(text, limit) {
  if (text.length <= limit) return text
  return text.slice(0, limit).replace(/[，。、；,\s]+$/, '') + '…'
}

/**
 * Build one digest record from a session file.
 * @param {string} file absolute session file path
 * @returns {object|null} digest record or null when the session has no usable content
 */
function digestSession(file) {
  let buf
  try {
    buf = readFileSync(file)
  } catch {
    return null
  }
  const offsets = frameOffsets(buf)
  if (offsets.length === 0) return null
  const end = (i) => (i + 1 < offsets.length ? offsets[i + 1] : buf.length)

  const head = []
  for (let i = 0; i < Math.min(HEAD_FRAMES, offsets.length); i += 1) {
    pushEvents(frameText(buf, offsets[i], end(i)), head)
  }
  const header = head.find((e) => e.type === 'session')
  if (!header) return null

  let firstUser = ''
  for (const e of head) {
    if (e.type !== 'user/message') continue
    const text = messageText(e)
    if (text.length > 4 && !looksInjected(text)) {
      firstUser = text
      break
    }
  }

  const tail = []
  const startFrame = Math.max(0, offsets.length - TAIL_FRAMES)
  for (let i = startFrame; i < offsets.length; i += 1) {
    pushEvents(frameText(buf, offsets[i], end(i)), tail)
  }
  let lastUser = ''
  let lastAssistant = ''
  const quotes = []
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const e = tail[i]
    if (e.type === 'user/message') {
      const text = messageText(e)
      if (text.length > 3 && !looksInjected(text) && quotes.length < 5) quotes.push(text)
    }
    if (e.type === 'user/message' && !lastUser) {
      const text = messageText(e)
      if (text.length > 2 && !looksInjected(text)) lastUser = text
    }
    if (e.type === 'assistant/message' && !lastAssistant) {
      const text = messageText(e)
      if (text) lastAssistant = text
    }
  }
  if (!firstUser && !lastUser && !lastAssistant) return null

  const created = Number(header.createdAt)
  const date = Number.isFinite(created)
    ? new Date(created).toISOString().slice(0, 10)
    : statSync(file).mtime.toISOString().slice(0, 10)
  return {
    file,
    id: String(header.id ?? basename(dirname(file))).replace(/^session-/, '').slice(0, 8),
    date,
    cwd: String(header.cwd ?? ''),
    firstUser,
    lastUser,
    lastAssistant,
    quotes: quotes.reverse(),
    mtime: statSync(file).mtimeMs,
    size: statSync(file).size,
  }
}

function listSessionFiles(root) {
  const out = []
  const walk = (dir) => {
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.zstd')) out.push(path)
    }
  }
  walk(root)
  return out
}

/**
 * Render digest records as Markdown, newest first.
 *
 * The most recent sessions keep three lines; older ones collapse to a single
 * topic line so that every session stays represented instead of being dropped.
 * @param {object[]} records digest records, newest first
 * @param {number} recentCount how many sessions keep the detailed form
 * @returns {string} markdown body
 */
function renderMarkdown(records, recentCount) {
  const lines = ['# 历史会话摘要（自动生成）', '']
  records.forEach((r, index) => {
    const who = r.cwd ? r.cwd.replace(/\\/g, '/').split('/').pop() : ''
    if (index < recentCount) {
      lines.push(`## ${r.date} · ${who} · ${r.id}`)
      if (r.firstUser) lines.push(`- 开场：${clip(r.firstUser, 90)}`)
      if (r.quotes && r.quotes.length > 1) {
        const said = r.quotes
          .filter((q) => q !== r.firstUser && q !== r.lastUser)
          .slice(-3)
          .map((q) => clip(q, 46))
        if (said.length > 0) lines.push(`- 他说过：${said.join(' ／ ')}`)
      }
      if (r.lastUser) lines.push(`- 末次请求：${clip(r.lastUser, 90)}`)
      if (r.lastAssistant) lines.push(`- 最后结论：${clip(r.lastAssistant, 150)}`)
      lines.push('')
      return
    }
    const topic = r.firstUser || r.lastUser || '（无文字记录）'
    lines.push(`- ${r.date} ${r.id} ${clip(topic, 42)}`)
  })
  return lines.join('\n')
}

function main() {
  const args = process.argv.slice(2)
  const readNumber = (flag, fallback) => {
    const index = args.indexOf(flag)
    if (index < 0) return fallback
    const value = Number(args[index + 1])
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
  }
  const limit = readNumber('--limit', 40)
  const recentCount = readNumber('--recent', 5)
  const outIndex = args.indexOf('--out')
  const outPath = outIndex >= 0 ? args[outIndex + 1] : join(MEMORY_DIR, 'sessions.md')

  const files = listSessionFiles(SESSION_ROOT)
  const records = []
  for (const file of files) {
    const record = digestSession(file)
    if (record) records.push(record)
  }
  records.sort((a, b) => b.mtime - a.mtime)
  const kept = records.slice(0, limit)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, renderMarkdown(kept, recentCount), 'utf8')
  process.stdout.write(
    `wrote ${outPath}: ${kept.length}/${records.length} sessions (${recentCount} detailed)\n`,
  )
}

main()




