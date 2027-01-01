import { spawnSync } from 'node:child_process'
import { check, instruction, prepare, type Task, type Change, type Source } from './engine.ts'
import { request } from './http.ts'

export type Target = { repo: string } & ({ pr: number } | { base: string; head: string })
export function target(args: Record<string, string | undefined>): Target {
  let { repo, pr, base, head } = args
  if (pr?.startsWith('https://')) {
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)(?:\/files)?\/?(?:[?#].*)?$/.exec(pr)
    check(match && (!repo || repo.toLowerCase() === match[1].toLowerCase()), 'PR 地址无效或与仓库冲突')
    repo = match[1]
    pr = match[2]
  }
  check(repo && /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split('/').some(p => /^\.{1,2}$/.test(p)), '需要 --repo owner/name')
  if (pr !== undefined) {
    check(base === undefined && head === undefined && /^[1-9]\d*$/.test(pr) && Number.isSafeInteger(+pr), 'PR 编号无效，或与 base/head 重复')
    return { repo, pr: +pr }
  }
  check(base && head && [base, head].every(s => !s.includes('..') && s !== '.' && !/\s/.test(s)), '需要 --base 和 --head，或 --pr')
  return { repo, base, head }
}

const full = /^[0-9a-f]{40}$/i
function sha(value: unknown) {
  check(typeof value === 'string' && full.test(value), 'GitHub 未返回完整 SHA')
  return value.toLowerCase()
}

function ghGet(endpoint: string) {
  const { HOME, PATH } = process.env
  const run = spawnSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint], {
    env: { HOME, PATH, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' },
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 16_000_000
  })
  const code = (run.error as NodeJS.ErrnoException | undefined)?.code
  check(code !== 'ETIMEDOUT', 'gh api 请求超时')
  check(code !== 'ENOBUFS', 'gh api 响应超过 16 MB')
  check(!run.error && run.status === 0, 'gh api 读取失败，请检查本机 gh、当前账号与仓库地址')
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(run.stdout))
  } catch {
    throw new Error('gh api 响应格式无效')
  }
}

// 固定 PR 审查：拿到 PR 的两个 SHA 后立即核对，漂移时不再请求 compare，也不会走到模型。
export const stalePr = 'PR 在读取后已更新（提交或基准变化），请刷新 PR 信息后重试，未调用模型'

export async function github(input: Target, token?: string, client = 'api', expect?: { base: string; head: string }) {
  check(client === 'api' || client === 'gh', 'OPENCR_GITHUB_CLIENT 仅支持 api 或 gh')
  if (client === 'gh') {
    input = target('pr' in input ? { repo: input.repo, pr: String(input.pr) } : input)
    const repo = ghGet('repos/' + input.repo)
    check(repo?.private === false && repo.visibility === 'public' &&
      repo.full_name?.toLowerCase() === input.repo.toLowerCase(), 'gh 仅支持名称匹配的公开仓库')
  }
  const get = async (route: string) => {
    const endpoint = `repos/${input.repo}/${route}`
    if (client === 'gh') return ghGet(endpoint)
    return request('https://api.github.com/' + endpoint, 'GitHub', {
      headers: { Accept: 'application/vnd.github+json', ...(token && { Authorization: 'Bearer ' + token }) }
    }, 16_000_000)
  }
  const resolve = async (ref: string) => full.test(ref) ? sha(ref) : sha((await get('commits/' + encodeURIComponent(ref)))?.sha)
  let base: string, head: string
  let meta: Pick<Source, 'pr' | 'expectedFiles'> = {}
  if ('pr' in input) {
    const pull = await get('pulls/' + input.pr)
    check(Number.isSafeInteger(pull?.changed_files) && pull.changed_files >= 0, '缺少 PR 文件总数')
    base = sha(pull.base?.sha)
    head = sha(pull.head?.sha)
    check(!expect || (base === expect.base.toLowerCase() && head === expect.head.toLowerCase()), stalePr)
    meta = { pr: input.pr, expectedFiles: pull.changed_files }
  } else {
    ;[base, head] = await Promise.all([resolve(input.base), resolve(input.head)])
  }
  const result = await get(`compare/${base}...${head}`)
  check(sha(result?.base_commit?.sha) === base && Array.isArray(result.files) &&
    Number.isSafeInteger(result.total_commits) && result.total_commits >= 0 && !result.too_large,
    'GitHub compare 不完整或过大')
  const source: Source = { repo: input.repo, base, head, mergeBase: sha(result.merge_base_commit?.sha), commits: result.total_commits, ...meta }
  return { source, files: result.files as Change[] }
}

function validPath(path: string) {
  return typeof path === 'string' && !/[\0\uD800-\uDFFF]/u.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..')
}

// Only replay complete exports. Skipped patch bytes cannot be reconstructed from warnings.
export function replayTask(input: { instruction: string; task: Task }) {
  check(input?.instruction === instruction && input.task?.version === 1, '需要当前版本的 export 任务')
  const { source, files, budget, focus } = input.task
  check(typeof source?.repo === 'string' && Number.isSafeInteger(source.commits) && source.commits >= 0 &&
    Array.isArray(files) && files.length > 0 && files.length < 300, '任务来源或文件数量无效')
  const { repo, base, head, mergeBase, commits, pr, expectedFiles } = source
  target({ repo, base: sha(base), head: sha(head) })
  const pinned: Source = { repo, base, head, mergeBase: sha(mergeBase), commits }
  if (pr !== undefined) {
    check(Number.isSafeInteger(pr) && pr > 0 && expectedFiles === files.length, 'PR 编号或文件数不符')
    Object.assign(pinned, { pr, expectedFiles })
  }
  check(typeof focus === 'string' && typeof budget === 'number', '缺少审查重点或预算')
  for (const file of files) {
    check(validPath(file?.filename) && ['added', 'removed', 'modified', 'renamed', 'copied', 'changed'].includes(file.status) &&
      (file.previous_filename === undefined || validPath(file.previous_filename)) &&
      (file.status !== 'renamed' || file.previous_filename !== undefined) &&
      (file.status !== 'added' || file.deletions === 0) && (file.status !== 'removed' || file.additions === 0) &&
      file.additions + file.deletions > 0, '任务文件信息无效')
  }
  const task = prepare(pinned, files, focus, budget)
  check(!task.warnings.length && JSON.stringify({ instruction, task }) === JSON.stringify(input),
    '任务不完整或校验不符，请使用未经修改的完整 export 文件')
  return task
}
