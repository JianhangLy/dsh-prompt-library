// dsh-prompt-library — 宿主半边。
// 只做一件事：把提示词库存成一个 JSON 文件，并提供回环接口给浏览器半边
// （GET 读全库 / PUT 覆盖保存全库 / POST 记一次使用 / POST 预测下一句）。
//
// 设计约束：
//   - 不 import 任何第三方/宿主包，插件以裸 ESM 发布，只依赖 node 内置模块。
//   - 路由只认回环 Host，挡掉 DNS 重绑定；不做鉴权（同源页面）。
//   - 落盘用「临时文件 + rename」，避免写一半留下坏文件。
//   - 每次整库保存前把上一版复制成 backup 文件；只记使用不改内容，不备份。
//   - rev 单调递增，PUT 带回来的 rev 与磁盘不一致时回 409，避免多窗口静默覆盖。
//   - 落盘位置复用 dsh-prompt-boost 的策略：DSH_PROFILE_DIR → DSH_HOME → ~/.dsh →
//     插件目录，保证 link 安装时不把数据写进仓库。

import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'prompt-library'

const PREFIX = '/prompt-library'
const BODY_LIMIT = 200 * 1024
const MAX_BODY_CHARS = 64 * 1024

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)(?::\d+)?$/i

function storePath() {
  const candidates = [
    process.env.DSH_PROFILE_DIR,
    process.env.DSH_HOME,
    join(homedir(), '.dsh'),
    fileURLToPath(new URL('..', import.meta.url)),
  ]
  for (const dir of candidates) {
    if (typeof dir === 'string' && dir !== '') return join(dir, 'prompt-library.json')
  }
  return join(homedir(), '.dsh', 'prompt-library.json')
}

const STORE_PATH = storePath()
const BACKUP_PATH = join(dirname(STORE_PATH), 'prompt-library.backup.json')

// 联想补全用的模型路由。默认就是本机 agent 在跑的那条，可用环境变量覆盖。
const SUGGEST_PROVIDER = process.env.DSH_PL_SUGGEST_PROVIDER || 'bailian'
const SUGGEST_MODEL = process.env.DSH_PL_SUGGEST_MODEL || 'deepseek-v4.1-flash-1017'
const SUGGEST_TIMEOUT_MS = 9000
const SUGGEST_MAX_CHARS = 40

const SUGGEST_SYSTEM = [
  '你是输入框的联想补全器：预测这个人接下来会亲手打出的那几个字。',
  '规则：',
  '1. 只输出接续部分，绝不重复他已经写下的草稿；',
  '2. 承接他这句话的意图继续写，不要另起一个话题，也不要把他的话改写一遍；',
  '3. 一句话，不分点、不加小标题、不加引号、不解释、不换行；',
  '4. 长度贴近他自己的句子，一般 8~35 个字，能收在标点处就收住；',
  '5. 保持他的语体：简短、直接、技术口吻，不客套、不煽情、不用 emoji；',
  '6. 不确定具体事实（文件名、版本号、数字）时不要编，改用不依赖事实的说法；',
  '7. 实在接不上就输出空字符串，不要硬凑。',
].join('\n')

function asText(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function asStamp(value, fallback = 0) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function normalizePrompt(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = asText(raw.id)
  const body = asText(raw.body).slice(0, MAX_BODY_CHARS)
  if (id === '' || body.trim() === '') return null
  const createdAt = asStamp(raw.createdAt) || Date.now()
  return {
    id: id.slice(0, 120),
    title: asText(raw.title).trim().slice(0, 200) || body.trim().split('\n')[0].slice(0, 40),
    body,
    group: asText(raw.group).trim().slice(0, 40),
    pinned: raw.pinned === true,
    createdAt,
    updatedAt: asStamp(raw.updatedAt) || createdAt,
    lastUsedAt: asStamp(raw.lastUsedAt),
  }
}

function normalize(raw) {
  const source = raw && typeof raw === 'object' && Array.isArray(raw.prompts) ? raw.prompts : []
  const seen = new Set()
  const prompts = []
  for (const item of source) {
    const prompt = normalizePrompt(item)
    if (prompt && !seen.has(prompt.id)) {
      seen.add(prompt.id)
      prompts.push(prompt)
    }
  }
  return { version: 1, rev: asStamp(raw && raw.rev), prompts }
}

function load() {
  try {
    return normalize(JSON.parse(readFileSync(STORE_PATH, 'utf8')))
  } catch {
    return { version: 1, rev: 0, prompts: [] }
  }
}

function conflictError(current) {
  const error = new Error('提示词库已在别处被修改，已刷新为最新内容，请重试')
  error.status = 409
  error.code = 'conflict'
  error.rev = current.rev
  return error
}

// expectedRev 为 undefined 时跳过校验（curl 手测、旧客户端都能覆盖保存）。
// withBackup 为真时，先把磁盘上的现有版本复制成备份再写。
function save(data, expectedRev, withBackup) {
  const current = load()
  if (typeof expectedRev === 'number' && expectedRev !== current.rev) throw conflictError(current)

  const next = normalize(data)
  next.rev = current.rev + 1

  mkdirSync(dirname(STORE_PATH), { recursive: true })
  if (withBackup) {
    try {
      copyFileSync(STORE_PATH, BACKUP_PATH)
    } catch {
      // 第一次保存时还没有原文件，不需要备份
    }
  }
  const temp = STORE_PATH + '.tmp'
  writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(temp, STORE_PATH)
  return next
}

function markUsed(id) {
  const data = load()
  const target = data.prompts.find((item) => item.id === id)
  if (!target) return null
  target.lastUsedAt = Date.now()
  const saved = save(data, data.rev, false)
  return { rev: saved.rev }
}

function clampText(value, limit) {
  const text = asText(value)
  return text.length <= limit ? text : text.slice(0, limit)
}

// 把「最近对话 + 最近采纳过的补全 + 常用提示词 + 当前草稿」拼成一次请求。
// 关键在于把最后一条用户消息给足篇幅：他刚交代的约束常在同一句的后半段，
// 切到 400 字就会丢掉（这是「接不上意图」的主因）。
function buildSuggestPrompt(body) {
  const draft = clampText(body && body.draft, 2000)
  const context = Array.isArray(body && body.context) ? body.context.slice(-8) : []
  const accepted = Array.isArray(body && body.accepted)
    ? body.accepted.filter((item) => typeof item === 'string' && item.trim() !== '').slice(-3)
    : []
  const library = Array.isArray(body && body.library) ? body.library.slice(0, 3) : []
  const lastUserIndex = context.reduce((found, item, index) => (item && item.role !== 'assistant' ? index : found), -1)
  const lines = []
  if (context.length > 0) {
    lines.push('【最近的对话】')
    for (let index = 0; index < context.length; index += 1) {
      const item = context[index]
      const role = item && item.role === 'assistant' ? '助手' : '用户'
      // 最后一条用户消息是当前任务的原始交代，给 1200 字；其余只留 260 字。
      const room = index === lastUserIndex ? 1200 : 260
      lines.push(role + '：' + clampText(item && item.text, room))
    }
    lines.push('')
  }
  if (accepted.length > 0) {
    lines.push('【他最近按 Tab 采纳过的补全（只模仿长度与语气，不要照抄内容）】')
    for (const item of accepted) lines.push('- ' + clampText(item, 120))
    lines.push('')
  }
  if (library.length > 0) {
    lines.push('【他存过的常用提示词（只参考语气，不要照搬）】')
    for (const item of library) {
      lines.push('- ' + clampText(item && item.title, 60) + '：' + clampText(item && item.body, 160))
    }
    lines.push('')
  }
  lines.push('【用户当前正在输入的草稿】')
  lines.push(draft)
  lines.push('')
  lines.push('只输出他接下来会打的字，不要解释。')
  return { draft, text: lines.join('\n') }
}

// 模型只该吐一段补全；这里把解释性文字、引号、重复的草稿尾巴都清掉。
function cleanSuggestion(raw, draft) {
  const firstLine = String(raw || '').replace(/\r/g, '').split('\n')[0].trim()
  let text = firstLine.replace(/^["'“”‘’「」]+/g, '').replace(/["'“”‘’「」]+$/g, '').trim()
  if (text === '') return ''
  const tail = draft.slice(-12)
  if (tail !== '' && text.startsWith(tail)) text = text.slice(tail.length).trim()
  return text.length > SUGGEST_MAX_CHARS ? text.slice(0, SUGGEST_MAX_CHARS) : text
}

// 这个端点的模型能力声明 systemPromptUpdate='in-history'，会把 system 装成一条
// role=developer 的历史消息，而百炼的 compatible-mode 不认 developer。
// 所以默认把指令折进 user 文本；万一别的路由只认 system，再按错误自动切一次并记住。
let suggestMode = 'inline'

const SUGGEST_MAX_TOKENS = 512

async function runSuggest(llm, body, mode) {
  const { draft, text } = buildSuggestPrompt(body)
  // ctx.llm 这条路关不掉思考（off 只是「不下发参数」），所以只当兜底：
  // 正常要 2~4s，直连那条路大约 0.6~0.9s。
  const maxTokens = SUGGEST_MAX_TOKENS
  const effort = 'off'
  const provider = SUGGEST_PROVIDER
  const model = SUGGEST_MODEL
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SUGGEST_TIMEOUT_MS)
  const startedAt = Date.now()
  let raw = ''
  let reasoningChars = 0
  let finish = null
  let usage = null
  let failure = null
  try {
    // 一次性调用直接走 stream()：prepareCall 的句柄要求 dispatch 时的 config 与
    // prepare 时逐字一致，多传一个 reasoningEffort 就会被判 INVALID_PREPARED_CALL。
    const options = {
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: mode === 'system' ? text : SUGGEST_SYSTEM + '\n\n' + text }] }],
      maxTokens,
      temperature: 0.4,
      signal: controller.signal,
    }
    if (effort !== null) options.reasoningEffort = effort
    if (mode === 'system') options.system = SUGGEST_SYSTEM
    const stream = llm.stream(options)
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') {
        raw += chunk.text
        if (raw.length >= SUGGEST_MAX_CHARS * 3) break
      } else if (chunk.type === 'reasoning-delta') {
        reasoningChars += chunk.text.length
      } else if (chunk.type === 'usage') {
        usage = chunk.usage
      } else if (chunk.type === 'finish' && chunk.reason) {
        finish = chunk.reason.kind
        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') failure = chunk.reason.failure
        if (chunk.reason.kind !== 'stop' && chunk.reason.kind !== 'max-tokens') break
      }
    }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  if (failure && failure.message) throw new Error(failure.message)
  return {
    suggestion: cleanSuggestion(raw, draft),
    raw,
    finish,
    usage,
    reasoningChars,
    mode,
    effort,
    maxTokens,
    ms: Date.now() - startedAt,
  }
}

// 直连百炼：pi-ai 适配器把 reasoningEffort:'off' 映射成「不下发思考参数」，模型仍
// 默认思考（实测 reasoning 272~674 字、耗时 2~4.5s）。补全只有 30 字以内、对延迟敏感，
// 所以这里直连 compatible-mode 并显式 enable_thinking:false（实测 0.8s vs 3.3s）；
// 直连不可用时（没 key、没网、接口改版）再回落到宿主的 ctx.llm。
const DASH_BASE = process.env.DSH_PL_LLM_BASE || 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const CREDENTIALS_PATH = join(homedir(), '.dsh', '.credentials.yaml')
let keyCache = null

function bailianKey() {
  if (process.env.DSH_PL_NO_DIRECT === '1') return ''
  if (keyCache !== null) return keyCache
  const fromEnv = process.env.BAILIAN_API_KEY
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    keyCache = fromEnv.trim()
    return keyCache
  }
  try {
    const text = readFileSync(CREDENTIALS_PATH, 'utf8')
    const hit = /^\s*BAILIAN_API_KEY\s*:\s*(\S+)\s*$/m.exec(text)
    keyCache = hit ? hit[1] : ''
  } catch {
    keyCache = ''
  }
  return keyCache
}

async function suggestDirect(body) {
  const key = bailianKey()
  if (key === '') return null
  const { draft, text } = buildSuggestPrompt(body)
  const maxTokens = SUGGEST_MAX_TOKENS
  const startedAt = Date.now()
  const response = await fetch(DASH_BASE + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({
      model: SUGGEST_MODEL,
      messages: [
        { role: 'system', content: SUGGEST_SYSTEM },
        { role: 'user', content: text },
      ],
      max_tokens: maxTokens,
      temperature: 0.4,
      enable_thinking: false,
      stream: false,
    }),
    signal: AbortSignal.timeout(SUGGEST_TIMEOUT_MS),
  })
  const data = await response.json()
  if (!response.ok) {
    const error = data && data.error
    throw new Error((error && (error.message || error.code)) || 'HTTP ' + response.status)
  }
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null
  const raw = choice && choice.message && typeof choice.message.content === 'string' ? choice.message.content : ''
  const usage = data && data.usage
    ? { inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens, totalTokens: data.usage.total_tokens }
    : null
  return {
    suggestion: cleanSuggestion(raw, draft),
    raw,
    finish: choice ? choice.finish_reason : null,
    usage,
    reasoningChars: 0,
    mode: 'direct',
    effort: 'none',
    maxTokens,
    ms: Date.now() - startedAt,
  }
}

async function suggestOnce(llm, body) {
  try {
    const direct = await suggestDirect(body)
    if (direct) return direct
  } catch {
    // 直连失败就交给宿主 llm；两条路都不通时下面的调用会抛错。
    if (!llm || typeof llm.stream !== 'function') throw new Error('模型调用失败')
  }
  const wanted = body && (body.mode === 'system' || body.mode === 'inline') ? body.mode : suggestMode
  try {
    const value = await runSuggest(llm, body, wanted)
    suggestMode = wanted
    return value
  } catch (error) {
    const message = String((error && error.message) || '')
    if (!/developer/i.test(message)) throw error
    const fallback = wanted === 'system' ? 'inline' : 'system'
    const value = await runSuggest(llm, body, fallback)
    suggestMode = fallback
    return value
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendError(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } })
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        const error = new Error('请求体过大')
        error.status = 413
        error.code = 'too-large'
        req.destroy()
        reject(error)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw === '' ? {} : JSON.parse(raw))
      } catch {
        const error = new Error('请求体不是合法 JSON')
        error.status = 400
        error.code = 'bad-json'
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

async function readBody(req, res) {
  try {
    return { ok: true, body: await readJson(req) }
  } catch (error) {
    sendError(res, error.status || 400, error.code || 'bad-request', error.message || '请求体无法解析')
    return { ok: false }
  }
}

async function handle(req, res, state) {
  try {
    if (!LOOPBACK_HOST.test(String((req.headers && req.headers.host) || ''))) {
      sendError(res, 403, 'forbidden', '只允许回环地址访问')
      return
    }
    const pathname = new URL(req.url || '/', 'http://localhost').pathname
    const method = req.method || 'GET'

    if (pathname === PREFIX) {
      if (method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          value: load(),
          path: STORE_PATH,
          backupPath: BACKUP_PATH,
        })
        return
      }
      if (method === 'PUT') {
        const parsed = await readBody(req, res)
        if (!parsed.ok) return
        const body = parsed.body
        if (!body || typeof body !== 'object' || !Array.isArray(body.prompts)) {
          sendError(res, 400, 'bad-shape', '缺少 prompts 数组')
          return
        }
        try {
          const value = save(body, typeof body.rev === 'number' ? body.rev : undefined, true)
          sendJson(res, 200, { ok: true, value })
        } catch (error) {
          if (error && error.status === 409) {
            // 把磁盘上的最新整库一起带回去，客户端可以直接刷新，不用再发 GET。
            sendJson(res, 409, {
              ok: false,
              error: { code: error.code, message: error.message },
              value: load(),
            })
            return
          }
          throw error
        }
        return
      }
      sendError(res, 405, 'method', '只支持 GET / PUT')
      return
    }

    if (pathname === PREFIX + '/used') {
      if (method !== 'POST') {
        sendError(res, 405, 'method', '只支持 POST')
        return
      }
      const parsed = await readBody(req, res)
      if (!parsed.ok) return
      const id = parsed.body && typeof parsed.body.id === 'string' ? parsed.body.id : ''
      const result = id === '' ? null : markUsed(id)
      if (!result) {
        sendError(res, 404, 'not-found', '没有这条提示词')
        return
      }
      sendJson(res, 200, { ok: true, rev: result.rev })
      return
    }

    if (pathname === PREFIX + '/suggest') {
      if (method !== 'POST') {
        sendError(res, 405, 'method', '只支持 POST')
        return
      }
      const parsed = await readBody(req, res)
      if (!parsed.ok) return
      const llm = state.llm
      const hasLlm = llm && typeof llm.stream === 'function'
      // 有 key 就能直连，不必等宿主 llm 服务。
      if (!hasLlm && bailianKey() === '') {
        sendJson(res, 503, {
          ok: false,
          error: { code: 'no-llm', message: '宿主没有可用的模型服务' },
          suggestion: '',
        })
        return
      }
      try {
        const outcome = await suggestOnce(llm, parsed.body || {})
        const payload = { ok: true, suggestion: outcome.suggestion }
        // 排查期：带 debug 就把原始输出与 finish 原因一起回，确认推理是否吃光 token。
        if (parsed.body && parsed.body.debug === true) {
          payload.debug = {
            raw: outcome.raw,
            finish: outcome.finish,
            usage: outcome.usage,
            reasoningChars: outcome.reasoningChars,
            mode: outcome.mode,
            effort: outcome.effort,
            maxTokens: outcome.maxTokens,
            ms: outcome.ms,
          }
        }
        sendJson(res, 200, payload)
      } catch (error) {
        // 模型失败不该让输入框报错：回 200 + 空补全，客户端静默忽略。
        sendJson(res, 200, {
          ok: false,
          error: {
            code: (error && error.code) || 'suggest-failed',
            message: (error && error.message) || '模型调用失败',
          },
          suggestion: '',
        })
      }
      return
    }

    sendError(res, 404, 'not-found', '未知接口')
  } catch (error) {
    if (res.writableEnded) return
    sendError(res, 500, 'internal', '内部错误：' + ((error && error.message) || String(error)))
  }
}

export function apply(ctx) {
  const state = { llm: null }
  // llm 是可选的：没有模型服务时 /suggest 回 503，其余接口照常工作。
  ctx.inject(['llm'], (lctx) => {
    state.llm = lctx.llm
  })
  // webServer 缺席（无头 profile）时这个回调不会跑，插件保持静默。
  ctx.inject(['webServer'], (wctx) => {
    wctx.effect(() => wctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: (req, res) => handle(req, res, state),
    }))
  })
}