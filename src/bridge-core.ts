/**
 * WorkBuddy Trae Bridge — 共享核心。
 *
 * 从 mcp-server.ts 抽出的基础设施与工具实现，供两个入口复用：
 *   - mcp-server.ts   纯 stdio MCP 服务器
 *   - proxy-server.ts stdio MCP + OpenAI 兼容 HTTP 代理
 *
 * 核心协议模块来自 dsh-connect-workbuddy（MIT, Copyright (c) 2026 LaoDing）。
 * 不打印任何 token / 密钥；诊断信息只写 stderr。
 */

import { createInterface } from 'node:readline'

import {
  WorkBuddyCredentialStore,
  type WorkBuddyCredential,
} from './auth.ts'
import {
  APP_VERSION,
  WorkBuddyUpstreamClient,
  forceSystemHead,
  prepareChatBody,
  parseUpstreamErrorDetail,
  perturbChannelFingerprints,
} from './upstream.ts'
import type { WorkBuddyChatResult, WorkBuddyUpstreamModel } from './upstream.ts'
import { ensureDeviceSalt } from './device-salt.ts'
import { readDeviceSettings } from './device-profile.ts'
import { createTuringSdk } from './turing-sdk.ts'
import { isRouterModelId } from './native-modality.ts'
import { drainSse } from './chat-drain.ts'
import { oauthStart, oauthPoll, type WorkBuddyOAuthSuccess } from './oauth.ts'
import type { WorkBuddyRegion } from './upstream.ts'

// ---------------------------------------------------------------------------
// 基础设施：凭据存储 + 上游客户端（与 bin.ts / doctor 相同的接线方式）
// ---------------------------------------------------------------------------

export function log(message: string): void {
  process.stderr.write(`[workbuddy-bridge] ${message}\n`)
}

const deviceSettings = await readDeviceSettings()
export const deviceTier = deviceSettings.mode
const turing = createTuringSdk({
  productVersion: APP_VERSION,
  dirSource: async () => (await readDeviceSettings()).sdkDir,
})

async function wireIdentity(): Promise<Record<string, unknown>> {
  if (deviceTier === 'real') {
    const token = await turing.tokens.current()
    return token === undefined
      ? { deviceTier: 'real' }
      : { deviceTier: 'real', deviceReal: token }
  }
  try {
    const salt = await ensureDeviceSalt()
    if (salt.state === 'ok') return { deviceSalt: salt.salt }
    log(`device salt unavailable: ${salt.reason ?? 'unknown'}`)
  } catch (error: unknown) {
    log(`device salt failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  return {}
}

const identity = await wireIdentity()
export const client = new WorkBuddyUpstreamClient(message => log(message), identity, {
  realDevice: turing.tokens,
})
const store = new WorkBuddyCredentialStore({
  refresh: credential => client.refreshToken(credential),
})

export async function resolveCredential(): Promise<WorkBuddyCredential> {
  return await store.resolve()
}

// ---------------------------------------------------------------------------
// 工具实现
// ---------------------------------------------------------------------------

function describeModel(model: WorkBuddyUpstreamModel): string {
  const parts = [
    model.id,
    model.name === '' ? '' : `「${model.name}」`,
    model.contextWindow > 0 ? `上下文 ${(model.contextWindow / 1000).toFixed(0)}k` : '',
    model.creditMultiplier !== undefined ? `积分倍率 x${model.creditMultiplier}` : '',
    model.reasoning !== undefined ? '推理' : '',
    model.supportsImages === true ? '图片输入' : '',
    model.busyLevel !== undefined ? `负载 ${model.busyLevel}` : '',
  ].filter(part => part !== '')
  return parts.join(' | ')
}

export async function toolModels(): Promise<string> {
  const credential = await resolveCredential()
  const catalog = await client.fetchModels(credential)
  if (catalog.models.length === 0) return '上游没有返回任何模型。'
  const lines = catalog.models.map(model => describeModel(model))
  const head = `WorkBuddy 可用模型 ${catalog.models.length} 个：`
  const tail = catalog.degraded !== undefined ? `\n（注意：目录读取发生过降级：${catalog.degraded.reason ?? 'unknown'}）` : ''
  return [head, ...lines].join('\n') + tail
}

export async function toolCredits(): Promise<string> {
  const credential = await resolveCredential()
  const credits = await client.fetchCredits(credential)
  const lines = [`剩余积分总计：${credits.total}`]
  for (const pack of credits.packages) {
    const when = pack.refreshAtMs !== undefined
      ? `，${new Date(pack.refreshAtMs).toISOString().slice(0, 10)} 周期刷新`
      : pack.expiresAtMs !== undefined
        ? `，${new Date(pack.expiresAtMs).toISOString().slice(0, 10)} 过期`
        : ''
    lines.push(`  - ${pack.packageName}: ${pack.remain}/${pack.size}${pack.monthly ? '（月度）' : ''}${when}`)
  }
  if (credits.expiringSoon > 0) lines.push(`即将过期（3 天内）：${credits.expiringSoon}`)
  return lines.join('\n')
}

export function describeChatFailure(result: Extract<WorkBuddyChatResult, { ok: false }>): string {
  const detail = result.detail ?? parseUpstreamErrorDetail(result.message)
  const parts = [`上游请求失败（kind=${result.kind}, status=${result.status}）`]
  if (detail?.displayMsg !== undefined) parts.push(`上游消息：${detail.displayMsg}`)
  if (detail?.tips !== undefined) parts.push(`建议：${detail.tips}`)
  if (detail?.rawMsg !== undefined && detail.rawMsg !== detail.displayMsg) parts.push(`原始消息：${detail.rawMsg}`)
  if (detail === undefined) parts.push(result.message.slice(0, 300))
  return parts.join('\n')
}

/** 从目录里挑模型：显式指定优先，否则取第一个非路由模型。 */
export function pickModel(
  catalog: { models: WorkBuddyUpstreamModel[] },
  requested?: string,
): string | undefined {
  const trimmed = requested?.trim()
  if (trimmed !== undefined && trimmed !== '') return trimmed
  const usable = catalog.models.filter(model => !isRouterModelId(model.id))
  return usable[0]?.id ?? catalog.models[0]?.id
}

/**
 * 发起一次上游对话请求，带 11128 渠道门的简化处置梯
 * （对应 shim.ts 的完整阶梯）：中性 system 头 → 稀疏不可见扰动 → 密集扰动。
 * 只负责拿到一个 ok 的流式响应；消费（聚合/转发）由调用方决定。
 */
export async function chatWithLadder(
  credential: WorkBuddyCredential,
  modelId: string,
  messages: Array<{ role: string, content: string }>,
): Promise<Extract<WorkBuddyChatResult, { ok: true }> | Extract<WorkBuddyChatResult, { ok: false }>> {
  const bodyJson = JSON.stringify({ model: modelId, messages, stream: true })
  const prepared = prepareChatBody(bodyJson)

  let result = await client.chatStream(credential, prepared)
  if (!result.ok && result.kind === 'channel_reject') {
    const forced = forceSystemHead(prepared)
    if (forced !== undefined) result = await client.chatStream(credential, forced)
    if (!result.ok && result.kind === 'channel_reject') {
      const rescued = perturbChannelFingerprints(forced ?? prepared)
      if (rescued !== undefined) result = await client.chatStream(credential, rescued)
      if (!result.ok && result.kind === 'channel_reject') {
        const dense = perturbChannelFingerprints(forced ?? prepared, true)
        if (dense !== undefined) result = await client.chatStream(credential, dense)
      }
    }
  }
  return result
}

export async function toolChat(args: {
  prompt: string
  model?: string
  system?: string
  max_chars?: number
  timeout_ms?: number
}): Promise<string> {
  const prompt = args.prompt.trim()
  if (prompt === '') throw new Error('prompt 不能为空')
  const credential = await resolveCredential()
  const catalog = await client.fetchModels(credential)
  const modelId = pickModel(catalog, args.model)
  if (modelId === undefined) throw new Error('没有可用模型；先调用 wb_models 检查目录')

  const messages: Array<{ role: string, content: string }> = []
  if (args.system !== undefined && args.system.trim() !== '') {
    messages.push({ role: 'system', content: args.system.trim() })
  }
  messages.push({ role: 'user', content: prompt })

  const result = await chatWithLadder(credential, modelId, messages)
  if (!result.ok) throw new Error(describeChatFailure(result))

  const timeoutMs = args.timeout_ms ?? 300_000
  const answer = await Promise.race([
    drainSse(result.response),
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`回答超过 ${timeoutMs}ms 未完成`)), timeoutMs)
      try { timer.unref?.() } catch { /* ignore */ }
    }),
  ])
  let text = answer.content
  if (text === '' && answer.reasoning !== '') {
    text = `（模型只输出了思考过程）\n${answer.reasoning}`
  }
  if (text === '') throw new Error('上游返回了空回答')
  const maxChars = args.max_chars
  if (typeof maxChars === 'number' && maxChars > 0 && text.length > maxChars) {
    text = `${text.slice(0, maxChars)}…（已截断，全文 ${text.length} 字符）`
  }
  return text
}

// ---------------------------------------------------------------------------
// OAuth 扫码登录（无桌面端路径）
// ---------------------------------------------------------------------------

function parseRegion(value: unknown): WorkBuddyRegion {
  return value === 'global' ? 'global' : 'cn'
}

/** 把 OAuth 登录结果写入统一凭据库（与桌面端扫描共用一套发现/刷新机制）。 */
async function persistOAuthAccount(account: WorkBuddyOAuthSuccess): Promise<string> {
  return await store.addOAuthAccount({
    accessToken: account.accessToken,
    refreshToken: account.refreshToken,
    expiresAtMs: account.expiresAtMs,
    ...account.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: account.refreshExpiresAtMs },
    domain: account.domain,
    uid: account.uid,
    ...account.nickname === undefined ? {} : { nickname: account.nickname },
    ...account.uin === undefined ? {} : { uin: account.uin },
    ...account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId },
  })
}

export async function toolLoginStart(args: { region?: string, base?: string }): Promise<string> {
  const region = parseRegion(args.region)
  const started = await oauthStart(region, typeof args.base === 'string' ? { base: args.base } : undefined)
  if ('error' in started) throw new Error(started.error)
  return [
    `登录会话已创建（loginId: ${started.loginId}，${started.expiresIn} 秒内有效）。`,
    `请在浏览器打开以下链接完成登录：`,
    started.verificationUri,
    `完成后调用 wb_login_poll（login_id 填 ${started.loginId}，region 填 ${region}）查询结果。`,
  ].join('\n')
}

export async function toolLoginPoll(args: { login_id: string, region?: string }): Promise<string> {
  const loginId = args.login_id?.trim() ?? ''
  if (loginId === '') throw new Error('login_id 不能为空')
  const region = parseRegion(args.region)
  const result = await oauthPoll(loginId, region)
  if (!result.done) {
    return '尚未完成登录：请在浏览器里继续完成授权，稍后再次调用 wb_login_poll。'
  }
  if ('error' in result && result.error !== undefined) throw new Error(`登录失败：${result.error}`)
  if (!('account' in result)) throw new Error('登录会话已结束且没有结果，请重新 wb_login')
  const account = result.account
  const accountId = await persistOAuthAccount(account)
  const who = account.nickname ?? account.uin ?? account.uid
  return [
    `登录成功，账号「${who}」已写入凭据库（accountId: ${accountId}）。`,
    `wb_models / wb_chat / wb_credits 现在可以直接使用了。`,
  ].join('\n')
}

// ---------------------------------------------------------------------------
// MCP stdio JSON-RPC 2.0
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'wb_models',
    description: '列出本机 WorkBuddy 账号可用的模型目录：模型 id、名称、上下文窗口、积分倍率、能力标记。不发对话，不消耗积分。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'wb_chat',
    description: '用 WorkBuddy 账号发一条单轮对话（消耗积分，倍率见 wb_models）。返回模型回答全文。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '发给模型的问题或指令（必填）' },
        model: { type: 'string', description: '模型 id（可选，默认取目录第一个非路由模型）' },
        system: { type: 'string', description: 'system 提示词（可选）' },
        max_chars: { type: 'number', description: '回答最大字符数，超出截断（可选）' },
        timeout_ms: { type: 'number', description: '回答超时毫秒数，默认 300000' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'wb_credits',
    description: '查询 WorkBuddy 账号当前剩余积分、各套餐明细与过期提示。只读，不消耗积分。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'wb_login',
    description: '发起 WorkBuddy 扫码登录（无需桌面端）：返回一个授权链接，用户在浏览器打开完成登录，然后用 wb_login_poll 轮询结果。适用于本机没有任何可用凭据时。',
    inputSchema: {
      type: 'object',
      properties: {
        region: { type: 'string', enum: ['cn', 'global'], description: '区域，默认 cn（腾讯 CodeBuddy/WorkBuddy 国内版）' },
        base: { type: 'string', description: '国际版可显式指定签发基址（如 https://www.workbuddy.ai），国内版忽略' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_login_poll',
    description: '查询一次扫码登录的结果：未完成返回等待提示；完成则把凭据写入统一凭据库并返回账号信息。login_id 来自 wb_login 的返回。',
    inputSchema: {
      type: 'object',
      properties: {
        login_id: { type: 'string', description: 'wb_login 返回的 loginId（必填）' },
        region: { type: 'string', enum: ['cn', 'global'], description: '区域，需与 wb_login 时一致，默认 cn' },
      },
      required: ['login_id'],
      additionalProperties: false,
    },
  },
] as const

type Incoming = {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: Record<string, unknown>
}

function reply(id: Incoming['id'], result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}

function replyError(id: Incoming['id'], code: number, message: string): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
}

async function handle(message: Incoming): Promise<void> {
  const { id, method, params } = message
  if (id === undefined || id === null) return // notification
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'workbuddy-trae-bridge', version: '1.0.0' },
      })
      return
    case 'ping':
      reply(id, {})
      return
    case 'tools/list':
      reply(id, { tools: TOOLS })
      return
    case 'tools/call': {
      const name = typeof params?.['name'] === 'string' ? params['name'] : ''
      const args = (typeof params?.['arguments'] === 'object' && params?.['arguments'] !== null
        ? params['arguments']
        : {}) as Record<string, unknown>
      try {
        let text: string
        if (name === 'wb_models') text = await toolModels()
        else if (name === 'wb_credits') text = await toolCredits()
        else if (name === 'wb_login') {
          text = await toolLoginStart({
            ...typeof args['region'] === 'string' ? { region: args['region'] } : {},
            ...typeof args['base'] === 'string' ? { base: args['base'] } : {},
          })
        } else if (name === 'wb_login_poll') {
          text = await toolLoginPoll({
            login_id: String(args['login_id'] ?? ''),
            ...typeof args['region'] === 'string' ? { region: args['region'] } : {},
          })
        } else if (name === 'wb_chat') {
          text = await toolChat({
            prompt: String(args['prompt'] ?? ''),
            ...typeof args['model'] === 'string' ? { model: args['model'] } : {},
            ...typeof args['system'] === 'string' ? { system: args['system'] } : {},
            ...typeof args['max_chars'] === 'number' ? { max_chars: args['max_chars'] } : {},
            ...typeof args['timeout_ms'] === 'number' ? { timeout_ms: args['timeout_ms'] } : {},
          })
        } else throw new Error(`未知工具：${name}`)
        reply(id, { content: [{ type: 'text', text }] })
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        log(`tool ${name} failed: ${message}`)
        reply(id, { content: [{ type: 'text', text: message }], isError: true })
      }
      return
    }
    default:
      replyError(id, -32601, `method not found: ${String(method)}`)
  }
}

/** 启动 stdio MCP 循环（阻塞至 stdin 关闭）。 */
export function startStdio(): void {
  const rl = createInterface({ input: process.stdin })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (trimmed === '') return
    let message: Incoming
    try {
      message = JSON.parse(trimmed) as Incoming
    } catch {
      return
    }
    handle(message).catch(error => log(`handler crashed: ${error instanceof Error ? error.stack : String(error)}`))
  })
}

log(`ready (node ${process.version}, device tier ${deviceTier}, identity keys ${Object.keys(identity).join(',') || 'none'})`)
