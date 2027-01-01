import { hosting } from './hosting.ts'
import { prefix, callback, webhook } from './github-app.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createGhRunner,
  fetchBranchPage,
  fetchPullFromUrl,
  fetchPullRequest,
  fetchRepoWithBranches,
  parseRepoInput,
  preflightCompare,
  resolveBranchRef,
  UpstreamError,
  UserInputError,
  validateBranchRef,
  type FetchLike,
  type GhRunner,
  type PullInfo
} from './github.ts'
import {
  createCliRunner,
  detectCapabilities,
  githubClient,
  MAX_MODEL_ID_LENGTH,
  ReviewExecutionError,
  STALE_PR_MESSAGE,
  type ReviewMode,
  type ReviewReport,
  type ReviewRunParams,
  type ReviewRunResult,
  type ServerCapabilities,
  validateModelId
} from './review.ts'

const WEB_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)))
const DEFAULT_REPO_ROOT = resolve(WEB_DIR, '..')
const PUBLIC_DIR = resolve(WEB_DIR, 'public')

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MAX_REQUEST_BODY_BYTES = 16_384
const DEFAULT_MAX_CONCURRENT = 2

const CSP_HEADER = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ')

const STATIC_FILES: Record<string, { file: string; contentType: string }> = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
  '/pr.js': { file: 'pr.js', contentType: 'text/javascript; charset=utf-8' },
  '/hosting.js': { file: 'hosting.js', contentType: 'text/javascript; charset=utf-8' }
}

export type AppOptions = {
  repoRoot?: string
  cliPath?: string
  nodePath?: string
  env?: NodeJS.ProcessEnv
  fetchFn?: FetchLike
  ghRun?: GhRunner
  probeCodexBinary?: (env: NodeJS.ProcessEnv) => boolean
  runReview?: (params: ReviewRunParams) => Promise<ReviewRunResult>
  maxConcurrent?: number
  maxBodyBytes?: number
  cliTimeoutMs?: number
  cliMaxStdoutBytes?: number
  githubTimeoutMs?: number
  autoMaxBranchPages?: number
}

export function assertLoopbackHost(host: string): string {
  const normalized = host.trim().toLowerCase()
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(`出于安全限制，openCR Web 仅允许绑定本机回环地址（127.0.0.1 / localhost / ::1），拒绝绑定：${host}`)
  }
  return normalized === '[::1]' ? '::1' : normalized
}

function parseHostHeader(hostHeader: string | undefined): { hostname: string; port: string } | null {
  if (!hostHeader || hostHeader.length > 128) return null
  const ipv6 = /^(\[::1\])(?::(\d+))?$/i.exec(hostHeader)
  if (ipv6) {
    return { hostname: '::1', port: ipv6[2] ?? '80' }
  }
  const hostMatch = /^([A-Za-z0-9.-]+)(?::(\d+))?$/.exec(hostHeader)
  if (!hostMatch) return null
  return { hostname: hostMatch[1].toLowerCase(), port: hostMatch[2] ?? '80' }
}

function isAllowedLoopbackHost(hostHeader: string | undefined, expectedPort: number): boolean {
  const parsed = parseHostHeader(hostHeader)
  if (!parsed) return false
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false
  return parsed.port === String(expectedPort)
}

function isAllowedOrigin(req: IncomingMessage, expectedPort: number, requireOrigin: boolean): boolean {
  const secFetchSite = req.headers['sec-fetch-site']
  if (typeof secFetchSite === 'string' && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false
  }
  const originHeader = req.headers.origin
  if (!originHeader) {
    return !requireOrigin
  }
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(originHeader)
  } catch {
    return false
  }
  if (parsedOrigin.protocol !== 'http:') return false
  const originHostname = parsedOrigin.hostname.toLowerCase()
  if (!LOOPBACK_HOSTS.has(originHostname)) return false
  const originPort = parsedOrigin.port || '80'
  if (originPort !== String(expectedPort)) return false

  const reqHost = parseHostHeader(req.headers.host)
  if (!reqHost) return false
  const normalizedOriginHost = originHostname === '[::1]' ? '::1' : originHostname
  return normalizedOriginHost === reqHost.hostname && originPort === reqHost.port
}

function setSecurityHeaders(res: ServerResponse, isApi: boolean) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', CSP_HEADER)
  if (isApi) {
    res.setHeader('Cache-Control', 'no-store')
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown) {
  setSecurityHeaders(res, true)
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const contentType = req.headers['content-type'] ?? ''
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw new UserInputError('请求头 Content-Type 必须为 application/json', 415)
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += part.byteLength
    if (total > maxBytes) {
      throw new UserInputError('请求体超过大小限制', 413)
    }
    chunks.push(part)
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new UserInputError('请求体必须是合法的 JSON 对象', 400)
  }
}

function expectSha(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !/^[0-9a-f]{40}$/i.test(raw)) throw new UserInputError(`${label}必须是完整的 40 位提交 SHA`)
  return raw.toLowerCase()
}

// 报告必须属于所选 PR 的固定提交；文件数与 GitHub 元数据不符时不能当作完整通过。
function checkPullReport(result: ReviewRunResult, pull: PullInfo): { exitCode: 0 | 2; report: ReviewReport } {
  const { source, stats } = result.report
  if (
    source.repo.toLowerCase() !== pull.repo.toLowerCase() ||
    source.pr !== pull.number ||
    source.base !== pull.base.sha ||
    source.head !== pull.head.sha
  ) {
    throw new ReviewExecutionError('审查期间 PR 已更新，或报告与所选 PR 不一致，请刷新后重试', 409)
  }
  let report = result.report
  if (source.expectedFiles !== pull.changedFiles || stats.files !== pull.changedFiles) {
    report = {
      ...report,
      status: 'incomplete',
      warnings: [...report.warnings, `PR 文件数不一致（初次读取 ${pull.changedFiles}，CLI 复查 ${source.expectedFiles ?? '未提供'}，实际补丁 ${stats.files}），覆盖可能不完整`]
    }
  }
  return { exitCode: report.status === 'incomplete' ? 2 : 0, report }
}

export function createOpenCRWebServer(options: AppOptions = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT
  const env = options.env ?? process.env
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)
  const maxBodyBytes = options.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES
  const rawClient = env.OPENCR_GITHUB_CLIENT?.trim() || 'api'
  if (rawClient !== 'api' && rawClient !== 'gh') {
    throw new Error('OPENCR_GITHUB_CLIENT 仅支持 api 或 gh')
  }
  const client = githubClient(env)
  const githubToken = client === 'api' ? env.OPENCR_GITHUB_TOKEN?.trim() || undefined : undefined

  const staticCache = new Map<string, { contentType: string; bytes: Buffer }>()
  for (const [route, meta] of Object.entries(STATIC_FILES)) {
    staticCache.set(route, {
      contentType: meta.contentType,
      bytes: readFileSync(resolve(PUBLIC_DIR, meta.file))
    })
  }

  const cliRunner = createCliRunner({
    repoRoot,
    cliPath: options.cliPath,
    nodePath: options.nodePath,
    env,
    timeoutMs: options.cliTimeoutMs,
    maxStdoutBytes: options.cliMaxStdoutBytes
  })

  const runReviewFn = options.runReview ?? cliRunner.runReview

  let cachedCapabilities: ServerCapabilities | null = null
  const getCapabilities = (): ServerCapabilities => {
    if (!cachedCapabilities) {
      cachedCapabilities = detectCapabilities({
        repoRoot,
        cliPath: options.cliPath,
        env,
        probeCodexBinary: options.probeCodexBinary
      })
    }
    return cachedCapabilities
  }

  let activeReviews = 0

  const githubOptions = {
    token: githubToken,
    fetchFn: options.fetchFn,
    timeoutMs: options.githubTimeoutMs,
    client,
    ghRun: client === 'gh' ? (options.ghRun ?? createGhRunner(env)) : undefined
  }

  const managed = hosting(env, options.fetchFn ?? fetch)
  const server: Server = createServer(async (req, res) => {
    const address = server.address()
    const boundPort = typeof address === 'object' && address ? address.port : 0

    if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { status: 'error', message: '拒绝非法 Host 访问（仅允许本机回环地址）' })
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host}`)
    } catch {
      sendJson(res, 400, { status: 'error', message: '请求路径无效' })
      return
    }

    const method = (req.method ?? 'GET').toUpperCase()
    const isApi = url.pathname.startsWith('/api/')

    // 仅签名 POST 与一次性 OAuth 顶层回调允许跨站，仍受回环 Host 限制。
    const external = (method === 'POST' && req.url === webhook) ||
      (method === 'GET' && req.url?.split('?')[0] === callback)
    if (isApi && !external) {
      if (!isAllowedOrigin(req, boundPort, method !== 'GET' && method !== 'HEAD')) {
        sendJson(res, 403, { status: 'error', message: '同源校验未通过，拒绝跨站请求' })
        return
      }
    }

    try {
      if (url.pathname.startsWith(prefix)) {
        setSecurityHeaders(res, true)
        const origin = new URL('http://127.0.0.1:' + boundPort).origin
        await managed.handle(req, res, url, origin, () => readJsonBody(req, maxBodyBytes),
          (code, body) => sendJson(res, code, body))
        return
      }
      if (method === 'GET' && !isApi) {
        const asset = staticCache.get(url.pathname)
        if (!asset) {
          setSecurityHeaders(res, false)
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Not Found')
          return
        }
        setSecurityHeaders(res, false)
        res.setHeader('Cache-Control', 'no-cache')
        res.writeHead(200, {
          'Content-Type': asset.contentType,
          'Content-Length': asset.bytes.byteLength
        })
        res.end(asset.bytes)
        return
      }

      if (method === 'GET' && url.pathname === '/api/config') {
        const capabilities = getCapabilities()
        sendJson(res, 200, {
          ...capabilities,
          limits: {
            maxFocusLength: 500,
            maxModelIdLength: MAX_MODEL_ID_LENGTH,
            defaultFocus: '功能正确性、可靠性与数据完整性',
            defaultBudget: 120_000,
            maxBudget: 1_000_000,
            maxConcurrent
          }
        })
        return
      }

      if (method === 'GET' && url.pathname === '/api/repo') {
        const rawRepo = url.searchParams.get('repo') ?? ''
        const info = await fetchRepoWithBranches(rawRepo, {
          ...githubOptions,
          autoMaxPages: options.autoMaxBranchPages ?? 5
        })
        sendJson(res, 200, info)
        return
      }

      if (method === 'GET' && url.pathname === '/api/pr') {
        sendJson(res, 200, await fetchPullFromUrl(url.searchParams.get('url') ?? '', githubOptions))
        return
      }

      if (method === 'GET' && url.pathname === '/api/branches') {
        const rawRepo = url.searchParams.get('repo') ?? ''
        const pageParam = url.searchParams.get('page') ?? ''
        if (!/^\d+$/.test(pageParam)) {
          throw new UserInputError('分支页码必须为正整数')
        }
        const pageResult = await fetchBranchPage(rawRepo, Number(pageParam), githubOptions)
        sendJson(res, 200, pageResult)
        return
      }

      if (method === 'GET' && url.pathname === '/api/branch') {
        const rawRepo = url.searchParams.get('repo') ?? ''
        const rawRef = url.searchParams.get('ref') ?? ''
        const branch = await resolveBranchRef(rawRepo, rawRef, githubOptions)
        sendJson(res, 200, branch)
        return
      }

      if (method === 'POST' && url.pathname === '/api/review') {
        const body = await readJsonBody(req, maxBodyBytes)
        const allowedKeys = new Set(['repo', 'base', 'head', 'mode', 'model', 'focus', 'budget', 'pr', 'baseSha', 'headSha'])
        for (const key of Object.keys(body)) {
          if (!allowedKeys.has(key)) {
            throw new UserInputError(`不允许提交未声明的参数：${key}`)
          }
        }

        const repo = parseRepoInput(body.repo)
        const isPr = body.pr !== undefined
        let pr: { number: number; baseSha: string; headSha: string } | null = null
        let base = ''
        let head = ''
        if (isPr) {
          if (body.base !== undefined || body.head !== undefined) {
            throw new UserInputError('PR 审查不能同时指定基准/待审分支')
          }
          if (typeof body.pr !== 'number' || !Number.isSafeInteger(body.pr) || body.pr < 1) {
            throw new UserInputError('PR 编号无效')
          }
          pr = { number: body.pr, baseSha: expectSha(body.baseSha, '基准提交'), headSha: expectSha(body.headSha, '待审提交') }
        } else {
          if (body.baseSha !== undefined || body.headSha !== undefined) {
            throw new UserInputError('baseSha/headSha 仅可用于 PR 审查')
          }
          base = validateBranchRef(body.base, '基准分支')
          head = validateBranchRef(body.head, '待审分支')
        }

        const capabilities = getCapabilities()
        const rawMode = body.mode ?? capabilities.defaultMode
        if (rawMode !== 'codex' && rawMode !== 'auto') {
          throw new UserInputError('审查模式仅支持 codex 或 auto')
        }
        const mode: ReviewMode = rawMode
        const model = validateModelId(body.model, mode)

        let focus: string | undefined
        if (body.focus !== undefined && body.focus !== '') {
          if (typeof body.focus !== 'string') throw new UserInputError('审查重点必须为文本')
          const trimmedFocus = body.focus.trim()
          if (!trimmedFocus || trimmedFocus.length > 500) {
            throw new UserInputError('审查重点长度应为 1 到 500 字符')
          }
          focus = trimmedFocus
        }

        let budget: number | undefined
        if (body.budget !== undefined && body.budget !== '') {
          const parsedBudget = typeof body.budget === 'number' ? body.budget : Number(body.budget)
          if (!Number.isSafeInteger(parsedBudget) || parsedBudget < 1 || parsedBudget > 1_000_000) {
            throw new UserInputError('补丁预算应为 1 到 1,000,000 之间的整数字节')
          }
          budget = parsedBudget
        }

        // Fast zero-cost guard: identical branch name never touches GitHub or model.
        if (!pr && base === head) {
          sendJson(res, 200, {
            status: 'no_diff',
            reason: 'same_branch',
            message: '基准分支与待审分支相同，无需审查，未调用模型',
            baseRef: base,
            headRef: head
          })
          return
        }

        if (!capabilities.modes[mode].available) {
          throw new UserInputError(`当前服务端未就绪「${capabilities.modes[mode].label}」：${capabilities.modes[mode].detail}`, 400)
        }

        if (activeReviews >= maxConcurrent) {
          sendJson(res, 429, {
            status: 'error',
            message: `当前已有 ${activeReviews} 个审查任务在执行（并发上限 ${maxConcurrent}），请稍候再试`
          })
          return
        }

        activeReviews += 1
        try {
          if (pr) {
            const pull = await fetchPullRequest(repo, pr.number, githubOptions)
            if (pull.base.sha !== pr.baseSha || pull.head.sha !== pr.headSha) {
              sendJson(res, 409, {
                status: 'stale',
                message: '该 PR 在读取后已有更新（提交或基准变化），请刷新 PR 信息后再开始审查，未调用模型',
                pr: pull
              })
              return
            }
            if (pull.commits === 0 || pull.changedFiles === 0) {
              sendJson(res, 200, {
                status: 'no_diff',
                reason: 'no_diff',
                message: '该 PR 没有提交或文件改动，未调用模型',
                pr: pull,
                baseSha: pull.base.sha,
                headSha: pull.head.sha,
                commits: pull.commits,
                files: pull.changedFiles
              })
              return
            }
            let result: ReviewRunResult
            try {
              // CLI 重新取回 PR 后必须仍是用户确认的这两个 SHA，否则在调用模型前失败。
              result = await runReviewFn({
                mode,
                repo,
                pr: pull.number,
                baseSha: pr.baseSha,
                headSha: pr.headSha,
                focus,
                budget,
                model
              })
            } catch (error) {
              if (error instanceof ReviewExecutionError && error.statusCode === 409 && error.message.startsWith(STALE_PR_MESSAGE)) {
                sendJson(res, 409, {
                  status: 'stale',
                  message: '该 PR 在读取后已有更新（提交或基准变化），请刷新 PR 信息后再开始审查，未调用模型',
                  pr: pull
                })
                return
              }
              throw error
            }
            const checked = checkPullReport(result, pull)
            sendJson(res, 200, { status: checked.report.status, exitCode: checked.exitCode, pr: pull, report: checked.report })
            return
          }

          const preflight = await preflightCompare(repo, base, head, githubOptions)
          if (!preflight.runnable) {
            sendJson(res, 200, {
              status: 'no_diff',
              reason: preflight.reason,
              message: preflight.message,
              baseRef: base,
              headRef: head,
              baseSha: preflight.baseSha,
              headSha: preflight.headSha,
              commits: preflight.commits,
              files: preflight.files
            })
            return
          }

          const { exitCode, report } = await runReviewFn({
            mode,
            repo,
            baseSha: preflight.baseSha,
            headSha: preflight.headSha,
            focus,
            budget,
            model
          })

          sendJson(res, 200, {
            status: report.status,
            exitCode,
            baseRef: base,
            headRef: head,
            report
          })
        } finally {
          activeReviews = Math.max(0, activeReviews - 1)
        }
        return
      }

      sendJson(res, 404, { status: 'error', message: '接口不存在' })
    } catch (error) {
      if (error instanceof UserInputError || error instanceof UpstreamError || error instanceof ReviewExecutionError) {
        sendJson(res, error.statusCode, { status: 'error', message: error.message })
        return
      }
      sendJson(res, 500, { status: 'error', message: '服务内部异常，请稍后重试' })
    }
  })

  server.requestTimeout = 240_000
  server.headersTimeout = 15_000
  server.keepAliveTimeout = 15_000

  function killAll() {
    managed.close()
    cliRunner.killAll()
  }
  server.on('listening', managed.start)
  server.on('close', killAll)
  return { server, killAll }
}
