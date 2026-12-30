import { check, instruction, type Result, type Task } from './engine.ts'
import { request } from './http.ts'

const invalid = '模型输出截断、拒绝、包含工具调用或格式异常'
type Adapter = {
  path: (model: string) => string
  headers: (key: string) => Record<string, string>
  body: (model: string, input: string) => object
  text: (response: any) => string
}

const bearer = (key: string) => ({ Authorization: 'Bearer ' + key })
const adapters: Record<string, Adapter> = {
  chat: {
    path: () => '/chat/completions',
    headers: bearer,
    body: (model, input) => ({
      model, messages: [{ role: 'system', content: instruction }, { role: 'user', content: input }]
    }),
    text(response) {
      const choice = response?.choices?.[0]
      check(response?.choices?.length === 1 && choice?.finish_reason === 'stop' &&
        !choice.message?.tool_calls && !choice.message?.function_call && !choice.message?.refusal, invalid)
      return choice.message?.content
    }
  },
  responses: {
    path: () => '/responses',
    headers: bearer,
    body: (model, input) => ({ model, instructions: instruction, input, store: false }),
    text(response) {
      const output = response?.output
      check(response?.status === 'completed' && !response.error && Array.isArray(output), invalid)
      const messages = output.filter(item => item?.type !== 'reasoning')
      const message = messages[0]
      check(messages.length === 1 && message?.type === 'message' && message.role === 'assistant' &&
        message.status === 'completed' && message.content?.length === 1 &&
        message.content[0]?.type === 'output_text', invalid)
      return message.content[0].text
    }
  },
  anthropic: {
    path: () => '/messages',
    headers: key => ({ 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key }) }),
    body: (model, input) => ({
      model, system: instruction, max_tokens: 8192, messages: [{ role: 'user', content: input }]
    }),
    text(response) {
      check(response?.stop_reason === 'end_turn' && response.content?.length === 1 &&
        response.content[0]?.type === 'text', invalid)
      return response.content[0].text
    }
  },
  gemini: {
    path(model) {
      check(/^[\w.-]+$/.test(model), 'Gemini 请填写短模型名')
      return '/models/' + model + ':generateContent'
    },
    headers: key => ({ 'x-goog-api-key': key }),
    body: (_, input) => ({
      systemInstruction: { parts: [{ text: instruction }] },
      contents: [{ role: 'user', parts: [{ text: input }] }],
      generationConfig: { responseMimeType: 'application/json' }
    }),
    text(response) {
      const candidate = response?.candidates?.[0]
      const parts = candidate?.content?.parts
      check(response?.candidates?.length === 1 && candidate?.finishReason === 'STOP' &&
        parts?.length === 1 && parts[0] && !parts[0].thought && !parts[0].functionCall &&
        !parts[0].executableCode && !parts[0].codeExecutionResult, invalid)
      return parts[0].text
    }
  }
}

export async function complete(task: Task, base: string, model: string, key = '', provider?: string): Promise<Result> {
  const url = new URL(base)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  check((url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
    !url.username && !url.password && !/[?#\\]/.test(base), '请使用 HTTPS 或本机模型地址')
  const root = url.pathname.replace(/\/+$/, '')
  const explicit = root.endsWith('/responses') ? 'responses' : root.endsWith('/messages') ? 'anthropic' :
    root.endsWith('/chat/completions') ? 'chat' : root.endsWith(':generateContent') ? 'gemini' : undefined
  provider ??= explicit ?? 'chat'
  check(Object.hasOwn(adapters, provider), '协议仅支持 chat、responses、anthropic 或 gemini')
  const api = adapters[provider]
  const path = api.path(model)
  check(!explicit || (provider === explicit && root.endsWith(path)), '模型端点与协议或模型名不匹配')
  url.pathname = explicit ? root : root + path
  const response = await request(url.href, '模型', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...((key || provider === 'anthropic') && api.headers(key)) },
    body: JSON.stringify(api.body(model, JSON.stringify(task)))
  }, 2_000_000)
  const text = api.text(response)
  check(typeof text === 'string', invalid)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('模型未返回有效 JSON')
  }
}
