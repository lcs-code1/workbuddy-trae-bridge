/** Drain the upstream SSE body and aggregate the answer text. */

export interface ChatAnswer {
  content: string
  reasoning: string
}

export async function drainSse(response: Response): Promise<ChatAnswer> {
  const decoder = new TextDecoder('utf-8')
  let carry = ''
  let content = ''
  let reasoning = ''
  let failure: string | undefined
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
      if (typeof delta?.['content'] === 'string') content += delta['content']
      if (typeof delta?.['reasoning_content'] === 'string') reasoning += delta['reasoning_content']
      const errorField = typeof frame['error'] === 'object' && frame['error'] !== null
        ? frame['error'] as Record<string, unknown>
        : undefined
      const code = frame['code']
      if (errorField !== undefined || (typeof code === 'number' && code !== 0 && choice === undefined)) {
        const msg = typeof errorField?.['message'] === 'string'
          ? errorField['message']
          : typeof frame['msg'] === 'string' ? frame['msg'] : payload.slice(0, 200)
        failure = `上游错误 code=${String(code)}: ${msg}`
      }
    }
  }
  if (failure !== undefined && content === '') throw new Error(failure)
  return { content, reasoning }
}
