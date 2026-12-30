import { check } from './engine.ts'

// Never echo response bodies, headers or provider errors into logs.
export async function request(url: string, service: string, options: RequestInit, limit: number) {
  try {
    const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(120_000) })
    check(res.ok, `${service} HTTP ${res.status}`)
    check(res.body, `${service} 响应为空`)
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const part of res.body) {
      size += part.length
      check(size <= limit, `${service} 响应超过 ${limit} 字节`)
      chunks.push(part)
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(service + ' ')) throw err
    throw new Error(service + ' 请求失败、超时或响应格式无效')
  }
}
