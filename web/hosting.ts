import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { UserInputError } from './github.ts'
import { callback, configuration, Denied, githubApp, prefix, validId, webhook } from './github-app.ts'
import { reviewQueue } from './review-queue.ts'

async function signedBody(req: IncomingMessage, secret: string) {
  const signature = req.headers['x-hub-signature-256']
  const delivery = req.headers['x-github-delivery']
  const event = req.headers['x-github-event']
  if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature) ||
      typeof delivery !== 'string' || !/^[\w-]{1,100}$/.test(delivery) || typeof event !== 'string') throw new Denied()
  const limit = 2_000_000
  if (Number(req.headers['content-length']) > limit) throw new UserInputError('事件过大', 413)
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new UserInputError('事件过大', 413)
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks)
  const mac = createHmac('sha256', secret).update(body).digest()
  if (!timingSafeEqual(mac, Buffer.from(signature.slice(7), 'hex'))) throw new Denied()
  try {
    return { event, delivery, digest: mac.toString('hex'), data: JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(body)) }
  } catch {
    throw new UserInputError('事件格式无效')
  }
}

function initialize(env: NodeJS.ProcessEnv, fetchFn: typeof fetch) {
  const config = configuration(env)
  if (!config) return
  const github = githubApp(config, fetchFn)
  try {
    return { config, github, queue: reviewQueue(config, github, fetchFn) }
  } catch (err) {
    github.close()
    throw err
  }
}

export function hosting(env: NodeJS.ProcessEnv, fetchFn: typeof fetch) {
  let service: ReturnType<typeof initialize>
  function start() {
    try {
      service = initialize(env, fetchFn)
    } catch {
      console.error('自动审查未启用，请检查 GitHub App 配置和状态目录')
    }
  }
  function close() {
    service?.github.close()
    service?.queue.close()
    service = undefined
  }
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, origin: string,
    read: () => Promise<Record<string, unknown>>, send: (code: number, body: unknown) => void) {
    const path = url.pathname
    const get = req.method === 'GET'
    const post = req.method === 'POST'
    const status = get && path === prefix + 'status'
    if (!service?.queue.available()) {
      if (status) return send(200, { configured: false, authenticated: false, mailEnabled: false,
        steps: ['配置 GitHub App、管理员 ID 和服务器模型', '检查本机状态目录及权限，重启服务'] })
      throw new UserInputError('自动审查未启用', 503)
    }
    const { github, queue, config } = service
    try {
      if (post && req.url === webhook) {
        const { event, delivery, digest, data } = await signedBody(req, config.hook)
        if (!queue.available()) throw new UserInputError('服务已停止', 503)
        const accepted = queue.receive(event, delivery, digest, data)
        return send(202, { accepted })
      }
      if ('http://' + req.headers.host !== origin || url.origin !== origin) throw new Denied()
      if (get && path === callback) return await github.finish(req, res, url)
      const session = github.session(req)
      if (status) return send(200, { configured: true, authenticated: !!session, mailEnabled: !!config.mail,
        mode: config.codexEnv ? 'codex' : 'api', dailyLimit: config.daily,
        used: queue.state.day === new Date().toISOString().slice(0, 10) ? queue.state.used : 0,
        login: session?.login, subscriptions: session && queue.state.subscriptions, queued: session && queue.state.jobs.length })
      if (post && path === prefix + 'login') {
        if (Object.keys(await read()).length) throw new UserInputError('登录无需参数')
        return send(200, github.login(res, origin))
      }
      if (!session) throw new UserInputError('请先登录 GitHub', 401)
      if (post && path === prefix + 'logout') {
        github.logout(res)
        return send(200, { authenticated: false })
      }
      if (get && path === prefix + 'repositories') {
        const repositories = await github.repositories(session.token)
        if (github.session(req) !== session) throw new Denied()
        return send(200, { repositories })
      }
      if (post && path === prefix + 'subscriptions') {
        const generation = queue.generation()
        const body = await read()
        const { id, action } = body
        if (Object.keys(body).length !== 2 || !validId(id) ||
            (action !== 'enable' && action !== 'pause' && action !== 'remove')) throw new UserInputError('请指定仓库数字 ID 和操作')
        const repo = action === 'enable' ? (await github.repositories(session.token, id))[0] : undefined
        if (action === 'enable' && (!repo || generation !== queue.generation())) throw new Denied()
        if (github.session(req) !== session || !queue.available()) throw new Denied()
        queue.manage(id, repo, action === 'remove')
        return send(200, { subscriptions: queue.state.subscriptions })
      }
      if (get && path === prefix + 'reports') {
        return send(200, { reports: queue.state.history.map(({ report, ...meta }) => ({
          ...meta, reviewed: report?.reviewed.length, expected: report?.source.expectedFiles, findings: report?.findings.length
        })) })
      }
      if (get && path.startsWith(prefix + 'reports/')) {
        const entry = queue.state.history.find(h => path === prefix + 'reports/' + h.key)
        if (entry) return send(200, entry)
      }
      throw new UserInputError('接口或报告不存在', 404)
    } catch (error) {
      if (error instanceof UserInputError) throw error
      if (error instanceof Denied) throw new UserInputError('验证失败或无权访问', 403)
      throw new UserInputError('无法完成操作，请检查 GitHub 和本机存储', 502)
    }
  }
  return { start, close, handle }
}
