import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'
import { reviewModel } from '../src/codex.ts'
import { validateModelId } from './review.ts'
import { UserInputError } from './github.ts'
import { check } from '../src/engine.ts'

export const prefix = '/api/github/'
export const callback = prefix + 'callback'
export const webhook = prefix + 'webhook'
const api = 'https://api.github.com'
const oauth = 'https://github.com/login/oauth/'
const nonce = () => randomBytes(32).toString('base64url')
export const validId = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0
export type Repo = { id: number; installation: number; name: string }

export function configuration(env: NodeJS.ProcessEnv) {
  const { OPENCR_APP_ID, OPENCR_OWNER_ID, OPENCR_APP_CLIENT_ID: client, OPENCR_APP_CLIENT_SECRET: secret,
    OPENCR_APP_PRIVATE_KEY: pem, OPENCR_WEBHOOK_SECRET: hook, OPENCR_STATE_DIR: dir,
    OPENCR_BASE_URL: base, OPENCR_RESEND_KEY: key, OPENCR_MAIL_FROM: from,
    OPENCR_MAIL_TO: to } = env
  const mode = env.OPENCR_HOSTING_MODE ?? 'api'
  const daily = Number(env.OPENCR_DAILY_LIMIT ?? 20)
  if (!validId(daily) || daily > 1000 || (mode !== 'api' && mode !== 'codex')) return
  const model = mode === 'codex' ? validateModelId(env.OPENCR_CODEX_MODEL, 'codex') ?? reviewModel
    : validateModelId(env.OPENCR_MODEL, 'auto')
  if (mode === 'api') {
    if (!base) return
    const url = new URL(base)
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) return
  }
  const app = Number(OPENCR_APP_ID)
  const owner = Number(OPENCR_OWNER_ID)
  if (!validId(app) || !validId(owner) || !client || !secret || !pem || !hook || hook.length < 32 ||
    !dir || !isAbsolute(dir) || !model || (env.OPENCR_WEB_HOST ?? '127.0.0.1') !== '127.0.0.1') return
  const privateKey = createPrivateKey(pem.replaceAll('\\n', '\n'))
  if (privateKey.asymmetricKeyType !== 'rsa') return
  const address = /^[^\s,<>@]+@[^\s,<>@]+$/
  const mail = key && from && to && address.test(from) && address.test(to) ? { key, from, to } : undefined
  const { HOME, PATH, CODEX_HOME } = env
  const codexEnv = mode === 'codex' ? { HOME, PATH, CODEX_HOME } : undefined
  return { daily, codexEnv, app, owner, client, secret, privateKey, hook, dir, model, base, mail,
    modelKey: env.OPENCR_API_KEY, provider: env.OPENCR_PROVIDER }
}
export type Config = NonNullable<ReturnType<typeof configuration>>

export class Denied extends Error {}
class Missing extends Denied {}
export class Stale extends Error {}
export function publicRepo(r: any, repo: Repo) {
  return r?.id === repo.id && r.full_name === repo.name && r.private === false && r.visibility === 'public'
}

export function githubApp(config: Config, fetchFn: typeof fetch) {
  async function request(path: string, token?: string, body?: object) {
    const response = await fetchFn(path.startsWith('/') ? api + path : oauth + 'access_token', {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json',
        ...(token && { Authorization: 'Bearer ' + token }) },
      body: body && JSON.stringify(body)
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      if (response.headers.get('x-ratelimit-remaining') !== '0') {
        if ([404, 422].includes(response.status)) throw new Missing()
        if ([401, 403].includes(response.status)) throw new Denied()
      }
      throw new Error('GitHub 请求失败')
    }
    const chunks = []
    let size = 0
    for await (const part of response.body) {
      size += part.length
      check(size <= 16_000_000, '响应过大')
      chunks.push(part)
    }
    return JSON.parse(Buffer.concat(chunks).toString())
  }

  async function authorizedGet(repo: Repo) {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const now = Math.floor(Date.now() / 1000)
    const data = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iss: config.app, iat: now - 60, exp: now + 480 })
    const jwt = data + '.' + sign('RSA-SHA256', Buffer.from(data), config.privateKey).toString('base64url')
    const { token } = await request('/app/installations/' + repo.installation + '/access_tokens', jwt, {
      repository_ids: [repo.id], permissions: { contents: 'read', pull_requests: 'read' }
    })
    check(typeof token === 'string' && token, '安装令牌无效')
    const get = (suffix: string) => request('/repos/' + repo.name + suffix, token)
    if (!publicRepo(await get(''), repo)) throw new Denied()
    return get
  }

  async function reader(repo: Repo) {
    const get = await authorizedGet(repo)
    return async (suffix: string) => {
      try { return await get(suffix) } catch (error) {
        if (!(error instanceof Missing)) throw error
        // PR 或比较可能单独失效。重新申请安装令牌并验证仓库，绝不沿用失败的读取。
        await authorizedGet(repo)
        throw new Stale()
      }
    }
  }

  async function* pages(path: string, field: string, token: string) {
    for (let page = 1; page <= 100; page++) {
      const result = await request(path + '?per_page=100&page=' + page, token)
      const rows = result[field]
      check(Array.isArray(rows), '仓库列表无效')
      yield* rows
      if (!rows.length || (Number.isSafeInteger(result.total_count) ? page * 100 >= result.total_count : rows.length < 100)) return
    }
    throw new Error('仓库列表过长')
  }

  async function repositories(token: string, wanted?: number) {
    const repos: Repo[] = []
    for await (const i of pages('/user/installations', 'installations', token)) {
      if (!validId(i.id) || i.app_id !== config.app || i.suspended_at) continue
      for await (const r of pages('/user/installations/' + i.id + '/repositories', 'repositories', token)) {
        if (!validId(r.id) || (wanted && wanted !== r.id) || !/^[\w.-]+\/[\w.-]+$/.test(r.full_name) ||
          r.full_name.split('/').some((s: string) => /^\.{1,2}$/.test(s))) continue
        const repo = { id: r.id, name: r.full_name, installation: i.id }
        if ((r.private !== undefined && r.private !== false) ||
          (r.visibility !== undefined && r.visibility !== 'public') || r.permissions?.admin === false) continue
        let detail = r
        if (wanted || !publicRepo(r, repo) || r.permissions?.admin !== true) {
          try { detail = await request('/repos/' + repo.name, token) } catch (error) {
            if (wanted) throw error
            continue
          }
        }
        if (publicRepo(detail, repo) && detail.permissions?.admin === true) {
          repos.push(repo)
          if (wanted) return repos
        }
      }
    }
    return repos
  }

  type Session = { token: string; expires: number; login: string }
  let generation = 0
  const sessions = new Map<string, Session>()
  const pending = new Map<string, { browser: string; verifier: string; expires: number }>()
  function prune() {
    for (const map of [sessions, pending]) {
      for (const [id, item] of map) if (item.expires <= Date.now()) map.delete(id)
    }
  }
  const timer = setInterval(prune, 30_000).unref()
  const cookie = (req: IncomingMessage, name: string) =>
    req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(name + '='))?.slice(name.length + 1) ?? ''
  function set(res: ServerResponse, name: string, value: string, seconds: number) {
    res.appendHeader('Set-Cookie', name + '=' + value + '; Path=' + prefix + '; HttpOnly; SameSite=Lax; Max-Age=' + seconds)
  }
  function login(res: ServerResponse, origin: string) {
    prune()
    if (pending.size >= 64) throw new UserInputError('请稍后再登录', 429)
    const state = nonce(), browser = nonce(), verifier = nonce()
    pending.set(state, { browser, verifier, expires: Date.now() + 300_000 })
    set(res, 'ocr_state', browser, 300)
    return { url: oauth + 'authorize?' + new URLSearchParams({ client_id: config.client, redirect_uri: origin + callback,
      state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') }) }
  }
  async function finish(req: IncomingMessage, res: ServerResponse, url: URL) {
    const state = url.searchParams.get('state') ?? ''
    const code = url.searchParams.get('code')
    const item = pending.get(state)
    if (!item || item.expires <= Date.now() || item.browser !== cookie(req, 'ocr_state')) throw new Denied()
    pending.delete(state)
    set(res, 'ocr_state', '', 0)
    if (!code || code.length > 512) throw new Denied()
    const before = generation
    const { access_token: token } = await request('oauth', undefined, {
      client_id: config.client, client_secret: config.secret, redirect_uri: url.origin + callback,
      code, code_verifier: item.verifier
    })
    if (!token) throw new Denied()
    const user = await request('/user', token)
    if (generation !== before || user.id !== config.owner || typeof user.login !== 'string') throw new Denied()
    const sid = nonce()
    sessions.clear()
    sessions.set(sid, { login: user.login, token, expires: Date.now() + 1800_000 })
    set(res, 'ocr_session', sid, 1800)
    res.writeHead(303, { Location: '/' }).end()
  }
  function session(req: IncomingMessage) {
    prune()
    return sessions.get(cookie(req, 'ocr_session'))
  }
  function revoke() {
    generation++
    pending.clear()
    sessions.clear()
  }
  function logout(res: ServerResponse) {
    revoke()
    set(res, 'ocr_session', '', 0)
  }
  return { revoke, login, finish, session, logout, repositories, reader, close() {
    clearInterval(timer)
    revoke()
  } }
}

export type GithubApp = ReturnType<typeof githubApp>
