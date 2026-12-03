/**
 * Distil durable memory from the session digest with the DeepSeek API.
 *
 * Two destinations by score:
 *   >= 4  facts.md  — about the person and the relationship (injected every session)
 *   == 3  tech.md   — technical conclusions; kept out of context, searched on demand
 *
 * The request is skipped when the digest hash is unchanged, so an idle machine
 * costs nothing. Key: %USERPROFILE%\.dsh\memory\tools\.deepseek_key or DEEPSEEK_API_KEY.
 *
 * Usage: node distill.mjs [--force] [--debug] [--dedupe]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MEMORY_DIR = join(homedir(), '.dsh', 'memory')
const TOOLS_DIR = join(MEMORY_DIR, 'tools')
const KEY_FILE = join(TOOLS_DIR, '.deepseek_key')
const SESSIONS = join(MEMORY_DIR, 'sessions.md')
const FACTS = join(MEMORY_DIR, 'facts.md')
const TECH = join(MEMORY_DIR, 'tech.md')
const NOTES = join(MEMORY_DIR, 'notes.md')
const PINNED = join(MEMORY_DIR, 'pinned.md')
const STATE = join(TOOLS_DIR, 'distill.state.json')

const ENDPOINT = (() => {
  const base = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '')
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
})()
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat'
const MAX_INPUT_CHARS = 9000
const MAX_OUTPUT_TOKENS = 800
const MAX_FACTS = 60
const MAX_TECH = 80

const SYSTEM_PROMPT = [
  '你在把历史会话摘要整理成长期记忆条目。输入是历史会话摘要与已知记忆。',
  '',
  '打分标准（以人为先，技术细节靠后）：',
  '5 = 交流方式与相处方式上的明确要求，以及明确允许或不允许的做法。',
  '5 = 稳定的偏好与底线：审美、口味、习惯、讨厌什么、在意什么。',
  '4 = 近况：最近在忙什么、生活状态、压力、反复提到的人和事。',
  '4 = 做过的决定与取舍理由（含项目走向，但要写成人话，不要术语堆砌）。',
  '4 = 偏好与习惯，哪怕看起来像操作要求（例如「先列清单再动手」），也按人记，给 4 分。',
  '3 = 纯技术结论：哪个方案试过、为什么不成、下次该避开什么。',
  '2 = 一次性操作步骤、临时参数、任务进度。',
  '1 = 情绪化对话、能从工作区文件直接查到的东西、密码或密钥（永远不记）。',
  '',
  '写法：第三人称、口语、具体，像记笔记，别写成工单。40 字以内。',
  '输出 JSON 数组，元素为 {"fact": "...", "score": 1-5}；输出所有 score >= 3 的条目，通常 1-8 条。',
  '与已知记忆重复的（含换个说法）不要输出；确实没有就给 []。',
  '只输出 JSON 数组。',
].join('\n')

/**
 * Read the API key from the environment or the key file.
 * @returns {string} API key or an empty string
 */
function readKey() {
  const fromEnv = process.env.DEEPSEEK_API_KEY
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  try {
    if (!existsSync(KEY_FILE)) return ''
    return readFileSync(KEY_FILE, 'utf8').split(/\r?\n/)[0].trim()
  } catch {
    return ''
  }
}

/**
 * Read a text file, returning an empty string when absent.
 * @param {string} path file path
 * @returns {string} file contents
 */
function readText(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  } catch {
    return ''
  }
}

/**
 * Normalize a fact for duplicate detection.
 * @param {string} text fact text
 * @returns {string} comparison key
 */
function normalize(text) {
  return text
    .replace(/^[-*\s]+/, '')
    .replace(/^\[[0-9-]+\]\s*/, '')
    .replace(/[\s，。；、:："'（）()-]/g, '')
    .toLowerCase()
}

/**
 * Tell whether two facts say the same thing, tolerating paraphrase.
 * @param {string} a normalized fact
 * @param {string} b normalized fact
 * @returns {boolean} true when they are close enough to be duplicates
 */
function similar(a, b) {
  if (!a || !b) return false
  if (a === b || a.includes(b) || b.includes(a)) return true
  const grams = (value) => {
    const out = new Set()
    for (let i = 0; i < value.length - 1; i += 1) out.add(value.slice(i, i + 2))
    return out
  }
  const ga = grams(a)
  const gb = grams(b)
  if (ga.size === 0 || gb.size === 0) return false
  let shared = 0
  for (const gram of ga) if (gb.has(gram)) shared += 1
  return shared / (ga.size + gb.size - shared) >= 0.62
}

/**
 * Parse the model reply into scored facts.
 * @param {string} raw model output
 * @returns {{fact: string, score: number}[]} parsed entries
 */
function parseFacts(raw) {
  const text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let parsed
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out = []
  for (const item of parsed) {
    if (typeof item === 'string') {
      const fact = item.trim()
      if (fact) out.push({ fact, score: 4 })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const fact = typeof item.fact === 'string' ? item.fact.trim() : ''
    const score = Number(item.score)
    if (!fact) continue
    out.push({ fact, score: Number.isFinite(score) ? score : 4 })
  }
  return out
}

/**
 * Append entries to a memory file while keeping it bounded.
 * @param {string} path destination file
 * @param {string} header file heading
 * @param {string[]} added new bullet lines
 * @param {number} cap maximum number of bullets retained
 * @returns {void}
 */
function appendBounded(path, header, added, cap) {
  const existing = readText(path)
  const body = existing
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('#'))
  const merged = [...body, ...added]
  const trimmed = merged.length > cap ? merged.slice(merged.length - cap) : merged
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${header}\n\n${trimmed.join('\n')}\n`, 'utf8')
}

/**
 * Drop near-duplicate bullets from a memory file.
 * @param {string} path file to clean
 * @returns {number} number of bullets kept
 */
function dedupeFile(path) {
  const current = readText(path)
  if (!current.trim()) return 0
  const lines = current.split(/\r?\n/)
  const kept = []
  const keys = []
  for (const line of lines) {
    if (/^-\s/.test(line)) {
      const key = normalize(line)
      if (keys.some((existing) => similar(existing, key))) continue
      keys.push(key)
    }
    kept.push(line)
  }
  writeFileSync(path, kept.join('\n'), 'utf8')
  return keys.length
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--dedupe')) {
    const facts = dedupeFile(FACTS)
    const tech = dedupeFile(TECH)
    process.stdout.write(`deduped: facts ${facts} bullets, tech ${tech} bullets\n`)
    return
  }
  const force = args.includes('--force')
  const debug = args.includes('--debug')

  const digest = readText(SESSIONS)
  if (!digest.trim()) {
    process.stdout.write('skip: sessions.md is empty\n')
    return
  }
  const hash = createHash('sha256').update(digest).digest('hex')
  if (!force && existsSync(STATE)) {
    try {
      if (JSON.parse(readFileSync(STATE, 'utf8')).hash === hash) {
        process.stdout.write('skip: digest unchanged since last distillation\n')
        return
      }
    } catch {
      // A damaged state file only means this run performs the distillation.
    }
  }
  const key = readKey()
  if (!key) {
    process.stdout.write(`skip: no API key at ${KEY_FILE}\n`)
    return
  }

  const facts = readText(FACTS)
  const tech = readText(TECH)
  const pinned = readText(PINNED)
  const notes = readText(NOTES)
  const digestHead = digest.length > MAX_INPUT_CHARS ? digest.slice(0, MAX_INPUT_CHARS) : digest
  const userContent = [
    '已知记忆（不要再输出其中已有的事实）：',
    facts.trim() || '（暂无）',
    tech.trim() ? `\n技术结论（已有，不重复）：\n${tech.trim().slice(0, 1500)}` : '',
    notes.trim() ? `\n手写近况：\n${notes.trim().slice(0, 2000)}` : '',
    '',
    '历史会话摘要（越靠前越新）：',
    digestHead,
  ].join('\n')

  const body = JSON.stringify({
    model: MODEL,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
    max_tokens: MAX_OUTPUT_TOKENS,
    temperature: 0.2,
    stream: false,
  })

  let reply
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body,
    })
    if (!response.ok) {
      process.stdout.write(`error: HTTP ${response.status} ${(await response.text()).slice(0, 200)}\n`)
      return
    }
    reply = await response.json()
  } catch (error) {
    process.stdout.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return
  }

  const content = reply?.choices?.[0]?.message?.content ?? ''
  if (debug) process.stdout.write(`RAW: ${JSON.stringify(content).slice(0, 600)}\n`)
  const proposed = parseFacts(content)
  const knownKeys = [
    ...pinned.split(/\r?\n/),
    ...notes.split(/\r?\n/),
    ...facts.split(/\r?\n/),
    ...tech.split(/\r?\n/),
  ].map(normalize).filter(Boolean)

  const today = new Date().toISOString().slice(0, 10)
  const personal = []
  const technical = []
  for (const entry of proposed) {
    const cleaned = entry.fact.replace(/^[-*\s]+/, '').trim()
    if (cleaned.length < 4 || cleaned.length > 120) continue
    if (entry.score < 3) continue
    const factKey = normalize(cleaned)
    if (knownKeys.some((existing) => similar(existing, factKey))) continue
    knownKeys.push(factKey)
    const line = `- [${today}] ${cleaned}`
    if (entry.score >= 4) personal.push(line)
    else technical.push(line)
  }

  if (personal.length > 0) appendBounded(FACTS, '# 记住的人（自动）', personal, MAX_FACTS)
  if (technical.length > 0) appendBounded(TECH, '# 技术结论（自动，不进上下文）', technical, MAX_TECH)

  mkdirSync(TOOLS_DIR, { recursive: true })
  writeFileSync(
    STATE,
    JSON.stringify({ hash, at: new Date().toISOString(), personal: personal.length, technical: technical.length }, null, 2),
    'utf8',
  )
  const usage = reply?.usage ?? {}
  process.stdout.write(
    `distilled: +${personal.length} personal, +${technical.length} technical `
    + `(prompt ${usage.prompt_tokens ?? '?'} / completion ${usage.completion_tokens ?? '?'} tokens)\n`,
  )
}

main()

