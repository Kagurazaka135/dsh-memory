/**
 * 会话扫描 —— 夜间整理要从"当天聊过什么"里发现问题。
 *
 * 只做只读扫描：用宿主 `sessionQuery`（若挂载）列出会话、读事件，
 * 提取 user/assistant 文本喂给整理模型。不写任何会话内容、不激活会话。
 */
import { disposeValue, type ObservationLike, type SessionEventLike, type SessionQueryLike, type SessionRecordLike } from './host.ts'

export interface SessionDigest {
  id: string
  createdAt?: number
  title?: string
  lines: string[]
}

const MAX_LINES_PER_SESSION = 80
const MAX_CHARS_PER_LINE = 400
const MAX_TOTAL_CHARS = 24_000

/** 取最近 n 天（含今天）的会话列表；没有 now 参数时按调用时刻。 */
export async function listRecentSessions(
  query: SessionQueryLike,
  options: { days: number; limit: number; signal?: AbortSignal },
): Promise<SessionRecordLike[]> {
  const records = await query.listSessions(options.signal)
  const cutoff = Date.now() - options.days * 24 * 60 * 60 * 1000
  const recent = records
    .filter(record => {
      const created = record.header.createdAt
      return created === undefined || created >= cutoff
    })
    .sort((a, b) => (b.header.createdAt ?? 0) - (a.header.createdAt ?? 0))
  return recent.slice(0, Math.min(options.limit, 40))
}

/** 把一场会话读成"人类可读摘要行"（只读字面量文本，忽略工具噪声）。 */
export async function digestSession(
  query: SessionQueryLike,
  sessionId: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionDigest | undefined> {
  let observation: ObservationLike | undefined
  try {
    observation = await query.observeSession(sessionId, { signal: options.signal, projectionMode: 'none' })
    const lines = extractLines(observation.events)
    if (lines.length === 0) return undefined
    return { id: sessionId, createdAt: observation.header.createdAt, lines }
  } catch {
    return undefined
  } finally {
    disposeValue(observation)
  }
}

function extractLines(events: readonly SessionEventLike[]): string[] {
  const lines: string[] = []
  let totalChars = 0
  for (const event of events) {
    if (lines.length >= MAX_LINES_PER_SESSION || totalChars >= MAX_TOTAL_CHARS) break
    const data = event.data
    if (data === undefined) continue
    if (event.type === 'user/message') {
      const text = textOf(data.content)
      // 跳过整理自己注入的提示与系统噪声
      if (text === '' || text.includes('dsh-memory') || text.includes('记忆整理')) continue
      lines.push(`用户: ${clip(text)}`)
      totalChars += text.length
    } else if (event.type === 'assistant/message') {
      const message = data.message as { content?: unknown } | undefined
      const text = textOf(message?.content)
      if (text === '') continue
      lines.push(`助手: ${clip(text)}`)
      totalChars += text.length
    }
  }
  return lines
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_CHARS_PER_LINE ? `${flat.slice(0, MAX_CHARS_PER_LINE)}…` : flat
}

// ---------- 细节沉淀（会话 → 原文级回查底稿） ----------
//
// 与 digestSession 是**两套预算**：摘要是喂模型的（80 行/400 字/24k 字，往小压）；
// 细节是落盘给人/回查用的（60k 字，尽量保原文）。别把两套常量合并。

/** 单场细节总字数上限（超过就截断并在文末标记）。 */
export const DETAIL_MAX_TOTAL_CHARS = 60_000
/** 单条工具结果收进细节的字数**默认**上限（config.detail_tool_result_max_chars 覆盖）。 */
export const DETAIL_TOOL_RESULT_CHARS = 800

/**
 * 细节层**白名单**：只渲染这四类，其余一律不渲染但收集进文档末尾的「未收录」注释。
 *
 * 这四个名字全部按宿主源码核实过（不再靠排除法猜）：
 * - `user/message` / `assistant/message`：会话消息事件；
 * - `tool/call`：`session.append("tool/call", { turn, step, callId, name, arguments })`
 *   （dsh-agent-loop/lib/index.js appendToolCall）；
 * - `tool/result`：`session.append("tool/result", { turn, step, message, … })`
 *   （同上 appendToolResult；message 由 dsh-llm 的 createToolResultMessage 造出）。
 * 真实宿主其余类型是斜杠风格（step/start、agent/inbox/spliced、session-log-*…），
 * 排除法正则追不上——白名单+未收录注释是显式机制，新类型来了不再猜。
 */
const DETAIL_ALLOWED = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result'])

export interface DetailCapture {
  /** 本次新增的细节正文（可能为空串 = 没有可沉淀的新内容）。 */
  text: string
  /** 观测时该会话的事件总数（写台账/索引快照用）。 */
  eventsSeen: number
  /** 观测时最后一个事件的时间戳（没有时间信息则 -1）。 */
  lastTime: number
  /** true = 会话被轮转/压缩导致事件数变少，本次按 lastTime 之后补收（有断档）。 */
  gap: boolean
}

export interface CaptureDetailOptions {
  /** 从第几个事件开始收（= 台账里记录的 events_seen；0 = 全收）。 */
  fromSeq: number
  /** 台账里记录的 last_event_time；gap 分支只收比它新的事件（未知传 -1）。 */
  lastTime?: number
  maxChars?: number
  toolResultMaxChars?: number
  signal?: AbortSignal
}

/**
 * 把一场会话从 fromSeq 起的新事件沉淀成细节正文。
 *
 * - `events.length >= fromSeq` → 取 `events.slice(fromSeq)`；
 * - 否则（会话被压缩/轮转）→ 取 `time > lastTime` 的，并返回 `gap: true`；
 * - 输出 0 行 → `text` 为空串（调用方不写文件）；观测失败才返回 undefined。
 *
 * 只读：observeSession 观测租约在 finally 里释放，不写任何会话内容。
 */
export async function captureDetail(
  query: SessionQueryLike,
  sessionId: string,
  options: CaptureDetailOptions,
): Promise<DetailCapture | undefined> {
  const fromSeq = Math.max(0, Math.floor(options.fromSeq))
  const lastTime = options.lastTime ?? -1
  const maxChars = options.maxChars ?? DETAIL_MAX_TOTAL_CHARS
  const toolResultMaxChars = options.toolResultMaxChars ?? DETAIL_TOOL_RESULT_CHARS
  let observation: ObservationLike | undefined
  try {
    observation = await query.observeSession(sessionId, { signal: options.signal, projectionMode: 'none' })
    const events = observation.events
    const eventsSeen = events.length
    const lastEventTime = lastEventTimeOf(events)
    let selected: readonly SessionEventLike[]
    let gap = false
    if (eventsSeen >= fromSeq) {
      selected = events.slice(fromSeq)
    } else {
      gap = true
      selected = lastTime >= 0 ? events.filter(event => (event.time ?? 0) > lastTime) : []
    }
    const rendered = renderDetailEvents(selected, maxChars, toolResultMaxChars)
    let text = rendered.text
    if (text !== '' && rendered.droppedTypes.length > 0) {
      text += `\n\n<!-- 未收录事件类型：${rendered.droppedTypes.join(', ')}（共 ${rendered.droppedTypes.length} 类；如需收录请改 DETAIL_ALLOWED） -->`
    }
    return { text, eventsSeen, lastTime: lastEventTime, gap }
  } catch {
    return undefined
  } finally {
    disposeValue(observation)
  }
}

function lastEventTimeOf(events: readonly SessionEventLike[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const time = events[index]?.time
    if (typeof time === 'number') return time
  }
  return -1
}

/** user/message / assistant/message → 段落（textOf 处理字符串与文本块数组；跳过 reasoning）。 */
function renderDetailEvent(event: SessionEventLike): string {
  const type = event.type
  const data = event.data
  if (type === 'user/message') {
    const text = textOf(data?.content)
    return text === '' ? '' : `## 用户\n${text}`
  }
  if (type === 'assistant/message') {
    const message = data?.message as { content?: unknown } | undefined
    const text = textOf(message?.content)
    return text === '' ? '' : `## 助手\n${text}`
  }
  return ''
}

/**
 * 两遍渲染：
 * 第一遍把 `tool/result` 按 `message.toolCallId` 建索引；
 * 第二遍按顺序渲染——`tool/call` 段把配对结果附上（结果不单独起段），
 * 配不上调用的结果（调用在上一窗口）单独成段标 `## 结果（callId …）`。
 * 白名单外的事件不渲染，类型名收集进 droppedTypes（captureDetail 写成文末注释）。
 */
function renderDetailEvents(
  events: readonly SessionEventLike[],
  maxChars: number,
  toolResultMaxChars: number,
): { text: string; droppedTypes: string[] } {
  const dropped = new Set<string>()
  const allowed = events.filter(event => {
    if (DETAIL_ALLOWED.has(event.type)) return true
    dropped.add(event.type)
    return false
  })
  const resultByCallId = new Map<string, SessionEventLike>()
  for (const event of allowed) {
    if (event.type !== 'tool/result') continue
    const callId = toolResultCallId(event)
    if (callId !== undefined) resultByCallId.set(callId, event)
  }
  const out: string[] = []
  const consumed = new Set<SessionEventLike>()
  let total = 0
  let truncated = false
  for (const event of allowed) {
    let section = ''
    if (event.type === 'tool/call') {
      const callId = toolCallCallId(event)
      const result = callId !== undefined ? resultByCallId.get(callId) : undefined
      if (result !== undefined) consumed.add(result)
      section = renderToolCall(event, result, toolResultMaxChars)
    } else if (event.type === 'tool/result') {
      if (consumed.has(event)) continue // 已并回它的调用段
      section = renderOrphanResult(event, toolResultMaxChars)
    } else {
      section = renderDetailEvent(event)
    }
    if (section === '') continue
    if (total + section.length > maxChars) {
      truncated = true
      break
    }
    out.push(section)
    total += section.length
  }
  const text = out.length === 0 ? '' : `${out.join('\n\n')}${truncated ? '\n\n…（本场细节已截断）' : ''}`
  return { text, droppedTypes: [...dropped].sort() }
}

/** tool/call 的 data：{ turn, step, callId, name, arguments }（dsh-agent-loop appendToolCall）。 */
function toolCallCallId(event: SessionEventLike): string | undefined {
  const callId = (event.data as Record<string, unknown> | undefined)?.callId
  return typeof callId === 'string' && callId !== '' ? callId : undefined
}

/** tool/result 的配对键：`message.toolCallId`（新版）或 `message.source.callId`（实测旧版两者之一必有）。 */
function toolResultCallId(event: SessionEventLike): string | undefined {
  const message = ((event.data as Record<string, unknown> | undefined)?.message ?? {}) as Record<string, unknown>
  const direct = message.toolCallId
  if (typeof direct === 'string' && direct !== '') return direct
  const source = message.source as { callId?: unknown } | undefined
  return typeof source?.callId === 'string' && source.callId !== '' ? source.callId : undefined
}

/**
 * tool/result 的正文与失败标记——**两种已核实的宿主形状**（不猜，各有出处）：
 *
 * - 新版（dsh-agent-loop appendToolResult + dsh-llm createToolResultMessage，
 *   `C:/tmp/dsh026/.../message.js:92`）：`message = { role:'tool', source:{kind:'tool',callId},
 *   toolCallId, content:[text 块…], isError }` —— isError 在 message 顶层；
 * - 实测旧版（本轮 PC 真机 JSONL 样本，session-a9aff981 三个 tool/result）：
 *   `message = { role:'user', source:{kind:'tool',callId}, content:[{ type:'tool-result',
 *   toolCallId, isError, content:[text 块…] }] }` —— isError 在 tool-result 块上。
 */
function toolResultBody(event: SessionEventLike, toolResultMaxChars: number): string {
  const message = ((event.data as Record<string, unknown> | undefined)?.message ?? {}) as Record<string, unknown>
  const parts: string[] = []
  let isError = message.isError === true
  const content = Array.isArray(message.content) ? message.content : []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'tool-result') {
      // 实测旧版：结果包在 tool-result 块里，块自带 isError 与真正的 content
      if (record.isError === true) isError = true
      const text = textOf(record.content)
      if (text !== '') parts.push(text)
    } else if (record.type === 'text') {
      // 新版：message.content 直接是 text 块
      const text = typeof record.text === 'string' ? record.text : ''
      if (text !== '') parts.push(text)
    }
  }
  const body = parts.join('\n').trim()
  const clipped = body.length > toolResultMaxChars ? `${body.slice(0, toolResultMaxChars)}…` : body
  if (clipped === '') return ''
  return `${isError ? '结果（失败）：' : '结果：'}${clipped}`
}

/** `## 工具 <name> · <参数JSON>` + `参数：…` + 配对结果一行（不单独起段）。 */
function renderToolCall(
  event: SessionEventLike,
  result: SessionEventLike | undefined,
  toolResultMaxChars: number,
): string {
  const data = (event.data ?? {}) as Record<string, unknown>
  const name = typeof data.name === 'string' && data.name.trim() !== '' ? data.name : 'unknown'
  const argsText = data.arguments === undefined ? '' : stringifyDetailValue(data.arguments)
  const lines = [argsText === '' ? `## 工具 ${name}` : `## 工具 ${name} · ${clip(argsText)}`]
  if (argsText !== '') lines.push(`参数：${argsText.slice(0, 400)}`)
  if (result !== undefined) {
    const resultLine = toolResultBody(result, toolResultMaxChars)
    if (resultLine !== '') lines.push(resultLine)
  }
  return lines.join('\n')
}

/** 配不上调用的结果（调用在上一窗口）：单独一段，标 callId 方便人去上一份找。 */
function renderOrphanResult(event: SessionEventLike, toolResultMaxChars: number): string {
  const resultLine = toolResultBody(event, toolResultMaxChars)
  if (resultLine === '') return ''
  const callId = toolResultCallId(event) ?? '未知'
  return `## 结果（callId ${callId}）\n${resultLine}`
}

function stringifyDetailValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}
