import { check, type Change, type Source } from './engine.ts'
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

export async function github(input: Target, token?: string) {
  const get = (route: string) => request(`https://api.github.com/repos/${input.repo}/${route}`, 'GitHub', {
    headers: { Accept: 'application/vnd.github+json', ...(token && { Authorization: 'Bearer ' + token }) }
  }, 16_000_000)
  const resolve = async (ref: string) => full.test(ref) ? sha(ref) : sha((await get('commits/' + encodeURIComponent(ref)))?.sha)
  let base: string, head: string
  let meta: Pick<Source, 'pr' | 'expectedFiles'> = {}
  if ('pr' in input) {
    const pull = await get('pulls/' + input.pr)
    check(Number.isSafeInteger(pull?.changed_files) && pull.changed_files >= 0, '缺少 PR 文件总数')
    base = sha(pull.base?.sha)
    head = sha(pull.head?.sha)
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
