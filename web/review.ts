import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { reviewModel as codexDefaultModel } from '../src/codex.ts'
import { looksLikeSecret, MAX_MODEL_ID_LENGTH, modelIdProblem } from '../src/model-id.ts'
import { sanitizeDisplayText, UserInputError, validateSha } from './github.ts'

export type ReviewMode = 'codex' | 'auto'

export type ModeStatus = {
  available: boolean
  label: string
  detail: string
  defaultModel: string | null
}

export type ServerCapabilities = {
  modes: {
    codex: ModeStatus
    auto: ModeStatus
  }
  defaultMode: ReviewMode
  github: {
    tokenConfigured: boolean
    client: 'api' | 'gh'
  }
}

export type ReviewFinding = {
  file: string
  side: 'new' | 'old'
  line: number
  severity: 'high' | 'medium' | 'low'
  reason: string
  impact: string
  suggestion: string
}

export type ReviewReport = {
  status: 'findings' | 'no_findings' | 'incomplete'
  taskId: string
  mode: string
  model?: string
  source: {
    repo: string
    base: string
    head: string
    mergeBase: string
    commits: number
    pr?: number
    expectedFiles?: number
  }
  focus: string
  stats: {
    files: number
    additions: number
    deletions: number
    included: number
    patchBytes: number
  }
  reviewed: string[]
  warnings: string[]
  findings: ReviewFinding[]
}

export type ReviewRunParams = {
  mode: ReviewMode
  repo: string
  // PR 审查按 PR 身份执行（--pr），将 baseSha/headSha 传给 CLI 预检，并在返回后核对报告。
  pr?: number
  baseSha: string
  headSha: string
  focus?: string
  budget?: number
  model?: string
}

export type ReviewRunResult = {
  exitCode: 0 | 2
  report: ReviewReport
}

export class ReviewExecutionError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 502) {
    super(message)
    this.name = 'ReviewExecutionError'
    this.statusCode = statusCode
  }
}

export type RunnerConfig = {
  repoRoot: string
  cliPath?: string
  nodePath?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  probeCodexBinary?: (env: NodeJS.ProcessEnv) => boolean
}

export function cliSupportsCodex(repoRoot: string, cliPath: string): boolean {
  if (!existsSync(cliPath)) return false
  if (existsSync(resolve(repoRoot, 'src/codex.ts'))) return true
  try {
    const content = readFileSync(cliPath, 'utf8')
    return content.includes("'codex'") || content.includes('"codex"')
  } catch {
    return false
  }
}

export function defaultProbeCodexBinary(env: NodeJS.ProcessEnv): boolean {
  try {
    const check = spawnSync('codex', ['--version'], {
      shell: false,
      env: { PATH: env.PATH, HOME: env.HOME, CODEX_HOME: env.CODEX_HOME },
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 3000
    })
    return !check.error && check.status === 0
  } catch {
    return false
  }
}

export { looksLikeSecret, MAX_MODEL_ID_LENGTH }

// CLI 在取回 PR 后发现与所选 SHA 不一致时的固定提示前缀（此时尚未调用模型）。
export const STALE_PR_MESSAGE = 'PR 在读取后已更新'

export function validateModelId(raw: unknown, mode: ReviewMode): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw new UserInputError('模型 ID 必须为文本')
  const model = raw.trim()
  if (!model) return undefined
  const problem = modelIdProblem(model, mode === 'codex' ? 'codex' : 'api')
  if (problem) throw new UserInputError(problem)
  return model
}

// 服务端环境里的默认模型名必须通过与请求模型完全相同的校验；无效值（密钥形态、超长、格式错误）
// 既不展示、也不传给 CLI 当 --model，更不会出现在报告里，对应模式直接标记为不可用。
export function serverDefaultModel(value: string | undefined, mode: ReviewMode): { model?: string; invalid: boolean } {
  if (!value?.trim()) return { invalid: false }
  try {
    return { model: validateModelId(value, mode), invalid: false }
  } catch {
    return { invalid: true }
  }
}

const MODEL_ENV: Record<ReviewMode, string> = { codex: 'OPENCR_CODEX_MODEL', auto: 'OPENCR_MODEL' }

export function githubClient(env: NodeJS.ProcessEnv): 'api' | 'gh' {
  return env.OPENCR_GITHUB_CLIENT?.trim() === 'gh' ? 'gh' : 'api'
}

export function detectCapabilities(config: RunnerConfig): ServerCapabilities {
  const env = config.env ?? process.env
  const cliPath = config.cliPath ?? resolve(config.repoRoot, 'src/cli.ts')
  const hasCliCodex = cliSupportsCodex(config.repoRoot, cliPath)
  const hasCodexBin = (config.probeCodexBinary ?? defaultProbeCodexBinary)(env)

  const codexModel = serverDefaultModel(env.OPENCR_CODEX_MODEL, 'codex')
  const autoModel = serverDefaultModel(env.OPENCR_MODEL, 'auto')

  let codexDetail = '本机已就绪（复用服务端已登录的 Codex CLI）'
  if (!hasCliCodex) {
    codexDetail = '当前仓库 src/cli.ts 尚未合入 codex 子命令'
  } else if (!hasCodexBin) {
    codexDetail = '服务端 PATH 中未检测到可用的 codex CLI'
  } else if (codexModel.invalid) {
    codexDetail = '服务端 OPENCR_CODEX_MODEL 不是有效的模型名（格式错误、超长或疑似密钥），请修正后重启'
  }

  const hasAutoBase = Boolean(env.OPENCR_BASE_URL?.trim())
  const hasAutoKey = Boolean(env.OPENCR_API_KEY?.trim())
  const autoAvailable = hasAutoBase && autoModel.model !== undefined
  const autoDetail = autoAvailable
    ? hasAutoKey
      ? '服务端已配置兼容模型端点、模型名与 API Key'
      : '服务端已配置兼容模型端点与模型名（未设 API Key，适用于本机端点）'
    : autoModel.invalid
      ? '服务端 OPENCR_MODEL 不是有效的模型名（格式错误、超长或疑似密钥），请修正后重启'
      : '未配置服务端环境变量 OPENCR_BASE_URL 与 OPENCR_MODEL'

  const codexAvailable = hasCliCodex && hasCodexBin && !codexModel.invalid
  const defaultMode: ReviewMode = codexAvailable ? 'codex' : autoAvailable ? 'auto' : 'codex'

  return {
    modes: {
      codex: {
        available: codexAvailable,
        label: 'Codex CLI',
        detail: codexDetail,
        defaultModel: codexModel.invalid ? null : (codexModel.model ?? codexDefaultModel)
      },
      auto: {
        available: autoAvailable,
        label: 'API 模式',
        detail: autoDetail,
        defaultModel: autoModel.model ?? null
      }
    },
    defaultMode,
    github: {
      client: githubClient(env),
      tokenConfigured: githubClient(env) === 'api' && Boolean(env.OPENCR_GITHUB_TOKEN?.trim())
    }
  }
}

export function buildCliArgs(cliPath: string, params: ReviewRunParams): string[] {
  if (params.mode !== 'codex' && params.mode !== 'auto') {
    throw new UserInputError('不支持的审查模式')
  }
  const baseSha = validateSha(params.baseSha, '基准提交 SHA 无效')
  const headSha = validateSha(params.headSha, '待审提交 SHA 无效')
  if (params.pr !== undefined && !(Number.isSafeInteger(params.pr) && params.pr > 0)) {
    throw new UserInputError('PR 编号无效')
  }
  // PR 模式把用户确认的两个 SHA 交给 CLI，由 CLI 在调用模型前核对。
  const target =
    params.pr === undefined
      ? ['--base', baseSha, '--head', headSha]
      : ['--pr', String(params.pr), '--expect-base', baseSha, '--expect-head', headSha]
  const args = [cliPath, params.mode, '--repo', params.repo, ...target, '--format', 'json']
  const model = validateModelId(params.model, params.mode)
  if (model !== undefined) {
    args.push('--model', model)
  }
  if (params.focus !== undefined) {
    args.push('--focus', params.focus)
  }
  if (params.budget !== undefined) {
    args.push('--budget', String(params.budget))
  }
  return args
}

export function buildChildEnv(mode: ReviewMode, sourceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {}
  const copyKeys = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR']
  if (githubClient(sourceEnv) === 'gh') {
    // gh 复用本机登录，只需 HOME；不传令牌，CLI 在该模式下也不会使用它。
    childEnv.OPENCR_GITHUB_CLIENT = 'gh'
    copyKeys.push('HOME')
  } else {
    copyKeys.push('OPENCR_GITHUB_TOKEN')
  }
  if (mode === 'codex') {
    copyKeys.push('HOME', 'CODEX_HOME')
  } else {
    copyKeys.push('OPENCR_BASE_URL', 'OPENCR_API_KEY')
  }
  for (const key of copyKeys) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.length > 0) {
      childEnv[key] = val
    }
  }
  // 默认模型只传递校验并去除首尾空白后的值；无效值绝不进入子进程环境。
  const defaultModel = serverDefaultModel(sourceEnv[MODEL_ENV[mode]], mode).model
  if (defaultModel !== undefined) childEnv[MODEL_ENV[mode]] = defaultModel
  return childEnv
}

function looksSensitive(text: string): boolean {
  return (
    /(?:ghp|gho|ghu|ghs|github_pat|sk|Bearer\s+)[_-]?[A-Za-z0-9]{10,}/i.test(text) ||
    /OPENCR_(?:API_KEY|GITHUB_TOKEN)\s*=/i.test(text) ||
    /(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|C:\\)/i.test(text) ||
    /\bat\s+[^\n]+\([^)]+:\d+:\d+\)/.test(text)
  )
}

function sanitizeCliErrorMessage(stderrText: string): string {
  const fallback = '审查执行失败，请检查服务端配置、登录状态或稍后重试'
  const trimmed = stderrText.trim()
  if (!trimmed) return fallback
  try {
    const parsed = JSON.parse(trimmed) as { status?: unknown; message?: unknown }
    if (parsed?.status === 'error' && typeof parsed.message === 'string') {
      const cleaned = sanitizeDisplayText(parsed.message.trim(), 240)
      if (cleaned && !looksSensitive(cleaned)) {
        return cleaned
      }
    }
  } catch {
    // Ignore non-JSON stderr; never echo raw diagnostics.
  }
  return fallback
}

// 报告里的模型名原样来自 CLI：必须仍是合法模型名，不截断、不清洗，否则视为报告被破坏。
function reportModel(raw: unknown, mode: ReviewMode): string {
  try {
    const model = validateModelId(raw, mode)
    if (model !== undefined && model === raw) return model
  } catch {
    // 下面统一报错，不回显原值。
  }
  throw new ReviewExecutionError('CLI 报告中的模型名无效')
}

function validateAndSanitizeReport(raw: unknown, mode: ReviewMode): ReviewReport {
  if (!raw || typeof raw !== 'object') {
    throw new ReviewExecutionError('CLI 返回的审查报告格式异常')
  }
  const obj = raw as Record<string, unknown>
  const status = obj.status
  if (status !== 'findings' && status !== 'no_findings' && status !== 'incomplete') {
    throw new ReviewExecutionError('CLI 报告缺少有效的状态字段')
  }
  const source = obj.source as Record<string, unknown> | undefined
  const stats = obj.stats as Record<string, unknown> | undefined
  if (!source || !stats || !Array.isArray(obj.reviewed) || !Array.isArray(obj.warnings) || !Array.isArray(obj.findings)) {
    throw new ReviewExecutionError('CLI 报告缺少必要字段')
  }

  const findings: ReviewFinding[] = obj.findings.map(item => {
    const f = (item ?? {}) as Record<string, unknown>
    const severity = f.severity === 'high' || f.severity === 'medium' || f.severity === 'low' ? f.severity : 'low'
    const side = f.side === 'old' ? 'old' : 'new'
    const line = typeof f.line === 'number' && Number.isSafeInteger(f.line) && f.line > 0 ? f.line : 1
    return {
      file: sanitizeDisplayText(f.file, 500),
      side,
      line,
      severity,
      reason: sanitizeDisplayText(f.reason, 4000),
      impact: sanitizeDisplayText(f.impact, 4000),
      suggestion: sanitizeDisplayText(f.suggestion, 4000)
    }
  })

  return {
    status,
    taskId: sanitizeDisplayText(obj.taskId, 128),
    mode: sanitizeDisplayText(obj.mode, 40),
    model: obj.model === undefined ? undefined : reportModel(obj.model, mode),
    source: {
      repo: sanitizeDisplayText(source.repo, 200),
      base: sanitizeDisplayText(source.base, 64),
      head: sanitizeDisplayText(source.head, 64),
      mergeBase: sanitizeDisplayText(source.mergeBase, 64),
      commits: typeof source.commits === 'number' && Number.isSafeInteger(source.commits) ? source.commits : 0,
      ...(typeof source.pr === 'number' && Number.isSafeInteger(source.pr) ? { pr: source.pr } : {}),
      ...(typeof source.expectedFiles === 'number' && Number.isSafeInteger(source.expectedFiles)
        ? { expectedFiles: source.expectedFiles }
        : {})
    },
    focus: sanitizeDisplayText(obj.focus, 500),
    stats: {
      files: typeof stats.files === 'number' && Number.isSafeInteger(stats.files) ? stats.files : 0,
      additions: typeof stats.additions === 'number' && Number.isSafeInteger(stats.additions) ? stats.additions : 0,
      deletions: typeof stats.deletions === 'number' && Number.isSafeInteger(stats.deletions) ? stats.deletions : 0,
      included: typeof stats.included === 'number' && Number.isSafeInteger(stats.included) ? stats.included : 0,
      patchBytes: typeof stats.patchBytes === 'number' && Number.isSafeInteger(stats.patchBytes) ? stats.patchBytes : 0
    },
    reviewed: obj.reviewed.map(name => sanitizeDisplayText(name, 500)).filter(Boolean),
    warnings: obj.warnings.map(warn => sanitizeDisplayText(warn, 500)).filter(Boolean),
    findings
  }
}

export function createCliRunner(config: RunnerConfig) {
  const cliPath = config.cliPath ?? resolve(config.repoRoot, 'src/cli.ts')
  const nodePath = config.nodePath ?? process.execPath
  const env = config.env ?? process.env
  const timeoutMs = config.timeoutMs ?? 210_000
  const maxStdoutBytes = config.maxStdoutBytes ?? 4_000_000
  const maxStderrBytes = config.maxStderrBytes ?? 65_536

  const activeChildren = new Set<ReturnType<typeof spawn>>()

  function killAll() {
    for (const child of activeChildren) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore already-exited child.
      }
    }
    activeChildren.clear()
  }

  function runReview(params: ReviewRunParams): Promise<ReviewRunResult> {
    const args = buildCliArgs(cliPath, params)
    const childEnv = buildChildEnv(params.mode, env)
    // 展示、执行与报告必须是同一个模型：显式模型优先，否则是已校验的服务端默认（Codex 另有内置默认）。
    const defaults = serverDefaultModel(env[MODEL_ENV[params.mode]], params.mode)
    const requested = validateModelId(params.model, params.mode)
    if (requested === undefined && defaults.invalid) {
      return Promise.reject(new ReviewExecutionError('服务端默认模型名无效，未启动审查，请修正服务端配置', 400))
    }
    const expectedModel = requested ?? defaults.model ?? (params.mode === 'codex' ? codexDefaultModel : undefined)

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false
      let timedOut = false
      let stdoutOverflow = false

      const child = spawn(nodePath, args, {
        cwd: config.repoRoot,
        shell: false,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      activeChildren.add(child)

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0

      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        activeChildren.delete(child)
        rejectPromise(err)
      }

      const finishResolve = (result: ReviewRunResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        activeChildren.delete(child)
        resolvePromise(result)
      }

      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, timeoutMs)

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutOverflow) return
        stdoutBytes += chunk.byteLength
        if (stdoutBytes > maxStdoutBytes) {
          stdoutOverflow = true
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
          return
        }
        stdoutChunks.push(chunk)
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes >= maxStderrBytes) return
        const remain = maxStderrBytes - stderrBytes
        const slice = chunk.byteLength > remain ? chunk.subarray(0, remain) : chunk
        stderrBytes += slice.byteLength
        stderrChunks.push(slice)
      })

      child.on('error', () => {
        finishReject(new ReviewExecutionError('无法启动本机审查进程，请检查 Node 与 CLI 文件', 500))
      })

      child.on('close', (code, signal) => {
        if (timedOut) {
          return finishReject(new ReviewExecutionError('代码审查超时，请稍后重试或适当调小补丁预算', 504))
        }
        if (stdoutOverflow) {
          return finishReject(new ReviewExecutionError('审查输出超过大小限制，已中止', 502))
        }
        if (code === 0 || code === 2) {
          try {
            const stdoutText = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(stdoutChunks))
            const parsed = JSON.parse(stdoutText)
            const report = validateAndSanitizeReport(parsed, params.mode)
            if (expectedModel !== undefined && report.model !== expectedModel) {
              throw new ReviewExecutionError('CLI 报告中的模型与本次所选模型不一致，已丢弃')
            }
            if (code === 2 && report.status !== 'incomplete') {
              report.status = 'incomplete'
            }
            return finishResolve({ exitCode: code, report })
          } catch (error) {
            if (error instanceof ReviewExecutionError) return finishReject(error)
            return finishReject(new ReviewExecutionError('审查进程未返回有效的 JSON 报告', 502))
          }
        }
        if (signal) {
          return finishReject(new ReviewExecutionError('审查进程被异常中断，请重试', 502))
        }
        const stderrText = Buffer.concat(stderrChunks).toString('utf8')
        const message = sanitizeCliErrorMessage(stderrText)
        return finishReject(new ReviewExecutionError(message, message.startsWith(STALE_PR_MESSAGE) ? 409 : 502))
      })
    })
  }

  return { runReview, killAll }
}
