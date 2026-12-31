#!/usr/bin/env node
/**
 * Zero-API, Zero-VRAM OpenAI-compatible local translation bridge for Claude Code.
 *
 * Backend priority (designed to eliminate HTTP 429 / 502):
 *   1. Local pure-CPU HY-MT1.5-1.8B via llama-server (http://127.0.0.1:18788)
 *      - 0 MiB GPU VRAM, 0 API key, 0 rate limits, 100% offline, WMT25-grade CN<->EN
 *   2. Google Translate free endpoint (with 10-min 429 circuit breaker)
 *   3. MyMemory free API (for short segments <= 450 bytes)
 *
 * Features:
 *   - Speaks OpenAI /v1/chat/completions (native support for translate-bridge JSON blocks mode)
 *   - Protects fenced code blocks, inline code, file paths, URLs, CLI flags, env vars,
 *     technical identifiers, and XML tags with restore-safe placeholders
 *   - Single-pass block translation (avoids per-line/per-cell request amplification)
 *   - Bounded LRU cache (4,000 entries)
 */

import http from 'node:http'

const HOST = process.env.TRANSLATE_BRIDGE_HOST || '127.0.0.1'
const PORT = Number(process.env.TRANSLATE_BRIDGE_PORT || 18787)
const LLAMA_URL = (process.env.HYMT_SERVER_URL || 'http://127.0.0.1:18788').replace(/\/+$/, '')
const LLAMA_TIMEOUT_MS = Number(process.env.HYMT_TIMEOUT_MS || 45000)
const ONLINE_TIMEOUT_MS = Number(process.env.ONLINE_TIMEOUT_MS || 8000)
const MAX_CACHE = Number(process.env.TRANSLATE_BRIDGE_CACHE_SIZE || 4000)
const MAX_CHUNK_CHARS = 1800
const BLOCK_CONCURRENCY = 2
const GOOGLE_429_COOLDOWN_MS = 10 * 60 * 1000

const cache = new Map()
const stats = {
  startedAt: new Date().toISOString(),
  requests: 0,
  cacheHits: 0,
  localCalls: 0,
  localErrors: 0,
  googleCalls: 0,
  googleErrors: 0,
  googleCooldownUntil: 0,
  mymemoryCalls: 0,
  mymemoryErrors: 0,
}

function cacheGet(key) {
  if (!cache.has(key)) return undefined
  const val = cache.get(key)
  cache.delete(key)
  cache.set(key, val)
  stats.cacheHits++
  return val
}

function cacheSet(key, val) {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, val)
  if (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value
    cache.delete(oldest)
  }
}

// ============================================================================
// Placeholder protection for code, paths, flags, URLs, XML tags, identifiers
// ============================================================================

const CODE_EXTS =
  'py|ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|toml|sh|bash|zsh|md|txt|csv|tsv|log|pt|pth|ckpt|onnx|cu|cuh|cpp|cc|c|h|hpp|rs|go|java|html|css|scss|sql|env|cfg|ini|lock|service|jsonl|gguf'

const PROTECT_PATTERNS = [
  // 1. Fenced code blocks
  /```[\s\S]*?```|~~~[\s\S]*?~~~/g,
  // 2. Inline code spans (double or single backticks)
  /``[^`\n]+``|`[^`\n]+`/g,
  // 3. URLs (http, https, file, ssh)
  /(?:https?|file|ssh):\/\/[^\s<>()[\]"'`]+/g,
  // 4. XML / HTML tags
  /<\/?[A-Za-z][A-Za-z0-9_-]*(?:\s+[^<>\n]*)?\/?>/g,
  // 5. Unix/relative/home/Windows file paths
  /(?:~\/|\.\.?\/|\/(?:[A-Za-z0-9._-]+\/)+)[A-Za-z0-9._/@:-]+|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}\b|[A-Za-z]:\\[^\s"'`<>|]+/g,
  // 6. Standalone filenames with technical extensions
  new RegExp(`\\b[A-Za-z0-9][A-Za-z0-9._-]*\\.(?:${CODE_EXTS})\\b`, 'g'),
  // 7. CLI flags (--flag, --flag=val), shell env vars ($VAR, ${VAR}), and ALL_CAPS_WITH_UNDERSCORE or VAR=val
  /(?<![A-Za-z0-9_])--[A-Za-z][A-Za-z0-9_-]*(?:=[^\s,，。；;)]+)?|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\b[A-Z][A-Z0-9_]{1,}=[^\s,，。；;)]+/g,
  // 8. snake_case, module.attr, Pascal/camelCase code identifiers
  /\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b|\b[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_.]+\b|\b[A-Z]{2,}[a-z][A-Za-z0-9]*\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/g,
]

const PLACEHOLDER_RE = /ZXQ\s*(\d+)\s*XZ/gi
const HAN_RE = /\p{Script=Han}/u

function protectText(text) {
  const tokens = []
  let out = text
  for (const pattern of PROTECT_PATTERNS) {
    out = out.replace(pattern, (match, offset, full) => {
      if (/^ZXQ\d+XZ$/i.test(match)) return match
      const id = tokens.length
      tokens.push(match)
      const prev = offset > 0 ? full[offset - 1] : ''
      const next = offset + match.length < full.length ? full[offset + match.length] : ''
      const padL = prev && !/[\s([{"'「（《【]/.test(prev) ? ' ' : ''
      const padR = next && !/[\s)\]}"'.,;:!?，。；：！？）》】]/.test(next) ? ' ' : ''
      return `${padL}ZXQ${id}XZ${padR}`
    })
  }
  return { masked: out, tokens }
}

function restoreText(translated, tokens, targetLang) {
  if (tokens.length === 0) return translated
  let out = translated.replace(PLACEHOLDER_RE, (full, idxStr) => {
    const idx = Number(idxStr)
    return idx >= 0 && idx < tokens.length ? tokens[idx] : full
  })
  out = out.replace(/\*\*\s+([^\n*]+?)\s+\*\*/g, '**$1**')
  if (targetLang.startsWith('zh')) {
    out = out.replace(/\s+([，。；：！？、）》】])/g, '$1')
    out = out.replace(/([（《【])\s+/g, '$1')
  }
  return out.replace(/[ \t]{2,}/g, ' ')
}

function hasTranslatableLetters(masked) {
  const stripped = masked.replace(PLACEHOLDER_RE, '')
  return /\p{L}/u.test(stripped)
}

// ============================================================================
// Translation Backends:
//   1. Local Pure-CPU HY-MT1.5-1.8B (zero 429, zero VRAM, 100% offline)
//   2. Google Translate (with 10-min 429 circuit breaker)
//   3. MyMemory Free API (short text fallback)
// ============================================================================

async function fetchWithTimeout(url, init = {}, timeoutMs = ONLINE_TIMEOUT_MS) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

function hymtPrompt(text, targetLang) {
  if (targetLang === 'en') {
    return `将以下文本翻译为英文，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`
  }
  if (targetLang === 'zh-CN') {
    return `将以下文本翻译为中文，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`
  }
  if (targetLang === 'zh-TW') {
    return `将以下文本翻译为繁体中文，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`
  }
  const names = { ja: 'Japanese', ko: 'Korean', fr: 'French', de: 'German', es: 'Spanish' }
  const langName = names[targetLang] || targetLang
  return `Translate the following segment into ${langName}, without additional explanation.\n\n${text}`
}

async function localHymtTranslate(text, targetLang) {
  stats.localCalls++
  const maxTokens = Math.min(2048, Math.max(128, Math.ceil(text.length * 2.5)))
  const res = await fetchWithTimeout(
    `${LLAMA_URL}/v1/chat/completions`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'hy-mt1.5-1.8b',
        messages: [{ role: 'user', content: hymtPrompt(text, targetLang) }],
        temperature: 0.2,
        top_k: 20,
        top_p: 0.6,
        repeat_penalty: 1.05,
        max_tokens: maxTokens,
        stream: false,
      }),
    },
    LLAMA_TIMEOUT_MS,
  )
  if (!res.ok) {
    stats.localErrors++
    throw new Error(`Local HY-MT HTTP ${res.status}`)
  }
  const data = await res.json()
  let out = data?.choices?.[0]?.message?.content
  if (typeof out !== 'string' || !out.trim()) {
    stats.localErrors++
    throw new Error('Local HY-MT returned empty answer')
  }
  out = out.trim()
  // Guard against occasional model echoing wrapper tags
  out = out.replace(/^<target>([\s\S]*)<\/target>$/i, '$1').trim()
  return out
}

async function googleTranslateRaw(text, targetLang) {
  if (Date.now() < stats.googleCooldownUntil) {
    throw new Error('Google Translate in 429 cooldown')
  }
  stats.googleCalls++
  const tl = targetLang === 'zh-CN' ? 'zh-CN' : targetLang === 'zh-TW' ? 'zh-TW' : targetLang
  const body = new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl,
    dt: 't',
    q: text,
  })
  const res = await fetchWithTimeout('https://translate.googleapis.com/translate_a/single', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    },
    body: body.toString(),
  })
  if (res.status === 429) {
    stats.googleErrors++
    stats.googleCooldownUntil = Date.now() + GOOGLE_429_COOLDOWN_MS
    throw new Error('Google Translate HTTP 429 (cooldown 10m)')
  }
  if (!res.ok) {
    stats.googleErrors++
    throw new Error(`Google Translate HTTP ${res.status}`)
  }
  const data = await res.json()
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    stats.googleErrors++
    throw new Error('Google Translate unexpected payload')
  }
  return data[0]
    .filter(seg => Array.isArray(seg) && typeof seg[0] === 'string')
    .map(seg => seg[0])
    .join('')
}

async function mymemoryTranslateRaw(text, targetLang) {
  if (Buffer.byteLength(text, 'utf8') > 480) {
    throw new Error('Text exceeds MyMemory 500-byte limit')
  }
  stats.mymemoryCalls++
  const from = targetLang === 'en' ? 'zh-CN' : 'en'
  const to = targetLang === 'zh-CN' ? 'zh-CN' : targetLang === 'zh-TW' ? 'zh-TW' : targetLang
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(`${from}|${to}`)}`
  const res = await fetchWithTimeout(url, {
    headers: { 'user-agent': 'Mozilla/5.0' },
  })
  if (!res.ok) {
    stats.mymemoryErrors++
    throw new Error(`MyMemory HTTP ${res.status}`)
  }
  const data = await res.json()
  const out = data?.responseData?.translatedText
  if (typeof out !== 'string' || !out.trim() || data?.quotaFinished) {
    stats.mymemoryErrors++
    throw new Error('MyMemory empty or quota exhausted')
  }
  return out.trim()
}

async function translatePlainChunk(chunk, targetLang) {
  if (!chunk.trim()) return chunk
  const key = `${targetLang}\0${chunk}`
  const hit = cacheGet(key)
  if (hit !== undefined) return hit

  const errs = []
  let result

  // 1. Primary: Local Pure-CPU HY-MT1.5-1.8B (zero rate-limit, zero VRAM)
  try {
    const out = await localHymtTranslate(chunk, targetLang)
    if (!(targetLang === 'en' && HAN_RE.test(out))) {
      result = out
    } else {
      errs.push('local-hymt left Chinese chars')
      // Retry once with strict English instruction
      try {
        const retry = await localHymtTranslate(chunk, targetLang)
        if (!HAN_RE.test(retry)) result = retry
        else result = retry // fall through to online check below
      } catch (e2) {
        errs.push(`local-hymt retry: ${e2.message}`)
      }
    }
  } catch (err) {
    errs.push(`local-hymt=(${err.message})`)
  }

  // 2. Fallback 1: Google Translate (auto-skipped during 429 cooldown)
  if (result === undefined || (targetLang === 'en' && HAN_RE.test(result))) {
    try {
      const g = await googleTranslateRaw(chunk, targetLang)
      if (!(targetLang === 'en' && HAN_RE.test(g))) result = g
    } catch (err) {
      errs.push(`google=(${err.message})`)
    }
  }

  // 3. Fallback 2: MyMemory (for short segments)
  if (result === undefined || (targetLang === 'en' && HAN_RE.test(result))) {
    try {
      const m = await mymemoryTranslateRaw(chunk, targetLang)
      if (!(targetLang === 'en' && HAN_RE.test(m))) result = m
    } catch (err) {
      errs.push(`mymemory=(${err.message})`)
    }
  }

  if (result === undefined) {
    throw new Error(`all translators failed: ${errs.join('; ')}`)
  }

  cacheSet(key, result)
  return result
}

function splitLongText(text, maxLen = MAX_CHUNK_CHARS) {
  if (text.length <= maxLen) return [text]
  const chunks = []
  let current = ''
  for (const part of text.split(/(?<=[。！？.!?\n])\s*/)) {
    if (current.length + part.length > maxLen && current) {
      chunks.push(current)
      current = part
    } else {
      current += part
    }
  }
  if (current) chunks.push(current)
  return chunks
}

async function translateSegment(text, targetLang) {
  if (!text || !text.trim()) return text
  const { masked, tokens } = protectText(text)
  if (!hasTranslatableLetters(masked)) return text
  const parts = splitLongText(masked)
  const translatedParts = []
  for (const part of parts) {
    translatedParts.push(await translatePlainChunk(part, targetLang))
  }
  return restoreText(translatedParts.join(''), tokens, targetLang)
}

// ============================================================================
// Single-pass Markdown block translation (preserves structure with minimal calls)
// ============================================================================

const HEADING_RE = /^(\s*#{1,6}\s+)([\s\S]+)$/

async function translateMarkdownBlock(block, targetLang) {
  if (!block || !block.trim()) return block
  if (/^\s*(```|~~~)/.test(block)) return block

  // Single heading line: preserve exact "# " prefix outside model
  if (!block.includes('\n')) {
    const hm = HEADING_RE.exec(block)
    if (hm) {
      return `${hm[1]}${await translateSegment(hm[2], targetLang)}`
    }
  }

  // Translate entire block in a single pass (HY-MT1.5 preserves lists/tables/bullets natively)
  return translateSegment(block, targetLang)
}

async function translateWholeMarkdown(text, targetLang) {
  const fenceSplit = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g)
  const out = []
  for (let i = 0; i < fenceSplit.length; i++) {
    const part = fenceSplit[i]
    if (i % 2 === 1) {
      out.push(part)
    } else if (part) {
      const paras = part.split(/(\n{2,})/)
      const translatedParas = []
      for (let j = 0; j < paras.length; j++) {
        if (j % 2 === 1) translatedParas.push(paras[j])
        else translatedParas.push(await translateMarkdownBlock(paras[j], targetLang))
      }
      out.push(translatedParas.join(''))
    }
  }
  return out.join('')
}

// ============================================================================
// OpenAI /v1/chat/completions adapter
// ============================================================================

function detectTargetLang(systemPrompt, userContent) {
  const sys = systemPrompt || ''
  if (/\binto\s+English\b/i.test(sys)) return 'en'
  if (/\binto\s+Traditional\s+Chinese\b/i.test(sys)) return 'zh-TW'
  if (/\binto\s+(?:Simplified\s+)?Chinese\b/i.test(sys) || /简体中文|中文/.test(sys)) return 'zh-CN'
  if (/\binto\s+Japanese\b/i.test(sys)) return 'ja'
  if (/\binto\s+Korean\b/i.test(sys)) return 'ko'
  if (/\binto\s+French\b/i.test(sys)) return 'fr'
  if (/\binto\s+German\b/i.test(sys)) return 'de'
  if (/\binto\s+Spanish\b/i.test(sys)) return 'es'
  return HAN_RE.test(userContent) ? 'en' : 'zh-CN'
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
  return results
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (err) {
        reject(new Error(`Invalid JSON: ${err.message}`))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function handleChatCompletions(req, res) {
  stats.requests++
  const body = await readJsonBody(req)
  const messages = Array.isArray(body.messages) ? body.messages : []
  const systemMsg = messages.find(m => m.role === 'system')?.content || ''
  const userMsgs = messages.filter(m => m.role === 'user')
  const rawUser = userMsgs[userMsgs.length - 1]?.content
  const userContent =
    typeof rawUser === 'string'
      ? rawUser
      : Array.isArray(rawUser)
        ? rawUser.filter(p => p.type === 'text').map(p => p.text).join('\n')
        : ''

  const targetLang = detectTargetLang(String(systemMsg), userContent)
  const wantsJsonBlocks =
    body.response_format?.type === 'json_object' || /"blocks"\s*:\s*\[/.test(String(systemMsg))

  let content
  if (wantsJsonBlocks) {
    let blocks
    try {
      const parsed = JSON.parse(userContent)
      if (Array.isArray(parsed) && parsed.every(x => typeof x === 'string')) {
        blocks = parsed
      }
    } catch {
      blocks = undefined
    }
    if (blocks) {
      const translatedBlocks = await mapConcurrent(blocks, BLOCK_CONCURRENCY, blk =>
        translateMarkdownBlock(blk, targetLang),
      )
      content = JSON.stringify({ blocks: translatedBlocks })
    } else {
      const translated = await translateWholeMarkdown(userContent, targetLang)
      content = JSON.stringify({ blocks: [translated] })
    }
  } else {
    content = await translateWholeMarkdown(userContent, targetLang)
    if (/short status label/i.test(String(systemMsg))) {
      content = content.replace(/\s*\n+\s*/g, ' ').trim()
    }
  }

  sendJson(res, 200, {
    id: `chatcmpl-tb-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body.model || 'free-translate',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return sendJson(res, 200, {
        status: 'ok',
        backends: ['local-hy-mt1.5-1.8b-cpu', 'google-gtx', 'mymemory'],
        gpuVramUsed: '0 MiB (CPU-only)',
        cacheSize: cache.size,
        stats,
      })
    }
    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      return sendJson(res, 200, {
        object: 'list',
        data: [{ id: 'free-translate', object: 'model', owned_by: 'local-translate-bridge' }],
      })
    }
    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      return await handleChatCompletions(req, res)
    }
    sendJson(res, 404, { error: { message: `Not found: ${req.method} ${url.pathname}` } })
  } catch (err) {
    console.error('[translate-bridge-server]', err)
    sendJson(res, 502, { error: { message: err instanceof Error ? err.message : String(err) } })
  }
})

server.listen(PORT, HOST, () => {
  console.log(
    `[translate-bridge-server] listening on http://${HOST}:${PORT}/v1 (primary: local CPU HY-MT1.5-1.8B at ${LLAMA_URL}, 0 VRAM)`,
  )
})
