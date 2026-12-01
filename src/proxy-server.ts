#!/usr/bin/env node
/**
 * WorkBuddy Trae Bridge — 本地代理入口。
 *
 * 同一个进程承载两个角色（注册为 Trae 的 MCP 服务器后随 Trae 自动拉起）：
 *   1. stdio MCP 服务器（wb_models / wb_chat / wb_credits，与 mcp-server 完全一致）
 *   2. OpenAI 兼容 HTTP 服务（127.0.0.1，默认 :8787）：
 *        GET  /v1/models              → WorkBuddy 模型目录
 *        POST /v1/chat/completions    → 对话（支持 stream SSE / 非流式）
 *        GET  /healthz                → 健康检查
 *
 * Trae 的「自定义模型」把 http://127.0.0.1:<port>/v1 当作 OpenAI 端点添加即可。
 * 端口被占用（例如开了多个 Trae 窗口）时自动退化为纯 MCP 模式，不影响启动。
 *
 * 安全：只绑定回环地址；可选 WORKBUDDY_PROXY_TOKEN 要求 Bearer 认证。
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import {
  client,
  chatWithLadder,
  describeChatFailure,
  log,
  pickModel,
  resolveCredential,
  startStdio,
} from './bridge-core.ts'
import { drainSse } from './chat-drain.ts'
import {
  createToolCallStream,
  extractOpenAiTools,
  toWorkBuddyMessagesWithTools,
  type ToolCallOut,
} from './tool-bridge.ts'

const PORT = Number(process.env['WORKBUDDY_PROXY_PORT'] ?? 8787)
const HOST = '127.0.0.1'
const TOKEN = process.env['WORKBUDDY_PROXY_TOKEN'] ?? ''
const CHAT_TIMEOUT_MS = 300_000

// ---------------------------------------------------------------------------
// OpenAI 请求 → WorkBuddy 消息
// ---------------------------------------------------------------------------

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>)['text'] === 'string'
        ? (part as Record<string, unknown>)['text'] as string
        : ''))
      .join('')
  }
  return ''
}

/**
 * 把 OpenAI messages 转成上游 messages 数组（无 tools 时的朴素路径）。
 * 已知边界：上游没有 tool 角色和 tool_calls 结构，agent 的工具结果按 user
 * 前缀降级拼入，assistant 的 tool_calls 丢弃——对话/问答不受影响。
 * 带 tools 的请求走 tool-bridge 的协议注入路径（见 toWorkBuddyMessagesWithTools）。
 */
function toWorkBuddyMessages(openaiMessages: unknown): Array<{ role: string, content: string }> {
  const out: Array<{ role: string, content: string }> = []
  for (const raw of Array.isArray(openaiMessages) ? openaiMessages : []) {
    if (typeof raw !== 'object' || raw === null) continue
    const record = raw as Record<string, unknown>
    const role = typeof record['role'] === 'string' ? record['role'] : 'user'
    let content = textOfContent(record['content'])
    if (role === 'tool') {
      content = `[工具结果] ${content}`
    }
    if (content.trim() === '') continue
    out.push({ role: role === 'tool' ? 'user' : role, content })
  }
  return out
}

// ---------------------------------------------------------------------------
// 响应工具
// ---------------------------------------------------------------------------

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(payload)
}

function sendOpenAiError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: { message, type: 'workbuddy_bridge_error' } })
}

function authorized(req: IncomingMessage): boolean {
  if (TOKEN === '') return true
  return req.headers['authorization'] === `Bearer ${TOKEN}`
}

function completionId(): string {
  return `chatcmpl-wb-${Date.now().toString(36)}`
}

// ---------------------------------------------------------------------------
// /v1/models
// ---------------------------------------------------------------------------

async function handleModels(res: ServerResponse): Promise<void> {
  const credential = await resolveCredential()
  const catalog = await client.fetchModels(credential)
  sendJson(res, 200, {
    object: 'list',
    data: catalog.models.map(model => ({
      id: model.id,
      object: 'model',
      created: 0,
      owned_by: 'workbuddy',
    })),
  })
}

// ---------------------------------------------------------------------------
// /v1/chat/completions — 流式转发
// ---------------------------------------------------------------------------

interface UpstreamFrame {
  content?: string
  reasoning?: string
  failure?: string
}

async function* parseUpstreamFrames(response: Response): AsyncGenerator<UpstreamFrame> {
  const decoder = new TextDecoder('utf-8')
  let carry = ''
  if (response.body === null) throw new Error('上游返回了空响应体')
  for await (const chunk of response.body) {
    carry += decoder.decode(chunk as Buffer, { stream: true })
    let index = carry.indexOf('\n')
    while (index >= 0) {
      const line = carry.slice(0, index).trim()
      carry = carry.slice(index + 1)
      index = carry.indexOf('\n')
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '' || payload === '[DONE]') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(payload)
      } catch {
        continue
      }
      if (typeof parsed !== 'object' || parsed === null) continue
      const frame = parsed as Record<string, unknown>
      const choices = Array.isArray(frame['choices']) ? frame['choices'] : []
      const choice = choices[0] as Record<string, unknown> | undefined
      const delta = typeof choice?.['delta'] === 'object' && choice?.['delta'] !== null
        ? choice['delta'] as Record<string, unknown>
        : undefined
      const frameOut: UpstreamFrame = {}
      if (typeof delta?.['content'] === 'string') frameOut.content = delta['content']
      if (typeof delta?.['reasoning_content'] === 'string') frameOut.reasoning = delta['reasoning_content']
      const errorField = typeof frame['error'] === 'object' && frame['error'] !== null
        ? frame['error'] as Record<string, unknown>
        : undefined
      const code = frame['code']
      if (errorField !== undefined || (typeof code === 'number' && code !== 0 && choice === undefined)) {
        const msg = typeof errorField?.['message'] === 'string'
          ? errorField['message']
          : typeof frame['msg'] === 'string' ? frame['msg'] : payload.slice(0, 200)
        frameOut.failure = `上游错误 code=${String(code)}: ${msg}`
      }
      yield frameOut
    }
  }
}

function openAiChunk(id: string, model: string, delta: Record<string, unknown>, finishReason: string | null): string {
  return JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
}

function openAiToolCallDelta(call: ToolCallOut, index: number): Record<string, unknown> {
  return {
    tool_calls: [{
      index,
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }],
  }
}

function openAiToolCallMessage(call: ToolCallOut): Record<string, unknown> {
  return { id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }
}

async function handleChat(req: IncomingMessage, res: ServerResponse, body: string): Promise<void> {
  let request: Record<string, unknown>
  try {
    request = JSON.parse(body) as Record<string, unknown>
  } catch {
    sendOpenAiError(res, 400, '请求体不是合法 JSON')
    return
  }

  const wantStream = request['stream'] === true
  const tools = extractOpenAiTools(request['tools'])
  const messages = tools.length > 0
    ? toWorkBuddyMessagesWithTools(request['messages'], tools)
    : toWorkBuddyMessages(request['messages'])
  if (messages.length === 0) {
    sendOpenAiError(res, 400, 'messages 为空或没有可用文本内容')
    return
  }

  const credential = await resolveCredential()
  const catalog = await client.fetchModels(credential)
  const modelId = pickModel(
    catalog,
    typeof request['model'] === 'string' ? request['model'] : undefined,
  )
  if (modelId === undefined) {
    sendOpenAiError(res, 502, '没有可用模型；上游目录为空')
    return
  }

  const result = await chatWithLadder(credential, modelId, messages)
  if (!result.ok) {
    sendOpenAiError(res, 502, describeChatFailure(result))
    return
  }

  const id = completionId()
  if (!wantStream) {
    const answer = await Promise.race([
      drainSse(result.response),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`回答超过 ${CHAT_TIMEOUT_MS}ms 未完成`)), CHAT_TIMEOUT_MS)
        try { timer.unref?.() } catch { /* ignore */ }
      }),
    ])
    let text = answer.content
    if (text === '' && answer.reasoning !== '') text = answer.reasoning
    if (text === '') {
      sendOpenAiError(res, 502, '上游返回了空回答')
      return
    }
    // 文本 → 工具调用适配（无 tools 的请求 adapter 只会原样吐 content）
    const adapter = createToolCallStream()
    const calls: ToolCallOut[] = []
    let contentText = ''
    for (const event of [...adapter.push(text), ...adapter.flush()]) {
      if (event.content !== undefined) contentText += event.content
      if (event.toolCall !== undefined) calls.push(event.toolCall)
    }
    if (contentText === '' && calls.length === 0) {
      sendOpenAiError(res, 502, '上游返回了空回答')
      return
    }
    sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: contentText === '' ? null : contentText,
          ...(calls.length > 0 ? { tool_calls: calls.map(openAiToolCallMessage) } : {}),
        },
        finish_reason: calls.length > 0 ? 'tool_calls' : 'stop',
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
    return
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write(`data: ${openAiChunk(id, modelId, { role: 'assistant', content: '' }, null)}\n\n`)
  const adapter = createToolCallStream()
  let emitted = false
  const emitEvents = (events: ReturnType<typeof createToolCallStream>['push']): void => {
    for (const event of events) {
      if (event.content !== undefined && event.content !== '') {
        emitted = true
        res.write(`data: ${openAiChunk(id, modelId, { content: event.content }, null)}\n\n`)
      }
      if (event.toolCall !== undefined) {
        emitted = true
        res.write(`data: ${openAiChunk(id, modelId, openAiToolCallDelta(event.toolCall, adapter.toolCallCount() - 1), null)}\n\n`)
      }
    }
  }
  try {
    for await (const frame of parseUpstreamFrames(result.response)) {
      if (frame.failure !== undefined && !emitted) {
        // 一个字都没发出去就失败：SSE 头已发出，改以错误帧收尾。
        res.write(`data: ${JSON.stringify({ error: { message: frame.failure } })}\n\n`)
        break
      }
      if (frame.reasoning !== undefined) {
        emitted = true
        res.write(`data: ${openAiChunk(id, modelId, { reasoning_content: frame.reasoning }, null)}\n\n`)
      }
      if (frame.content !== undefined) {
        emitEvents(adapter.push(frame.content))
      }
      if (frame.failure !== undefined) {
        emitEvents(adapter.flush())
        res.write(`data: ${openAiChunk(id, modelId, { content: `\n[中断] ${frame.failure}` }, 'stop')}\n\n`)
        break
      }
    }
    emitEvents(adapter.flush())
    if (!emitted) {
      res.write(`data: ${JSON.stringify({ error: { message: '上游返回了空回答' } })}\n\n`)
    } else {
      const finish = adapter.toolCallCount() > 0 ? 'tool_calls' : 'stop'
      res.write(`data: ${openAiChunk(id, modelId, {}, finish)}\n\n`)
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    log(`chat stream failed: ${message}`)
    if (emitted) {
      res.write(`data: ${openAiChunk(id, modelId, { content: `\n[中断] ${message}` }, 'stop')}\n\n`)
    } else {
      res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`)
    }
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

// ---------------------------------------------------------------------------
// HTTP 路由
// ---------------------------------------------------------------------------

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${HOST}`)
  const path = url.pathname
  if (path === '/healthz') {
    sendJson(res, 200, { ok: true })
    return
  }
  if (!authorized(req)) {
    sendOpenAiError(res, 401, '无效的 Bearer token')
    return
  }
  if (req.method === 'GET' && path === '/v1/models') {
    await handleModels(res)
    return
  }
  if (req.method === 'POST' && path === '/v1/chat/completions') {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    await handleChat(req, res, Buffer.concat(chunks).toString('utf-8'))
    return
  }
  sendOpenAiError(res, 404, `未知路径：${req.method} ${path}`)
}

const server = createServer((req, res) => {
  route(req, res).catch(error => {
    const message = error instanceof Error ? error.message : String(error)
    log(`http handler crashed: ${message}`)
    if (!res.headersSent) sendOpenAiError(res, 500, message)
    else res.end()
  })
})
server.on('error', error => {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EADDRINUSE') {
    log(`port ${PORT} already in use; another proxy instance owns the HTTP endpoint, continuing as MCP-only`)
    return
  }
  log(`http server error: ${error instanceof Error ? error.message : String(error)}`)
})
server.listen(PORT, HOST, () => {
  log(`openai-compatible endpoint: http://${HOST}:${PORT}/v1 (models & chat/completions)`)
})

// 同进程继续提供 stdio MCP（Trae 拉起本进程的方式），阻塞至 stdin 关闭。
startStdio()
