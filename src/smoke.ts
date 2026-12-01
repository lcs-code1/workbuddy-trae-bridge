/**
 * 冒烟测试：不经 MCP，直接验证 解密凭据 → 刷新 → 列模型 → 发一条真实对话 → 读余额。
 * 运行：node lib/smoke.js   （会花极少量积分）
 */
import {
  WorkBuddyCredentialStore,
} from './auth.ts'
import {
  APP_VERSION,
  WorkBuddyUpstreamClient,
  forceSystemHead,
  prepareChatBody,
  perturbChannelFingerprints,
} from './upstream.ts'
import { ensureDeviceSalt } from './device-salt.ts'
import { readDeviceSettings } from './device-profile.ts'
import { createTuringSdk } from './turing-sdk.ts'
import { isRouterModelId } from './native-modality.ts'
import { drainSse } from './chat-drain.ts'

function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

const deviceSettings = await readDeviceSettings()
const turing = createTuringSdk({ productVersion: APP_VERSION, dirSource: async () => (await readDeviceSettings()).sdkDir })
let identity: Record<string, unknown> = {}
if (deviceSettings.mode === 'real') {
  const token = await turing.tokens.current()
  identity = token === undefined ? { deviceTier: 'real' } : { deviceTier: 'real', deviceReal: token }
} else {
  const salt = await ensureDeviceSalt()
  if (salt.state === 'ok') identity = { deviceSalt: salt.salt }
}
const client = new WorkBuddyUpstreamClient(() => {}, identity, { realDevice: turing.tokens })
const store = new WorkBuddyCredentialStore({ refresh: c => client.refreshToken(c) })

// 1. 登录态
const status = await store.status()
log(`登录态: ${status.state}${status.nickname !== undefined ? ` (${status.nickname})` : ''}`)
if (status.state !== 'signed-in') {
  log('未登录：先在 WorkBuddy 桌面端登录一次。')
  process.exit(1)
}

// 2. 凭据
const credential = await store.resolve()
log(`凭据可用 (domain=${credential.domain}, uid=${credential.uid})`)

// 3. 模型目录
const catalog = await client.fetchModels(credential)
log(`模型目录: ${catalog.models.length} 个`)
const usable = catalog.models.filter(model => !isRouterModelId(model.id))
for (const model of usable.slice(0, 5)) {
  log(`  - ${model.id}「${model.name}」 x${model.creditMultiplier ?? '?'} ctx=${model.contextWindow}`)
}
const modelId = usable[0]?.id ?? catalog.models[0]?.id
if (modelId === undefined) {
  log('没有可用模型')
  process.exit(1)
}

// 4. 真实对话（一条，最小消耗）
log(`发起对话: model=${modelId}, prompt="只回复两个字符：成功"`)
const bodyJson = JSON.stringify({
  model: modelId,
  messages: [{ role: 'user', content: '只回复两个字符：成功' }],
  stream: true,
})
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
if (!result.ok) {
  const detail = result.detail
  log(`对话失败: kind=${result.kind} status=${result.status} display=${detail?.displayMsg ?? ''} raw=${(detail?.rawMsg ?? result.message).slice(0, 200)}`)
  process.exit(1)
}
const answer = await drainSse(result.response)
log(`回答: ${answer.content === '' && answer.reasoning !== '' ? `(仅思考) ${answer.reasoning.slice(0, 200)}` : answer.content.slice(0, 400)}`)

// 5. 余额
const credits = await client.fetchCredits(credential)
log(`剩余积分: ${credits.total}`)
for (const pack of credits.packages) {
  log(`  - ${pack.packageName}: ${pack.remain}/${pack.size}${pack.monthly ? '（月度）' : ''}`)
}
log('SMOKE OK')
