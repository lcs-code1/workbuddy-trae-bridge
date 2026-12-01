/**
 * 文本 → 工具调用适配器（Text-to-ToolCall Adapter）。
 *
 * 上游（WorkBuddy chat）没有 OpenAI 的 tools / tool_calls 结构。本模块在桥内
 * 完成双向转换，让 Trae 的智能体回路可以在这个模型上执行文件操作等工具：
 *
 *   请求侧（OpenAI → 上游文本）
 *     - 把 Trae 请求里的 tools 定义折进一条 system 提示，约定严格的
 *       `<tool_call>{"name":...,"arguments":{...}}</tool_call>` 文本协议；
 *     - 历史里的 assistant.tool_calls 序列化为协议块（模型能看到自己上轮
 *       发起过什么调用），tool 角色的结果折叠成 `[TOOL_RESULT tool=<名>]`。
 *
 *   响应侧（上游文本 → OpenAI）
 *     - 流式扫描 `<tool_call>...</tool_call>` 块：块外文本照常作为 content
 *       流出，块内 JSON 转成 OpenAI `delta.tool_calls`；
 *     - 出现过至少一个工具调用时 finish_reason 为 `tool_calls`，Trae 便会
 *       执行工具并回传结果，形成完整智能体循环。
 */

const OPEN = '<tool_call>'
const CLOSE = '</tool_call>'

export interface OpenAiTool {
  type?: string
  function?: {
    name?: string
    description?: string
    parameters?: unknown
  }
}

export interface ToolCallOut {
  id: string
  name: string
  /** OpenAI 规范：arguments 是 JSON 字符串 */
  arguments: string
}

export interface BridgeEvent {
  content?: string
  toolCall?: ToolCallOut
}

export interface WorkBuddyMessage {
  role: string
  content: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// ---------------------------------------------------------------------------
// 请求侧：tools 提取与 system 协议注入
// ---------------------------------------------------------------------------

export function extractOpenAiTools(value: unknown): OpenAiTool[] {
  if (!Array.isArray(value)) return []
  const out: OpenAiTool[] = []
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const fn = isRecord(raw['function']) ? raw['function'] as Record<string, unknown> : {}
    const name = typeof fn['name'] === 'string' ? fn['name'] : ''
    if (name === '') continue
    out.push({
      type: typeof raw['type'] === 'string' ? raw['type'] : 'function',
      function: {
        name,
        ...typeof fn['description'] === 'string' ? { description: fn['description'] } : {},
        ...(fn['parameters'] !== undefined ? { parameters: fn['parameters'] } : {}),
      },
    })
  }
  return out
}

export function buildToolSystemPrompt(tools: OpenAiTool[]): string {
  const lines = tools.map(tool => {
    const fn = tool.function!
    const params = fn.parameters ?? {}
    const desc = fn.description ?? ''
    return `- ${fn.name}: ${desc}\n  parameters: ${JSON.stringify(params)}`
  })
  return [
    '你运行在一个 IDE 智能体环境中，可以调用下列工具来读写文件、执行命令等，从而完成用户任务。',
    '可用工具清单：',
    '<tools>',
    ...lines,
    '</tools>',
    '',
    `需要调用工具时，必须严格输出如下格式（可一次输出多个，每个独占一段）：`,
    `${OPEN}{"name":"工具名","arguments":{参数对象}}${CLOSE}`,
    '调用规则：',
    '1. 需要调用工具时，回复只包含 tool_call 标签，不要附加任何其他文字；',
    '2. arguments 必须是合法 JSON，且严格符合对应工具的 parameters 定义；',
    '3. 不需要工具时正常回答，绝不要输出 tool_call 标签；',
    '4. 收到 [TOOL_RESULT ...] 后基于结果继续任务；不要重复发起完全相同的调用。',
  ].join('\n')
}

function serializeAssistantCalls(calls: unknown): string {
  const parts: string[] = []
  if (!Array.isArray(calls)) return ''
  for (const raw of calls) {
    if (!isRecord(raw)) continue
    const fn = isRecord(raw['function']) ? raw['function'] as Record<string, unknown> : {}
    const name = typeof fn['name'] === 'string' ? fn['name'] : ''
    if (name === '') continue
    const args = typeof fn['arguments'] === 'string' ? fn['arguments'] : '{}'
    // 尽量产出单行合法 JSON；arguments 解析失败时按原样字符串嵌入
    let body: string
    try {
      body = JSON.stringify({ name, arguments: JSON.parse(args) })
    } catch {
      body = `{"name":${JSON.stringify(name)},"arguments":${JSON.stringify(args)}}`
    }
    parts.push(`${OPEN}${body}${CLOSE}`)
  }
  return parts.join('\n')
}

/**
 * 带 tools 的消息转换：system 协议置顶，历史 tool_calls / tool 结果文本化。
 */
export function toWorkBuddyMessagesWithTools(openaiMessages: unknown, tools: OpenAiTool[]): WorkBuddyMessage[] {
  const out: WorkBuddyMessage[] = [{ role: 'system', content: buildToolSystemPrompt(tools) }]
  const callNames = new Map<string, string>()
  for (const raw of Array.isArray(openaiMessages) ? openaiMessages : []) {
    if (!isRecord(raw)) continue
    const role = typeof raw['role'] === 'string' ? raw['role'] : 'user'
    let content = textOfContent(raw['content'])

    if (role === 'assistant') {
      const callsText = serializeAssistantCalls(raw['tool_calls'])
      if (Array.isArray(raw['tool_calls'])) {
        for (const call of raw['tool_calls'] as unknown[]) {
          if (!isRecord(call)) continue
          const id = typeof call['id'] === 'string' ? call['id'] : ''
          const fn = isRecord(call['function']) ? call['function'] as Record<string, unknown> : {}
          if (id !== '' && typeof fn['name'] === 'string') callNames.set(id, fn['name'])
        }
      }
      if (callsText !== '') content = content === '' ? callsText : `${content}\n${callsText}`
    }

    if (role === 'tool') {
      const id = typeof raw['tool_call_id'] === 'string' ? raw['tool_call_id'] : ''
      const name = callNames.get(id) ?? (id !== '' ? id : 'unknown')
      content = `[TOOL_RESULT tool=${name}] ${content}`
    }

    if (content.trim() === '' && role !== 'assistant') continue
    if (content.trim() === '') continue
    out.push({ role: role === 'tool' ? 'user' : role, content })
  }
  return out
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : ''))
      .join('')
  }
  return ''
}

// ---------------------------------------------------------------------------
// 响应侧：流式 tool_call 解析
// ---------------------------------------------------------------------------

/** 流结束后仍留在缓冲里的 OPEN 前缀长度上限（防止标签被逐字流出）。 */
function partialOpenSuffix(text: string): string {
  for (let len = Math.min(OPEN.length - 1, text.length); len > 0; len--) {
    if (OPEN.startsWith(text.slice(text.length - len))) return text.slice(text.length - len)
  }
  return ''
}

export interface ToolCallStreamAdapter {
  push(text: string): BridgeEvent[]
  flush(): BridgeEvent[]
  toolCallCount(): number
}

/**
 * 解析一个 `<tool_call>` 载荷，失败时尽力修复而不是直接丢弃。
 *
 * 实测上游最常见的失败模式（issue：Trae 里工具不触发，回复出现
 * `[未解析的工具调用]`）：模型在 JSON 字符串值里写了**原始换行符**——
 * 多行编辑内容几乎必然触发，而 `JSON.parse` 对字符串内的裸控制字符
 * 直接抛 `SyntaxError`。修复通道按字符扫描、只在字符串字面量内部把
 * 裸控制字符转义成 `\n` / `\r` / `\t` / `\uXXXX` 后重试；顺带剥掉
 * 模型偶尔裹上的 markdown 围栏。两路都失败才返回 undefined。
 */
export function parseToolCallPayload(payload: string): { name: string, arguments: string } | undefined {
  let text = payload.trim()
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/)
  if (fence !== null) text = fence[1].trim()
  for (const attempt of [text, escapeRawControlsInStrings(text)]) {
    try {
      const parsed: unknown = JSON.parse(attempt)
      if (!isRecord(parsed) || typeof parsed['name'] !== 'string') continue
      const rawArgs = parsed['arguments']
      let args: string
      if (typeof rawArgs === 'string') {
        // 模型把参数整体字符串化时，能还原成对象就还原，否则原样透传
        try {
          const inner: unknown = JSON.parse(rawArgs)
          args = isRecord(inner) || Array.isArray(inner) ? JSON.stringify(inner) : rawArgs
        } catch {
          args = rawArgs
        }
      } else if (isRecord(rawArgs) || Array.isArray(rawArgs)) {
        args = JSON.stringify(rawArgs)
      } else {
        args = '{}'
      }
      return { name: parsed['name'], arguments: args }
    } catch {
      // 尝试下一路
    }
  }
  return undefined
}

/** 只在 JSON 字符串字面量内部，把裸控制字符转义；字符串外的原样保留。 */
function escapeRawControlsInStrings(text: string): string {
  let out = ''
  let inString = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (inString) {
      if (ch === '\\' && index + 1 < text.length) {
        out += ch + text[index + 1]
        index += 1
        continue
      }
      if (ch === '"') {
        inString = false
        out += ch
        continue
      }
      const code = ch.charCodeAt(0)
      if (code === 10) { out += '\\n'; continue }
      if (code === 13) { out += '\\r'; continue }
      if (code === 9) { out += '\\t'; continue }
      if (code < 32) { out += `\\u${code.toString(16).padStart(4, '0')}`; continue }
      out += ch
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    out += ch
  }
  return out
}

export function createToolCallStream(): ToolCallStreamAdapter {
  let buffer = ''
  let inside = false
  let seq = 0
  let count = 0

  function emitToolCall(payload: string): BridgeEvent | null {
    const parsed = parseToolCallPayload(payload)
    if (parsed === undefined) {
      return { content: `[未解析的工具调用] ${payload}` }
    }
    const { name, arguments: args } = parsed
    seq += 1
    count += 1
    return { toolCall: { id: `call_wb_${seq}`, name, arguments: args } }
  }

  return {
    push(text: string): BridgeEvent[] {
      if (text === '') return []
      buffer += text
      const events: BridgeEvent[] = []
      // 循环推进：不在块内找 OPEN，在块内找 CLOSE
      while (true) {
        if (!inside) {
          const idx = buffer.indexOf(OPEN)
          if (idx === -1) {
            const hold = partialOpenSuffix(buffer)
            const emitText = hold === '' ? buffer : buffer.slice(0, buffer.length - hold.length)
            if (emitText !== '') events.push({ content: emitText })
            buffer = hold
            break
          }
          if (idx > 0) events.push({ content: buffer.slice(0, idx) })
          buffer = buffer.slice(idx + OPEN.length)
          inside = true
          continue
        }
        const idx = buffer.indexOf(CLOSE)
        if (idx === -1) break // 块未闭合，继续等
        const event = emitToolCall(buffer.slice(0, idx).trim())
        if (event !== null) events.push(event)
        buffer = buffer.slice(idx + CLOSE.length)
        inside = false
      }
      return events
    },
    flush(): BridgeEvent[] {
      const events: BridgeEvent[] = []
      if (inside) {
        // 流在块内中断：能解析就补发调用，否则原文退还为 content
        const event = emitToolCall(buffer.trim())
        if (event !== null) events.push(event)
        buffer = ''
        inside = false
        return events
      }
      if (buffer !== '') events.push({ content: buffer })
      buffer = ''
      return events
    },
    toolCallCount(): number {
      return count
    },
  }
}
