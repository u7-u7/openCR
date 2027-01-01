import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBranchRef, validateBranchRef } from '../github.ts'
import { createOpenCRWebServer } from '../app.ts'
import { ReviewExecutionError, STALE_PR_MESSAGE, buildChildEnv, buildCliArgs, createCliRunner, detectCapabilities, type ReviewReport, type ReviewRunParams } from '../review.ts'
import { blobUrl, findingUrl, parsePullUrl, pullUrl, validateReport } from '../public/pr.js'

const BASE = '794be98704852b9a61cbb8022f7374504037fead'
const HEAD = '316dd4349774e31476ad2f43a7939b2386f7b944'
const MERGE = '370da43119d4e12a63ac2c8816cf5ae562a1d76c'

const rawPull = (over: Record<string, unknown> = {}) => ({
  number: 7565,
  title: 'Fix <img src=x onerror=alert(1)>\u202e',
  state: 'open',
  merged: false,
  draft: false,
  user: { login: 'octo' },
  base: { ref: 'main', sha: BASE, repo: { full_name: 'ByteDance/deer-flow' } },
  head: { ref: 'fix/max-results', sha: HEAD, repo: { full_name: 'forker/deer-flow' } },
  commits: 1,
  changed_files: 5,
  additions: 126,
  deletions: 3,
  ...over
})

const report = (over: Record<string, unknown> = {}) => ({
  status: 'findings',
  taskId: 'e'.repeat(64),
  mode: 'codex',
  model: 'gpt-6.3-astra',
  source: { repo: 'bytedance/deer-flow', base: BASE, head: HEAD, mergeBase: MERGE, commits: 1, pr: 7565, expectedFiles: 5 },
  focus: '功能正确性、可靠性与数据完整性',
  stats: { files: 5, additions: 126, deletions: 3, included: 5, patchBytes: 7618 },
  reviewed: ['a.py', 'dir/b 1.py', 'c.md', 'd.py', 'e.py'],
  warnings: [],
  findings: [{ file: 'dir/b 1.py', side: 'new', line: 94, severity: 'low', reason: 'r', impact: 'i', suggestion: 's' }],
  ...over
})

async function start(options: Parameters<typeof createOpenCRWebServer>[0]) {
  const { server, killAll } = createOpenCRWebServer(options)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const post = (body: unknown) =>
    fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify(body)
    })
  return { baseUrl, post, close: async () => { killAll(); await new Promise<void>(r => server.close(() => r())) } }
}

test('PR URLs: accepts /files, query and hash; rejects look-alikes', () => {
  const ok = { repo: 'u7-u7/openCR', number: 12 }
  for (const url of [
    'https://github.com/u7-u7/openCR/pull/12',
    'https://github.com/u7-u7/openCR/pull/12/',
    'https://github.com/u7-u7/openCR/pull/12/files',
    'https://github.com/u7-u7/openCR/pull/12/files?diff=split&w=1#diff-abc',
    ' https://GitHub.com/u7-u7/openCR/pull/12#issuecomment-1 '
  ]) {
    assert.deepEqual(parsePullUrl(url), ok, url)
  }
  for (const bad of [
    'http://github.com/a/b/pull/1',
    'https://evil.example/a/b/pull/1',
    'https://github.com.evil.example/a/b/pull/1',
    'https://user:pw@github.com/a/b/pull/1',
    'https://github.com:444/a/b/pull/1',
    'https://github.com/a/b/pull/0',
    'https://github.com/a/b/pull/01',
    'https://github.com/a/b/pull/1x',
    'https://github.com/a/b/pull/99999999999',
    'https://github.com/a/b/pull/1/files/extra',
    'https://github.com/a/b/pull/1/commits/abc',
    'https://github.com/a/b/pulls/1',
    'https://github.com/a/b/issues/1',
    'https://github.com/a/../pull/1',
    'https://github.com/a/b',
    'a/b#1',
    42
  ]) {
    assert.equal(parsePullUrl(bad), null, String(bad))
  }
})

test('/api/pr reads trusted metadata, shows forks, sanitizes text and only calls fixed API paths', async () => {
  const seen: string[] = []
  let override: Record<string, unknown> = {}
  const { baseUrl, close } = await start({
    fetchFn: async input => {
      seen.push(String(input))
      return Response.json(rawPull(override))
    }
  })
  const get = async (url: string) => {
    const res = await fetch(baseUrl + '/api/pr?url=' + encodeURIComponent(url))
    return { status: res.status, body: await res.json() }
  }
  try {
    const { status, body } = await get('https://github.com/bytedance/deer-flow/pull/7565/files?diff=split#x')
    assert.equal(status, 200)
    assert.deepEqual(seen, ['https://api.github.com/repos/bytedance/deer-flow/pulls/7565'])
    assert.equal(body.repo, 'ByteDance/deer-flow')
    assert.equal(body.state, 'open')
    assert.deepEqual(body.head, { ref: 'fix/max-results', sha: HEAD, repo: 'forker/deer-flow', fork: true })
    assert.deepEqual([body.changedFiles, body.additions, body.deletions, body.commits], [5, 126, 3, 1])
    assert.ok(!body.title.includes('\u202e'))
    assert.equal(body.author, 'octo')

    override = { merged: true, state: 'closed', head: { ref: 'x', sha: HEAD, repo: null } }
    const merged = (await get('https://github.com/bytedance/deer-flow/pull/7565')).body
    assert.equal(merged.state, 'merged')
    assert.deepEqual([merged.head.repo, merged.head.fork], [null, true])

    override = { head: { ref: 'x', sha: HEAD, repo: { full_name: 'ByteDance/deer-flow' } } }
    assert.equal((await get('https://github.com/bytedance/deer-flow/pull/7565')).body.head.fork, false)

    for (const bad of [
      { number: 1 },
      { base: { ref: 'main', sha: BASE, repo: { full_name: 'other/repo' } } },
      { head: { ref: 'x', sha: 'abc', repo: null } },
      { changed_files: '5' },
      { state: 'weird' }
    ]) {
      override = bad
      assert.equal((await get('https://github.com/bytedance/deer-flow/pull/7565')).status, 502, JSON.stringify(bad))
    }
    override = {}
    assert.equal((await get('https://github.com/bytedance/deer-flow')).status, 400)
    assert.equal((await get('https://evil.example/bytedance/deer-flow/pull/1')).status, 400)
  } finally {
    await close()
  }
})

test('PR review runs by PR identity, rejects stale or mismatched work and never passes incomplete coverage', async () => {
  let pull: Record<string, unknown> = {}
  const calls: ReviewRunParams[] = []
  let produced: ReviewReport = report() as unknown as ReviewReport
  const { post, close } = await start({
    env: { OPENCR_BASE_URL: 'http://127.0.0.1:1/v1', OPENCR_MODEL: 'm' },
    probeCodexBinary: () => false,
    fetchFn: async input => {
      assert.match(String(input), /^https:\/\/api\.github\.com\/repos\/ByteDance\/deer-flow\/pulls\/7565$/i)
      return Response.json(rawPull(pull))
    },
    runReview: async params => {
      calls.push(params)
      return { exitCode: 0, report: produced }
    }
  })
  const body = { repo: 'bytedance/deer-flow', pr: 7565, baseSha: BASE, headSha: HEAD, mode: 'auto' }
  try {
    const ok = await post(body)
    assert.equal(ok.status, 200)
    const data = await ok.json()
    assert.equal(data.status, 'findings')
    assert.equal(data.pr.head.fork, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].pr, 7565)

    // The branch of a fork must never be used as a same-named branch of the main repository.
    assert.equal((await post({ ...body, head: 'fix/max-results' })).status, 400)
    assert.equal((await post({ ...body, base: 'main' })).status, 400)
    assert.equal((await post({ ...body, headSha: 'abc' })).status, 400)
    assert.equal((await post({ ...body, pr: '7565' })).status, 400)
    assert.equal((await post({ ...body, pr: 0 })).status, 400)
    assert.equal((await post({ repo: 'a/b', base: 'x', head: 'y', baseSha: BASE })).status, 400)
    assert.equal(calls.length, 1)

    // PR moved on since metadata was read: refuse, do not call the model.
    pull = { head: { ref: 'x', sha: 'f'.repeat(40), repo: null } }
    const stale = await post(body)
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).status, 'stale')
    assert.equal(calls.length, 1)

    pull = { changed_files: 0 }
    const empty = await (await post(body)).json()
    assert.deepEqual([empty.status, empty.reason], ['no_diff', 'no_diff'])
    assert.equal(calls.length, 1)

    // The report must belong to this PR and these two commits.
    pull = {}
    produced = report({ source: { ...report().source, head: 'f'.repeat(40) } }) as unknown as ReviewReport
    assert.equal((await post(body)).status, 409)
    produced = report({ source: { ...report().source, pr: 1 } }) as unknown as ReviewReport
    assert.equal((await post(body)).status, 409)

    // Incomplete file coverage is downgraded even if the CLI said no_findings.
    produced = report({ status: 'no_findings', findings: [], stats: { ...report().stats, files: 4 } }) as unknown as ReviewReport
    const short = await (await post(body)).json()
    assert.equal(short.status, 'incomplete')
    assert.equal(short.exitCode, 2)
    assert.match(short.report.warnings.at(-1), /不一致/)

    pull = { changed_files: 1 }
    produced.source.expectedFiles = 2
    produced.stats.files = 1
    const drift = await (await post(body)).json()
    assert.deepEqual([drift.status, drift.exitCode], ['incomplete', 2])
    assert.match(drift.report.warnings.at(-1), /初次读取 1.*CLI 复查 2.*实际补丁 1/)
  } finally {
    await close()
  }
})

test('CLI arguments use --pr and keep model, env and gh switch isolated', () => {
  const args = buildCliArgs('cli.ts', { mode: 'codex', repo: 'a/b', pr: 9, baseSha: BASE, headSha: HEAD, model: 'm1' })
  assert.deepEqual(args, ['cli.ts', 'codex', '--repo', 'a/b', '--pr', '9', '--expect-base', BASE, '--expect-head', HEAD, '--format', 'json', '--model', 'm1'])
  assert.throws(() => buildCliArgs('cli.ts', { mode: 'codex', repo: 'a/b', pr: -1, baseSha: BASE, headSha: HEAD }))

  const shell = { PATH: '/bin', HOME: '/home/u', OPENCR_GITHUB_TOKEN: 'ghp_secretsecretsecret', GH_TOKEN: 'x', GITHUB_TOKEN: 'y', OPENCR_API_KEY: 'k' }
  const api = buildChildEnv('codex', shell)
  assert.equal(api.OPENCR_GITHUB_CLIENT, undefined)
  assert.equal(api.OPENCR_GITHUB_TOKEN, 'ghp_secretsecretsecret')
  const gh = buildChildEnv('auto', { ...shell, OPENCR_GITHUB_CLIENT: 'gh' })
  assert.equal(gh.OPENCR_GITHUB_CLIENT, 'gh')
  assert.equal(gh.HOME, '/home/u')
  assert.equal(gh.OPENCR_GITHUB_TOKEN, undefined)
  assert.equal(gh.GH_TOKEN, undefined)
  assert.equal(gh.GITHUB_TOKEN, undefined)
  assert.equal(buildChildEnv('auto', { ...shell, OPENCR_GITHUB_CLIENT: 'evil' }).OPENCR_GITHUB_CLIENT, undefined)
})

test('gh client is an explicit server switch: fixed GET argv, public repos only, no browser control', async () => {
  const branch = '中'.repeat(45)
  const argv: string[][] = []
  let root: Record<string, unknown> = { full_name: 'ByteDance/deer-flow', private: false, visibility: 'public', default_branch: 'main' }
  const ghRun = async (args: string[]) => {
    argv.push(args)
    const endpoint = args.at(-1)!.replace(/^repos\/bytedance\//i, 'repos/ByteDance/')
    if (endpoint === 'repos/ByteDance/deer-flow') return JSON.stringify(root)
    if (endpoint.startsWith('repos/ByteDance/deer-flow/branches?')) return JSON.stringify([{ name: 'main', commit: { sha: BASE } }])
    if (endpoint === 'repos/ByteDance/deer-flow/commits/' + encodeURIComponent(branch)) return JSON.stringify({ sha: HEAD })
    if (endpoint === 'repos/ByteDance/deer-flow/pulls/7565') return JSON.stringify(rawPull())
    throw new Error('unexpected endpoint ' + endpoint)
  }
  assert.throws(() => createOpenCRWebServer({ env: { OPENCR_GITHUB_CLIENT: 'curl' } }), /api 或 gh/)
  const { baseUrl, post, close } = await start({
    env: { OPENCR_GITHUB_CLIENT: 'gh', OPENCR_GITHUB_TOKEN: 'ghp_secretsecretsecret', OPENCR_BASE_URL: 'http://127.0.0.1:1/v1', OPENCR_MODEL: 'm' },
    probeCodexBinary: () => false,
    fetchFn: async () => {
      throw new Error('gh mode must not use fetch')
    },
    ghRun,
    runReview: async () => ({ exitCode: 0, report: report() as unknown as ReviewReport })
  })
  try {
    const cfg = await (await fetch(baseUrl + '/api/config')).json()
    assert.deepEqual(cfg.github, { client: 'gh', tokenConfigured: false })

    const repo = await (await fetch(baseUrl + '/api/repo?repo=bytedance/deer-flow')).json()
    assert.equal(repo.repo, 'ByteDance/deer-flow')
    assert.deepEqual(repo.branches, [{ name: 'main', sha: BASE }])
    const pr = await (await fetch(baseUrl + '/api/pr?url=' + encodeURIComponent('https://github.com/bytedance/deer-flow/pull/7565/files'))).json()
    assert.equal(pr.head.fork, true)
    assert.equal((await post({ repo: 'bytedance/deer-flow', pr: 7565, baseSha: BASE, headSha: HEAD, mode: 'auto' })).status, 200)

    assert.deepEqual(await resolveBranchRef('ByteDance/deer-flow', branch, { client: 'gh', ghRun }), { name: branch, sha: HEAD })
    for (const bad of ['中'.repeat(256), 'bad\ud800', '\udc00']) assert.throws(() => validateBranchRef(bad))
    assert.ok(argv.length > 3)
    for (const args of argv) {
      assert.deepEqual(args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET'])
      assert.equal(args.length, 6)
      assert.match(args[5], /^repos\/bytedance\/deer-flow(?:\/|\?|$)/i)
    }
  } finally {
    await close()
  }

  // Private, internal and redirected/renamed repositories are refused.
  for (const bad of [{ private: true, visibility: 'private' }, { full_name: 'someone/else' }, { visibility: 'internal' }]) {
    root = { full_name: 'ByteDance/deer-flow', private: false, visibility: 'public', ...bad }
    const other = await start({ env: { OPENCR_GITHUB_CLIENT: 'gh' }, ghRun, fetchFn: async () => { throw new Error('no fetch') } })
    try {
      const res = await fetch(other.baseUrl + '/api/pr?url=' + encodeURIComponent('https://github.com/bytedance/deer-flow/pull/7565'))
      assert.equal(res.status, 403, JSON.stringify(bad))
      assert.equal((await fetch(other.baseUrl + '/api/repo?repo=bytedance/deer-flow')).status, 403, JSON.stringify(bad))
    } finally {
      await other.close()
    }
  }
  assert.equal(detectCapabilities({ repoRoot: '.', env: { OPENCR_GITHUB_TOKEN: 't' }, probeCodexBinary: () => false }).github.tokenConfigured, true)
})

test('gh mode re-confirms a public repo on every read: public to private stops the same running service at once', async () => {
  const calls: string[] = []
  let visibility: Record<string, unknown> = { private: false, visibility: 'public' }
  const ghRun = async (args: string[]) => {
    const endpoint = args.at(-1)!
    calls.push(endpoint)
    if (endpoint === 'repos/ByteDance/deer-flow') return JSON.stringify({ full_name: 'ByteDance/deer-flow', default_branch: 'main', ...visibility })
    if (endpoint.startsWith('repos/ByteDance/deer-flow/branches?')) return JSON.stringify([{ name: 'main', commit: { sha: BASE } }])
    if (endpoint.startsWith('repos/ByteDance/deer-flow/commits/')) return JSON.stringify({ sha: HEAD })
    if (endpoint === 'repos/ByteDance/deer-flow/pulls/7565') return JSON.stringify(rawPull())
    throw new Error('unexpected endpoint ' + endpoint)
  }
  const { baseUrl, close } = await start({ env: { OPENCR_GITHUB_CLIENT: 'gh' }, ghRun, fetchFn: async () => { throw new Error('no fetch') } })
  const get = (path: string) => fetch(baseUrl + path)
  const pullPath = '/api/pr?url=' + encodeURIComponent('https://github.com/ByteDance/deer-flow/pull/7565')
  const reads = ['/api/branches?repo=ByteDance/deer-flow&page=1', '/api/branch?repo=ByteDance/deer-flow&ref=main', pullPath, '/api/repo?repo=ByteDance/deer-flow']
  try {
    for (const path of reads) assert.equal((await get(path)).status, 200, path)
    for (const flip of [{ private: true, visibility: 'private' }, { private: false, visibility: 'internal' }]) {
      visibility = flip
      calls.length = 0
      for (const path of reads) {
        const res = await get(path)
        assert.equal(res.status, 403, path)
        assert.doesNotMatch(JSON.stringify(await res.json()), /ghp_|private/i)
      }
      // Only root checks reach gh: no branch, commit or PR metadata is read once the repository is not public.
      assert.ok(calls.length > 0 && calls.every(endpoint => endpoint === 'repos/ByteDance/deer-flow'), calls.join(','))
    }
    visibility = { private: false, visibility: 'public' }
    for (const path of reads) assert.equal((await get(path)).status, 200, path)

    // One /api/repo fetch shares a single root check with its first branch page: private means exactly one root read.
    const root = 'repos/ByteDance/deer-flow'
    visibility = { private: true, visibility: 'private' }
    calls.length = 0
    assert.equal((await get('/api/repo?repo=ByteDance/deer-flow')).status, 403)
    assert.deepEqual(calls, [root])
    visibility = { private: false, visibility: 'public' }
    calls.length = 0
    assert.equal((await get('/api/repo?repo=ByteDance/deer-flow')).status, 200)
    assert.equal(calls.filter(endpoint => endpoint === root).length, 1, calls.join(','))
    assert.ok(calls.some(endpoint => endpoint.startsWith(root + '/branches?')))
    // Nothing is carried over: the next fetch reads the root again.
    calls.length = 0
    await get('/api/repo?repo=ByteDance/deer-flow')
    assert.equal(calls.filter(endpoint => endpoint === root).length, 1)
  } finally {
    await close()
  }
})

test('local reports: real shape is accepted, tampered or hostile shapes are rejected', () => {
  const ok = validateReport(report())
  assert.ok(ok.ok)

  const clean = validateReport(report({ warnings: ['<b>x</b>\u202e'], status: 'incomplete' }))
  assert.ok(clean.ok && clean.report.warnings[0] === '<b>x</b>')

  const clone = () => JSON.parse(JSON.stringify(report()))
  const mutate = (fn: (r: any) => void) => {
    const r = clone()
    fn(r)
    return validateReport(r)
  }
  const rejected: Array<[string, (r: any) => void]> = [
    ['extra top key', r => (r.html = '<script>')],
    ['status mismatch', r => (r.status = 'no_findings')],
    ['claims complete but files missing', r => (r.stats.files = 6)],
    ['bad taskId', r => (r.taskId = 'x')],
    ['bad mode', r => (r.mode = 'shell')],
    ['bad repo', r => (r.source.repo = 'a/b/c')],
    ['non-github-looking repo', r => (r.source.repo = 'evil.example/x/y')],
    ['short sha', r => (r.source.head = 'abc')],
    ['uppercase sha', r => (r.source.base = BASE.toUpperCase())],
    ['pr without expectedFiles', r => delete r.source.expectedFiles],
    ['pr file count mismatch without warning', r => (r.source.expectedFiles = 4)],
    ['finding outside reviewed', r => (r.findings[0].file = 'other.py')],
    ['bad side', r => (r.findings[0].side = 'left')],
    ['zero line', r => (r.findings[0].line = 0)],
    ['float line', r => (r.findings[0].line = 1.5)],
    ['bad severity', r => (r.findings[0].severity = 'critical')],
    ['empty reason', r => (r.findings[0].reason = '  ')],
    ['extra finding key', r => (r.findings[0].href = 'javascript:alert(1)')],
    ['path traversal', r => (r.reviewed[0] = '../etc/passwd')],
    ['duplicate reviewed', r => (r.reviewed[1] = r.reviewed[0])],
    ['more reviewed than included', r => (r.stats.included = 4)],
    ['model looks like a command', r => (r.model = 'a b;rm')],
    ['complete report with patch files but zero patch bytes', r => (r.stats.patchBytes = 0)],
    ['patch bytes without any patch file', r => Object.assign(r, { status: 'incomplete', warnings: ['x 缺少文本补丁'], reviewed: [], findings: [] }, { stats: { ...r.stats, included: 0 } })],
    ['fewer patch bytes than patch files', r => (r.stats.patchBytes = 4)],
    ['lone high surrogate in path', r => ((r.reviewed[0] = 'a\ud800.py'), (r.findings[0].file = 'a\ud800.py'))],
    ['lone low surrogate in path', r => (r.reviewed[0] = 'x\udc00')]
  ]
  for (const [name, fn] of rejected) assert.equal(mutate(fn).ok, false, name)

  // Engine parity: an empty compare or the 300-file boundary can never look complete, but an honest incomplete report stays viewable.
  const files = (n: number) => Array.from({ length: n }, (_, i) => `src/f${i}.ts`)
  const empty = { status: 'no_findings', warnings: [], reviewed: [], findings: [], stats: { files: 0, additions: 0, deletions: 0, included: 0, patchBytes: 0 }, source: { ...report().source, expectedFiles: 0 } }
  assert.equal(validateReport(report(empty)).ok, false, 'complete report of zero files')
  assert.ok(validateReport(report({ ...empty, status: 'incomplete', warnings: ['未取得任何文件，无法审查'] })).ok, 'honest empty report')
  const boundary = { status: 'no_findings', warnings: [], reviewed: files(300), findings: [], stats: { files: 300, additions: 300, deletions: 0, included: 300, patchBytes: 9000 }, source: { ...report().source, expectedFiles: 300 } }
  assert.equal(validateReport(report(boundary)).ok, false, 'complete report at the 300-file boundary')
  assert.ok(validateReport(report({ ...boundary, status: 'incomplete', warnings: ['达到 GitHub compare 的 300 文件边界，可能遗漏文件'] })).ok, 'honest boundary report')
  assert.ok(validateReport(report({ status: 'incomplete', warnings: ['big.bin 缺少文本补丁'], stats: { files: 6, additions: 126, deletions: 3, included: 5, patchBytes: 7618 }, source: { ...report().source, expectedFiles: 6 } })).ok)
  assert.equal(validateReport(report({ status: 'incomplete', warnings: ['w'], stats: { files: 5, additions: 1, deletions: 0, included: 5, patchBytes: 0 } })).ok, false, 'incomplete with patch files but no patch bytes')

  // Paths are validated before link encoding, so a lone surrogate can never reach encodeURIComponent.
  assert.equal(blobUrl('a/b', HEAD, 'dir/\ud83d.ts', 1), null)
  assert.equal(blobUrl('a/b', HEAD, 'dir/\ude00.ts', 1), null)
  assert.equal(blobUrl('a/b', HEAD, 'dir/😀.ts', 2), `https://github.com/a/b/blob/${HEAD}/dir/%F0%9F%98%80.ts#L2`)
  assert.ok(validateReport(report({ reviewed: ['😀.ts', 'b.py', 'c.py', 'd.py', 'e.py'], findings: [] , status: 'no_findings' })).ok)

  const proto = JSON.parse('{"__proto__": {"x": 1}, "status": "no_findings"}')
  assert.equal(validateReport(proto).ok, false)
  for (const value of [null, [], 'x', 3]) assert.equal(validateReport(value).ok, false)
})

test('GitHub links: pinned SHA, new side only, never from untrusted URLs', () => {
  const source = { repo: 'bytedance/deer-flow', head: HEAD }
  const finding = { file: 'dir/b 1.py', side: 'new', line: 94 }
  assert.equal(findingUrl(source, finding), `https://github.com/bytedance/deer-flow/blob/${HEAD}/dir/b%201.py#L94`)
  assert.equal(findingUrl(source, finding, false), `https://github.com/bytedance/deer-flow/blob/${HEAD}/dir/b%201.py`)
  assert.equal(findingUrl(source, { ...finding, side: 'old' }), null)
  assert.equal(findingUrl({ ...source, head: 'main' }, finding), null)
  assert.equal(findingUrl({ ...source, repo: 'evil.example/a/b' }, finding), null)
  assert.equal(blobUrl('a/b', HEAD, '../x', 1), null)
  assert.equal(blobUrl('a/b', HEAD, 'a//b', 1), null)
  assert.equal(blobUrl('a/b', HEAD, 'x#y?z.py', 3), `https://github.com/a/b/blob/${HEAD}/x%23y%3Fz.py#L3`)
  assert.equal(pullUrl('a/b', 5), 'https://github.com/a/b/pull/5')
  assert.equal(pullUrl('a/b', 0), null)
})

test('front end is served with the shared module, never uses innerHTML and keeps rerun out of local reports', async () => {
  const dir = new URL('../public/', import.meta.url)
  for (const file of ['app.js', 'pr.js']) assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(readFileSync(new URL(file, dir), 'utf8')), file)
  const { baseUrl, close } = await start({ env: {}, probeCodexBinary: () => false })
  try {
    const js = await fetch(baseUrl + '/pr.js')
    assert.equal(js.status, 200)
    assert.match(js.headers.get('content-type') ?? '', /javascript/)
    assert.match(js.headers.get('content-security-policy') ?? '', /script-src 'self'/)
    const html = await (await fetch(baseUrl + '/')).text()
    assert.ok(html.includes('open-report-btn') && html.includes('settings-dialog'))
  } finally {
    await close()
  }
})

test('drift between the web check and the CLI fetch becomes a stale refresh prompt without a model result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opencr-stale-'))
  try {
    const cli = join(dir, 'cli.ts')
    writeFileSync(cli, `console.error(JSON.stringify({ status: 'error', message: ${JSON.stringify(STALE_PR_MESSAGE + '（提交或基准变化），请刷新')} })); process.exit(1)`)
    const params = { mode: 'auto', repo: 'a/b', pr: 7565, baseSha: BASE, headSha: HEAD } as const
    await assert.rejects(
      createCliRunner({ repoRoot: dir, cliPath: cli, env: { PATH: process.env.PATH } }).runReview(params),
      (e: unknown) => e instanceof ReviewExecutionError && e.statusCode === 409
    )
    let calls = 0
    const { post, close } = await start({
      env: { OPENCR_BASE_URL: 'http://127.0.0.1:1/v1', OPENCR_MODEL: 'm' },
      probeCodexBinary: () => false,
      fetchFn: async () => Response.json(rawPull()),
      runReview: async p => {
        calls += 1
        assert.deepEqual([p.pr, p.baseSha, p.headSha], [7565, BASE, HEAD])
        throw new ReviewExecutionError(STALE_PR_MESSAGE + '（提交或基准变化）', 409)
      }
    })
    try {
      const res = await post({ repo: 'bytedance/deer-flow', pr: 7565, baseSha: BASE, headSha: HEAD, mode: 'auto' })
      assert.equal(res.status, 409)
      assert.equal((await res.json()).status, 'stale')
      assert.equal(calls, 1)
    } finally {
      await close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
