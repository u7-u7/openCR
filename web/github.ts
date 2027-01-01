import { execFile } from 'node:child_process'
import { parsePullUrl } from './public/pr.js'

export type BranchItem = {
  name: string
  sha: string
}

export type RepoInfo = {
  repo: string
  defaultBranch: string
  isPrivate: boolean
  description: string
  branches: BranchItem[]
  pagination: {
    loadedPages: number
    hasMore: boolean
    nextPage: number | null
  }
}

export type BranchPageResult = {
  branches: BranchItem[]
  pagination: {
    page: number
    hasMore: boolean
    nextPage: number | null
  }
}

export type PreflightResult =
  | {
      runnable: true
      baseSha: string
      headSha: string
      mergeBase: string
      commits: number
      files: number
    }
  | {
      runnable: false
      reason: 'same_commit' | 'no_diff'
      message: string
      baseSha: string
      headSha: string
      mergeBase?: string
      commits: number
      files: number
    }

export type FetchLike = typeof fetch

export class UserInputError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 400) {
    super(message)
    this.name = 'UserInputError'
    this.statusCode = statusCode
  }
}

export class UpstreamError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 502) {
    super(message)
    this.name = 'UpstreamError'
    this.statusCode = statusCode
  }
}

const GITHUB_API_ORIGIN = 'https://api.github.com'
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const SHA_RE = /^[0-9a-f]{40}$/i
const DISALLOWED_DISPLAY_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g

export function sanitizeDisplayText(value: unknown, maxLen = 500): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(DISALLOWED_DISPLAY_RE, '')
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

export function parseRepoInput(raw: unknown): string {
  if (typeof raw !== 'string') throw new UserInputError('请输入 GitHub 仓库地址或 owner/repo')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 240) {
    throw new UserInputError('请输入有效的 GitHub 仓库地址（如 https://github.com/owner/repo 或 owner/repo）')
  }

  let owner = ''
  let repo = ''

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new UserInputError('仓库链接格式无效，请使用 https://github.com/owner/repo')
    }
    if (parsed.protocol !== 'https:') {
      throw new UserInputError('仅支持 https://github.com/owner/repo 链接或 owner/repo 格式')
    }
    if (parsed.hostname.toLowerCase() !== 'github.com' || parsed.port || parsed.username || parsed.password) {
      throw new UserInputError('仅支持 github.com 仓库地址')
    }
    if (parsed.search || parsed.hash) {
      throw new UserInputError('仓库链接请不要包含查询参数或锚点')
    }
    const segments = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
    if (segments.length !== 2) {
      throw new UserInputError('请输入仓库根地址（https://github.com/owner/repo）')
    }
    owner = segments[0]
    repo = segments[1].endsWith('.git') && segments[1].length > 4 ? segments[1].slice(0, -4) : segments[1]
  } else {
    if (trimmed.includes('://') || trimmed.includes('@') || /\s/.test(trimmed)) {
      throw new UserInputError('请输入 https://github.com/owner/repo 或 owner/repo')
    }
    const normalized = trimmed.replace(/^\/+|\/+$/g, '')
    const segments = normalized.split('/')
    if (segments.length !== 2) {
      throw new UserInputError('仓库格式应为 owner/repo 或 https://github.com/owner/repo')
    }
    owner = segments[0]
    repo = segments[1]
  }

  if (
    !owner ||
    !repo ||
    owner.length > 39 ||
    repo.length > 100 ||
    !REPO_SEGMENT_RE.test(owner) ||
    !REPO_SEGMENT_RE.test(repo) ||
    /^\.{1,2}$/.test(owner) ||
    /^\.{1,2}$/.test(repo)
  ) {
    throw new UserInputError('仓库 owner/repo 包含不支持的字符')
  }

  return `${owner}/${repo}`
}

export function validateBranchRef(raw: unknown, label = '分支名称'): string {
  if (typeof raw !== 'string') throw new UserInputError(`请选择有效的${label}`)
  const ref = raw.trim()
  if (!ref || ref.length > 255) throw new UserInputError(`${label}长度无效`)
  if (
    /[\x00-\x1f\x7f\s~^:?*\\[]/.test(ref) ||
    /[\ud800-\udfff]/u.test(ref) ||
    ref.includes('..') ||
    ref.includes('@{') ||
    ref.includes('//') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.startsWith('-') ||
    ref === '.' ||
    ref === '..' ||
    ref.endsWith('.lock') ||
    ref.endsWith('.')
  ) {
    throw new UserInputError(`${label}包含不支持的字符`)
  }
  return ref
}

export function validateSha(raw: unknown, message = 'GitHub 未返回有效的 40 位提交 SHA'): string {
  if (typeof raw !== 'string' || !SHA_RE.test(raw)) {
    throw new UpstreamError(message, 502)
  }
  return raw.toLowerCase()
}

export function parseNextPageFromLink(linkHeader: string | null, currentPage: number): number | null {
  if (!linkHeader) return null
  const parts = linkHeader.split(',')
  for (const part of parts) {
    const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(part.trim())
    if (!match) continue
    try {
      const nextUrl = new URL(match[1])
      if (nextUrl.origin !== GITHUB_API_ORIGIN) return null
      const pageRaw = nextUrl.searchParams.get('page')
      if (!pageRaw || !/^\d+$/.test(pageRaw)) return null
      const nextPage = Number(pageRaw)
      if (Number.isSafeInteger(nextPage) && nextPage > currentPage && nextPage <= 1000) {
        return nextPage
      }
    } catch {
      return null
    }
  }
  return null
}

export type GhRunner = (args: string[]) => Promise<string>

export type GithubRequestOptions = {
  token?: string
  fetchFn?: FetchLike
  timeoutMs?: number
  maxBytes?: number
  notFoundMessage?: string
  // 服务端显式开关 OPENCR_GITHUB_CLIENT=gh 时只读公开仓库走本机 gh，浏览器无法指定。
  client?: 'api' | 'gh'
  ghRun?: GhRunner
  // 已弃用：公开性不再缓存，保留字段只为兼容旧调用，传入也会被忽略。
  publicRepos?: Map<string, number>
}

// gh 只允许这几类固定的 api.github.com GET 路径，参数始终以数组传入，不经过 shell。
// 已校验的分支最多 255 个 UTF-16 码元，每个码元最多编码为 3 个 UTF-8 字节。
const GH_ENDPOINT =
  /^repos\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?:\/(?:branches\?per_page=100&page=[1-9]\d{0,3}|commits\/(?:[A-Za-z0-9._~!'()*-]|%[0-9A-F]{2}){1,765}|compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}|pulls\/[1-9]\d{0,9}))?$/

type GhFailure = Error & { code?: string | number; killed?: boolean; httpStatus?: number }

// 只继承 HOME 与 PATH 让 gh 使用本机既有登录；不读取、不传递任何令牌环境变量。
export function createGhRunner(env: NodeJS.ProcessEnv = process.env): GhRunner {
  const ghEnv = {
    HOME: env.HOME,
    PATH: env.PATH,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1'
  }
  return args =>
    new Promise((resolve, reject) => {
      const child = execFile(
        'gh',
        args,
        { env: ghEnv, timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 16_000_000, encoding: 'utf8', windowsHide: true },
        (error, stdout, stderr) => {
          if (!error) return resolve(stdout)
          const failure: GhFailure = Object.assign(new Error('gh failed'), {
            code: (error as NodeJS.ErrnoException).code,
            killed: error.killed,
            httpStatus: Number(/HTTP (\d{3})/.exec(String(stderr))?.[1]) || undefined
          })
          reject(failure)
        }
      )
      child.stdin?.end()
    })
}

// `rootCheck` 只在本模块内部传递（不属于 options，调用方无法设置）：同一次 gh 获取里已发起的那次公开性根读取，
// 供并行的首屏分支读取等待并共用；不缓存、不跨请求，每次新的获取都会重新读取。
async function ghGetJson<T>(apiPath: string, options: GithubRequestOptions, rootCheck?: Promise<unknown>): Promise<{ data: T; link: string | null }> {
  const endpoint = apiPath.slice(1)
  const match = GH_ENDPOINT.exec(endpoint)
  if (!match) throw new UpstreamError('非法的 GitHub API 路径', 500)
  const repo = match[1]
  const isRoot = endpoint === `repos/${repo}`
  const run = options.ghRun ?? createGhRunner()

  // 每次读取分支、提交、比较或 PR 前都独立确认仓库此刻仍是名称匹配的公开仓库，不跨请求信任旧结果：
  // 仓库公开转私有后，同一服务里的下一次读取必须立即停止。
  if (!isRoot) await (rootCheck ?? ghGetJson(`/repos/${repo}`, options))

  let out: string
  try {
    out = await run(['api', '--hostname', 'github.com', '--method', 'GET', endpoint])
  } catch (error) {
    const failure = error as GhFailure
    if (failure?.code === 'ENOENT') throw new UpstreamError('未找到本机 gh 命令，请安装并登录 gh，或取消 OPENCR_GITHUB_CLIENT=gh', 502)
    if (failure?.killed) throw new UpstreamError('本机 gh 请求超时，请稍后重试', 504)
    if (failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new UpstreamError('GitHub 响应体超出安全大小限制', 502)
    if (failure?.httpStatus === 404) throw new UpstreamError(options.notFoundMessage ?? '未找到目标仓库、分支或 PR（gh 模式仅支持公开仓库）', 404)
    if (failure?.httpStatus === 403 || failure?.httpStatus === 429) throw new UpstreamError('GitHub 拒绝了本机 gh 的请求或额度受限（HTTP ' + failure.httpStatus + '）', 403)
    if (failure?.httpStatus === 401) throw new UpstreamError('本机 gh 登录已失效，请在服务端终端重新登录 gh', 502)
    throw new UpstreamError('本机 gh 读取 GitHub 失败，请检查 gh 登录状态与网络', 502)
  }

  let data: T
  try {
    data = JSON.parse(out) as T
  } catch {
    throw new UpstreamError('GitHub 返回的数据格式无效', 502)
  }
  if (isRoot) {
    const root = data as { private?: unknown; visibility?: unknown; full_name?: unknown } | null
    if (
      root?.private !== false ||
      root.visibility !== 'public' ||
      typeof root.full_name !== 'string' ||
      root.full_name.toLowerCase() !== repo.toLowerCase()
    ) {
      throw new UpstreamError('gh 模式仅支持名称匹配的公开仓库', 403)
    }
  }
  return { data, link: null }
}

async function githubGetJson<T>(
  apiPath: string,
  options: GithubRequestOptions = {},
  rootCheck?: Promise<unknown>
): Promise<{ data: T; link: string | null }> {
  if (!apiPath.startsWith('/repos/')) {
    throw new UpstreamError('非法的 GitHub API 路径', 500)
  }
  const fullUrl = new URL(apiPath, GITHUB_API_ORIGIN)
  if (fullUrl.origin !== GITHUB_API_ORIGIN) {
    throw new UpstreamError('GitHub API 域名校验失败', 500)
  }
  if (options.client === 'gh') return ghGetJson<T>(apiPath, options, rootCheck)

  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? 20_000
  const maxBytes = options.maxBytes ?? 4_000_000
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'openCR-web',
    'X-GitHub-Api-Version': '2022-11-28'
  }
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`
  }

  let res: Response
  try {
    res = await fetchFn(fullUrl.href, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (error) {
    if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new UpstreamError('访问 GitHub 超时，请稍后重试', 504)
    }
    throw new UpstreamError('无法连接 GitHub API，请检查本机网络或代理设置', 502)
  }

  if (!res.ok) {
    if (res.status === 401) {
      throw new UpstreamError('GitHub 访问凭证无效或已过期，请检查服务端 OPENCR_GITHUB_TOKEN', 502)
    }
    if (res.status === 403) {
      const remaining = res.headers.get('x-ratelimit-remaining')
      if (remaining === '0') {
        throw new UpstreamError(
          options.token
            ? 'GitHub API 请求额度已用尽，请稍后再试'
            : 'GitHub API 匿名请求额度已用尽，请在服务端配置只读 OPENCR_GITHUB_TOKEN，或用 OPENCR_GITHUB_CLIENT=gh 启动后重试',
          429
        )
      }
      throw new UpstreamError(
        options.token
          ? '无权访问该 GitHub 仓库或触发接口限流（HTTP 403）'
          : 'GitHub 拒绝访问或匿名额度受限（HTTP 403），可在服务端配置只读 OPENCR_GITHUB_TOKEN，或用 OPENCR_GITHUB_CLIENT=gh 启动（仅公开仓库）',
        403
      )
    }
    if (res.status === 404) {
      throw new UpstreamError(
        options.notFoundMessage ?? '未找到目标仓库或分支，请确认名称正确（私有仓库需在服务端配置只读 OPENCR_GITHUB_TOKEN）',
        404
      )
    }
    if (res.status === 422) {
      throw new UpstreamError('GitHub 无法处理所选引用或比较请求（HTTP 422）', 422)
    }
    throw new UpstreamError(`GitHub 接口返回异常（HTTP ${res.status}）`, 502)
  }

  if (!res.body) {
    throw new UpstreamError('GitHub 响应为空', 502)
  }

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for await (const chunk of res.body) {
      const part = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      total += part.byteLength
      if (total > maxBytes) {
        throw new UpstreamError('GitHub 响应体超出安全大小限制', 502)
      }
      chunks.push(part)
    }
  } catch (error) {
    if (error instanceof UpstreamError) throw error
    throw new UpstreamError('读取 GitHub 响应失败或超时', 502)
  }

  let data: T
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    data = JSON.parse(text) as T
  } catch {
    throw new UpstreamError('GitHub 返回的数据格式无效', 502)
  }

  return { data, link: res.headers.get('link') }
}

type RawBranch = { name?: unknown; commit?: { sha?: unknown } }
type RawRepo = { full_name?: unknown; default_branch?: unknown; private?: unknown; description?: unknown }
type RawCommit = { sha?: unknown }
type RawCompare = {
  base_commit?: { sha?: unknown }
  merge_base_commit?: { sha?: unknown }
  total_commits?: unknown
  files?: unknown
  too_large?: unknown
}

function parseBranchList(raw: unknown): BranchItem[] {
  if (!Array.isArray(raw)) {
    throw new UpstreamError('GitHub 分支列表格式异常', 502)
  }
  const seen = new Set<string>()
  const result: BranchItem[] = []
  for (const item of raw as RawBranch[]) {
    if (typeof item?.name !== 'string' || !item.name) continue
    const sha = validateSha(item?.commit?.sha, 'GitHub 分支缺少有效提交 SHA')
    const name = sanitizeDisplayText(item.name, 255)
    if (!name || seen.has(name)) continue
    seen.add(name)
    result.push({ name, sha })
  }
  return result
}

export async function fetchBranchPage(
  repo: string,
  page: number,
  options: GithubRequestOptions = {}
): Promise<BranchPageResult> {
  return branchPage(repo, page, options)
}

async function branchPage(
  repo: string,
  page: number,
  options: GithubRequestOptions,
  rootCheck?: Promise<unknown>
): Promise<BranchPageResult> {
  const validRepo = parseRepoInput(repo)
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000) {
    throw new UserInputError('分支页码无效')
  }
  const { data, link } = await githubGetJson<RawBranch[]>(
    `/repos/${validRepo}/branches?per_page=100&page=${page}`,
    {
      ...options,
      notFoundMessage: '未找到该仓库或无法读取分支列表'
    },
    rootCheck
  )
  const branches = parseBranchList(data)
  // gh api 不返回 Link 头：满 100 条时按下一页继续，空页即结束。
  const nextPage =
    options.client === 'gh'
      ? branches.length >= 100 && page < 1000
        ? page + 1
        : null
      : parseNextPageFromLink(link, page)
  return {
    branches,
    pagination: {
      page,
      hasMore: nextPage !== null,
      nextPage
    }
  }
}

export async function fetchRepoWithBranches(
  rawRepo: string,
  options: GithubRequestOptions & { autoMaxPages?: number } = {}
): Promise<RepoInfo> {
  const validRepo = parseRepoInput(rawRepo)
  const autoMaxPages = Math.max(1, Math.min(options.autoMaxPages ?? 5, 10))

  // gh 模式下根读取同时是公开性校验：首屏分支页等待并共用这一次，不再另读一次根（API 模式仍然并行）。
  const rootRead = githubGetJson<RawRepo>(`/repos/${validRepo}`, {
    ...options,
    notFoundMessage: '未找到该仓库，请检查地址是否正确（私有仓库需在服务端配置只读 OPENCR_GITHUB_TOKEN）'
  })
  const [repoRes, firstPage] = await Promise.all([rootRead, branchPage(validRepo, 1, options, rootRead)])

  const defaultBranch = validateBranchRef(repoRes.data?.default_branch, '仓库默认分支')
  const canonicalRepo =
    typeof repoRes.data?.full_name === 'string' && repoRes.data.full_name.trim()
      ? parseRepoInput(repoRes.data.full_name)
      : validRepo

  const byName = new Map<string, BranchItem>()
  for (const b of firstPage.branches) byName.set(b.name, b)

  let loadedPages = 1
  let nextPage = firstPage.pagination.nextPage

  while (nextPage !== null && loadedPages < autoMaxPages) {
    const pageRes = await fetchBranchPage(canonicalRepo, nextPage, options)
    for (const b of pageRes.branches) byName.set(b.name, b)
    loadedPages += 1
    nextPage = pageRes.pagination.nextPage
  }

  // Ensure default branch is always present even if it sits on a later page in huge repositories.
  if (!byName.has(defaultBranch)) {
    try {
      const def = await resolveBranchRef(canonicalRepo, defaultBranch, options)
      byName.set(def.name, def)
    } catch {
      // Keep loaded branches if repository is empty (no commits yet).
    }
  }

  const branches = [...byName.values()].sort((a, b) => {
    if (a.name === defaultBranch) return -1
    if (b.name === defaultBranch) return 1
    return a.name.localeCompare(b.name)
  })

  return {
    repo: canonicalRepo,
    defaultBranch,
    isPrivate: Boolean(repoRes.data?.private),
    description: sanitizeDisplayText(repoRes.data?.description ?? '', 240),
    branches,
    pagination: {
      loadedPages,
      hasMore: nextPage !== null,
      nextPage
    }
  }
}

export async function resolveBranchRef(
  repo: string,
  ref: string,
  options: GithubRequestOptions = {}
): Promise<BranchItem> {
  const validRepo = parseRepoInput(repo)
  const validRef = validateBranchRef(ref)
  const { data } = await githubGetJson<RawCommit>(
    `/repos/${validRepo}/commits/${encodeURIComponent(validRef)}`,
    {
      ...options,
      notFoundMessage: `未找到分支或引用“${sanitizeDisplayText(validRef, 80)}”`
    }
  )
  return {
    name: validRef,
    sha: validateSha(data?.sha)
  }
}

export async function preflightCompare(
  repo: string,
  baseRef: string,
  headRef: string,
  options: GithubRequestOptions = {}
): Promise<PreflightResult> {
  const validRepo = parseRepoInput(repo)
  const validBase = validateBranchRef(baseRef, '基准分支')
  const validHead = validateBranchRef(headRef, '待审分支')

  const [baseResolved, headResolved] = await Promise.all([
    resolveBranchRef(validRepo, validBase, options),
    resolveBranchRef(validRepo, validHead, options)
  ])

  if (baseResolved.sha === headResolved.sha) {
    return {
      runnable: false,
      reason: 'same_commit',
      message: `基准分支与待审分支指向同一提交（${baseResolved.sha.slice(0, 7)}），无代码差异，未调用模型`,
      baseSha: baseResolved.sha,
      headSha: headResolved.sha,
      commits: 0,
      files: 0
    }
  }

  const { data } = await githubGetJson<RawCompare>(
    `/repos/${validRepo}/compare/${baseResolved.sha}...${headResolved.sha}`,
    {
      ...options,
      maxBytes: 16_000_000,
      notFoundMessage: '无法比较所选提交，请刷新分支后重试'
    }
  )

  if (data?.too_large) {
    throw new UpstreamError('GitHub 返回差异过大（too_large），无法直接审查', 422)
  }

  const confirmedBase = validateSha(data?.base_commit?.sha, 'GitHub compare 缺少基准提交 SHA')
  if (confirmedBase !== baseResolved.sha) {
    throw new UpstreamError('GitHub compare 返回的基准提交不匹配', 502)
  }
  const mergeBase = validateSha(data?.merge_base_commit?.sha, 'GitHub compare 缺少共同祖先 SHA')
  const commits = typeof data?.total_commits === 'number' && Number.isSafeInteger(data.total_commits) ? data.total_commits : -1
  const files = Array.isArray(data?.files) ? data.files.length : -1
  if (commits < 0 || files < 0) {
    throw new UpstreamError('GitHub compare 返回结构不完整', 502)
  }

  if (commits === 0 || files === 0) {
    return {
      runnable: false,
      reason: 'no_diff',
      message: '待审分支相对基准分支没有增量提交或文件差异，未调用模型',
      baseSha: baseResolved.sha,
      headSha: headResolved.sha,
      mergeBase,
      commits,
      files
    }
  }

  return {
    runnable: true,
    baseSha: baseResolved.sha,
    headSha: headResolved.sha,
    mergeBase,
    commits,
    files
  }
}

export type PullInfo = {
  repo: string
  number: number
  title: string
  state: 'open' | 'closed' | 'merged'
  draft: boolean
  author: string
  base: { ref: string; sha: string }
  head: { ref: string; sha: string; repo: string | null; fork: boolean }
  commits: number
  changedFiles: number
  additions: number
  deletions: number
}

type RawPull = {
  number?: unknown
  title?: unknown
  state?: unknown
  merged?: unknown
  draft?: unknown
  user?: { login?: unknown } | null
  base?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null } | null
  head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null } | null
  commits?: unknown
  changed_files?: unknown
  additions?: unknown
  deletions?: unknown
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new UpstreamError('GitHub PR 元数据不完整', 502)
  }
  return value
}

// 只信任 GitHub 返回的 PR 元数据：编号、所属仓库必须与请求一致，两个 SHA 必须完整。
export async function fetchPullRequest(rawRepo: string, number: number, options: GithubRequestOptions = {}): Promise<PullInfo> {
  const repo = parseRepoInput(rawRepo)
  if (!Number.isSafeInteger(number) || number < 1) throw new UserInputError('PR 编号无效')
  const { data } = await githubGetJson<RawPull>(`/repos/${repo}/pulls/${number}`, {
    ...options,
    notFoundMessage: '未找到该 PR，请检查地址（私有仓库需在服务端配置只读 OPENCR_GITHUB_TOKEN）'
  })
  const baseRepo = typeof data?.base?.repo?.full_name === 'string' ? data.base.repo.full_name : ''
  if (data?.number !== number || baseRepo.toLowerCase() !== repo.toLowerCase()) {
    throw new UpstreamError('GitHub 返回的 PR 与请求不一致（仓库可能已重命名）', 502)
  }
  const headRepoName = typeof data.head?.repo?.full_name === 'string' ? parseRepoInput(data.head.repo.full_name) : null
  const state = data.merged === true ? 'merged' : data.state === 'open' || data.state === 'closed' ? data.state : null
  if (!state || typeof data.base?.ref !== 'string' || typeof data.head?.ref !== 'string') {
    throw new UpstreamError('GitHub PR 元数据不完整', 502)
  }
  return {
    repo: parseRepoInput(baseRepo),
    number,
    title: sanitizeDisplayText(data.title, 300).trim() || '（无标题）',
    state,
    draft: data.draft === true,
    author: sanitizeDisplayText(data.user?.login, 80).trim() || '未知用户',
    base: { ref: sanitizeDisplayText(data.base.ref, 255), sha: validateSha(data.base.sha, 'GitHub PR 缺少基准提交 SHA') },
    head: {
      ref: sanitizeDisplayText(data.head.ref, 255),
      sha: validateSha(data.head.sha, 'GitHub PR 缺少待审提交 SHA'),
      repo: headRepoName,
      fork: headRepoName?.toLowerCase() !== repo.toLowerCase()
    },
    commits: count(data.commits),
    changedFiles: count(data.changed_files),
    additions: count(data.additions),
    deletions: count(data.deletions)
  }
}

export async function fetchPullFromUrl(rawUrl: unknown, options: GithubRequestOptions = {}): Promise<PullInfo> {
  const pull = parsePullUrl(rawUrl)
  if (!pull) throw new UserInputError('请输入有效的 PR 地址，如 https://github.com/owner/repo/pull/123')
  return fetchPullRequest(pull.repo, pull.number, options)
}
