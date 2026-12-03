/**
 * Search everything the memory system knows.
 *
 * Looks in the memory Markdown files, then decompresses the raw session logs
 * (multi-frame zstd) and searches their text. Prints bounded matches so the
 * result stays cheap to read.
 *
 * Usage: node search.mjs <关键词…> [--limit 8] [--sessions] [--context 0]
 *   --sessions  only search raw session logs
 *   --context N also print N lines around each match (default 0)
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import zlib from 'node:zlib'

const MEMORY_DIR = join(homedir(), '.dsh', 'memory')
const SESSION_ROOT = join(homedir(), '.dsh', 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const MASK = '[已隐藏密钥]'

const MEMORY_FILES = ['pinned.md', 'facts.md', 'tech.md', 'notes.md', 'sessions.md']

/**
 * Decode every zstd frame in a file (session logs append one frame per write).
 * @param {Buffer} buf file bytes
 * @returns {string} concatenated text
 */
function decodeFrames(buf) {
  const offsets = []
  let index = 0
  while ((index = buf.indexOf(MAGIC, index)) !== -1) {
    offsets.push(index)
    index += 4
  }
  if (offsets.length === 0) return buf.toString('utf8')
  const parts = []
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i]
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8'))
    } catch {
      // Skip a damaged frame instead of failing the whole search.
    }
  }
  return parts.join('')
}

/**
 * Mask credentials in matched text.
 * @param {string} text raw text
 * @returns {string} masked text
 */
function redact(text) {
  return text
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, MASK)
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, MASK)
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, MASK)
}

/**
 * Extract readable text from one session event line.
 * @param {string} line JSON line
 * @returns {string} display text, empty when the event carries no prose
 */
function eventText(line) {
  if (!line.startsWith('{')) return ''
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return ''
  }
  if (event.type !== 'user/message' && event.type !== 'assistant/message') return ''
  const data = event.data
  const content = data?.message?.content ?? data?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  Greeting: {
    // no-op label kept out of the way; nothing to do here
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/**
 * Collect raw session files.
 * @returns {string[]} absolute paths
 */
function sessionFiles() {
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
  walk(SESSION_ROOT)
  return out
}

/**
 * Truncate a match for display.
 * @param {string} text match text
 * @param {number} termsIndex index of the matched term
 * @param {string[]} terms search terms
 * @returns {string} display snippet
 */
function snippet(text, termsIndex, terms) {
  const term = terms[termsIndex]
  const at = text.toLowerCase().indexOf(term.toLowerCase())
  const from = Math.max(0, at - 60)
  const to = Math.min(text.length, at + term.length + 140)
  return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`
}

function main() {
  const args = process.argv.slice(2)
  const sessionsOnly = args.includes('--sessions')
  const limitIndex = args.indexOf('--limit')
  const limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) || 8 : 8
  const terms = args.filter((arg) => !arg.startsWith('--') && arg !== String(limit))
  if (terms.length === 0) {
    process.stdout.write('usage: node search.mjs <keyword…> [--limit 8] [--sessions]\n')
    return
  }
  const results = []

  if (!sessionsOnly) {
    for (const name of MEMORY_FILES) {
      const path = join(MEMORY_DIR, name)
      if (!existsSync(path)) continue
      const lines = readFileSync(path, 'utf8').split(/\r?\n/)
      lines.forEach((line, index) => {
        const hit = terms.findIndex((term) => line.toLowerCase().includes(term.toLowerCase()))
        if (hit < 0) return
        results.push({
          where: `${name}:${index + 1}`,
          score: 3,
          text: snippet(redact(line), hit, terms),
        })
      })
    }
  }

  for (const path of sessionFiles()) {
    const text = decodeFrames(readFileSync(path))
    const sessionId = basename(dirname(path)).replace(/^session-/, '').slice(0, 8)
    for (const line of text.split('\n')) {
      const body = eventText(line)
      if (!body) continue
      const hit = terms.findIndex((term) => body.toLowerCase().includes(term.toLowerCase()))
      if (hit < 0) continue
      results.push({
        where: `session ${sessionId}`,
        score: 1,
        text: snippet(redact(body), hit, terms),
      })
    }
  }

  results.sort((a, b) => b.score - a.score)
  const shown = results.slice(0, limit)
  process.stdout.write(`matches: ${results.length} (showing ${shown.length})\n`)
  for (const item of shown) {
    process.stdout.write(`- [${item.where}] ${item.text}\n`)
  }
  if (results.length === 0) process.stdout.write('no match\n')
}

main()

