import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenCRWebServer, assertLoopbackHost } from '../app.ts'
import {
  fetchRepoWithBranches,
  parseNextPageFromLink,
  parseRepoInput,
  preflightCompare,
  validateBranchRef
} from '../github.ts'
import { reviewModel } from '../../src/codex.ts'
import {
  buildChildEnv,
  buildCliArgs,
  createCliRunner,
  detectCapabilities,
  validateModelId
} from '../review.ts'

const SHA_BASE = '91f022f6712dfe6b53e3e31020a3f10f8fa27ea3'
const SHA_HEAD = '07ba5aeeb3d38194d75d3a06f9a9ab8f7ef2b929'
const SHA_OTHER = '1111111111111111111111111111111111111111'

async function startTestServer(options: Parameters<typeof createOpenCRWebServer>[0]) {
  const { server, killAll } = createOpenCRWebServer(options)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const close = async () => {
    killAll()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  return { baseUrl, port: addr.port, close }
}

test('repo URL, shorthand, branch validation and loopback guard', () => {
  assert.equal(parseRepoInput('https://github.com/u7-u7/next-chapter'), 'u7-u7/next-chapter')
  assert.equal(parseRepoInput('https://github.com/u7-u7/next-chapter/'), 'u7-u7/next-chapter')
  assert.equal(parseRepoInput('https://github.com/u7-u7/next-chapter.git'), 'u7-u7/next-chapter')
  assert.equal(parseRepoInput('u7-u7/next-chapter'), 'u7-u7/next-chapter')

  for (const bad of [
    '',
    'http://github.com/u7-u7/next-chapter',
    'https://evil.example/u7-u7/next-chapter',
    'https://user:pass@github.com/u7-u7/next-chapter',
    'https://github.com/u7-u7/next-chapter/issues',
    'https://github.com/u7-u7/next-chapter?tab=readme',
    '../etc/passwd',
    'u7-u7/..',
    'u7-u7/next chapter'
  ]) {
    assert.throws(() => parseRepoInput(bad))
  }

  assert.equal(validateBranchRef('opencr/demo-head-07ba5ae'), 'opencr/demo-head-07ba5ae')
  assert.equal(validateBranchRef('feature/a/b_1.2'), 'feature/a/b_1.2')
  for (const badRef of ['', '../main', '-flag', 'a..b', 'a//b', '/leading', 'trailing/', 'bad space', 'bad@{1}']) {
    assert.throws(() => validateBranchRef(badRef))
  }

  assert.equal(assertLoopbackHost('127.0.0.1'), '127.0.0.1')
  assert.equal(assertLoopbackHost('localhost'), 'localhost')
  assert.equal(assertLoopbackHost('::1'), '::1')
  assert.throws(() => assertLoopbackHost('0.0.0.0'))
  assert.throws(() => assertLoopbackHost('192.168.1.20'))
})

test('branch pagination follows fixed GitHub origin only and supports slash refs', async () => {
  assert.equal(
    parseNextPageFromLink('<https://api.github.com/repos/a/b/branches?per_page=100&page=2>; rel="next"', 1),
    2
  )
  assert.equal(
    parseNextPageFromLink('<https://evil.example/repos/a/b/branches?page=2>; rel="next"', 1),
    null
  )

  const seenUrls: string[] = []
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    seenUrls.push(url)
    assert.equal(init?.redirect, 'error')
    if (url === 'https://api.github.com/repos/u7-u7/next-chapter') {
      return Response.json({ full_name: 'u7-u7/next-chapter', default_branch: 'main', private: false })
    }
    if (url === 'https://api.github.com/repos/u7-u7/next-chapter/branches?per_page=100&page=1') {
      return new Response(
        JSON.stringify([
          { name: 'opencr/demo-base-91f022f', commit: { sha: SHA_BASE } },
          { name: 'main', commit: { sha: SHA_HEAD } }
        ]),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            link: '<https://api.github.com/repos/u7-u7/next-chapter/branches?per_page=100&page=2>; rel="next"'
          }
        }
      )
    }
    if (url === 'https://api.github.com/repos/u7-u7/next-chapter/branches?per_page=100&page=2') {
      return Response.json([{ name: 'opencr/demo-head-07ba5ae', commit: { sha: SHA_HEAD } }])
    }
    throw new Error('unexpected url: ' + url)
  }

  const info = await fetchRepoWithBranches('https://github.com/u7-u7/next-chapter', { fetchFn: mockFetch })
  assert.equal(info.repo, 'u7-u7/next-chapter')
  assert.equal(info.defaultBranch, 'main')
  assert.equal(info.pagination.loadedPages, 2)
  assert.equal(info.pagination.hasMore, false)
  assert.deepEqual(
    info.branches.map(b => b.name),
    ['main', 'opencr/demo-base-91f022f', 'opencr/demo-head-07ba5ae']
  )
  assert.ok(seenUrls.every(u => u.startsWith('https://api.github.com/repos/u7-u7/next-chapter')))
})

test('preflight stops same-commit and empty-diff comparisons before model invocation', async () => {
  const sameCommitFetch: typeof fetch = async input => {
    const url = String(input)
    if (url.includes('/commits/')) return Response.json({ sha: SHA_HEAD })
    throw new Error('compare should not be called when SHAs are identical')
  }
  const sameRes = await preflightCompare('u7-u7/next-chapter', 'main', 'opencr/demo-head-07ba5ae', {
    fetchFn: sameCommitFetch
  })
  assert.equal(sameRes.runnable, false)
  assert.equal(sameRes.reason, 'same_commit')

  const noDiffFetch: typeof fetch = async input => {
    const url = String(input)
    if (url.endsWith('/commits/' + encodeURIComponent('opencr/demo-base-91f022f'))) {
      return Response.json({ sha: SHA_BASE })
    }
    if (url.endsWith('/commits/' + encodeURIComponent('opencr/demo-head-07ba5ae'))) {
      return Response.json({ sha: SHA_OTHER })
    }
    if (url.endsWith(`/compare/${SHA_BASE}...${SHA_OTHER}`)) {
      return Response.json({
        base_commit: { sha: SHA_BASE },
        merge_base_commit: { sha: SHA_OTHER },
        total_commits: 0,
        files: []
      })
    }
    throw new Error('unexpected url: ' + url)
  }
  const noDiffRes = await preflightCompare('u7-u7/next-chapter', 'opencr/demo-base-91f022f', 'opencr/demo-head-07ba5ae', {
    fetchFn: noDiffFetch
  })
  assert.equal(noDiffRes.runnable, false)
  assert.equal(noDiffRes.reason, 'no_diff')
})

test('child CLI runner handles exit 0, exit 2 incomplete, exit 1 sanitization, timeout, and env isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opencr-web-test-'))
  try {
    const fakeCli = join(dir, 'fake-cli.ts')
    writeFileSync(
      fakeCli,
      `
const args = process.argv.slice(2);
const mode = args[0];
// Same precedence as the real CLI: --model, then the mode's env default, then the built-in codex default.
const model = args.includes('--model') ? args[args.indexOf('--model') + 1]
  : (mode === 'codex' ? process.env.OPENCR_CODEX_MODEL ?? ${JSON.stringify(reviewModel)} : process.env.OPENCR_MODEL);
const base = args[args.indexOf('--base') + 1];
const head = args[args.indexOf('--head') + 1];
if (args.includes('--focus') && args[args.indexOf('--focus') + 1] === 'sleep') {
  setTimeout(() => {}, 5000);
} else if (args.includes('--focus') && args[args.indexOf('--focus') + 1] === 'fail-secret') {
  console.error(JSON.stringify({ status: 'error', message: 'leaked ghp_1234567890abcdef' }));
  process.exit(1);
} else if (args.includes('--focus') && args[args.indexOf('--focus') + 1] === 'fail-safe') {
  console.error(JSON.stringify({ status: 'error', message: '模型输出截断，请重试' }));
  process.exit(1);
} else if (args.includes('--focus') && args[args.indexOf('--focus') + 1] === 'incomplete') {
  console.log(JSON.stringify({
    status: 'incomplete',
    taskId: 't2',
    mode,
    model,
    source: { repo: 'u7-u7/next-chapter', base, head, mergeBase: base, commits: 1 },
    focus: 'incomplete',
    stats: { files: 2, additions: 10, deletions: 2, included: 1, patchBytes: 500 },
    reviewed: ['a.ts'],
    warnings: ['b.bin 缺少文本补丁'],
    findings: [{
      file: 'a.ts', side: 'new', line: 5, severity: 'medium',
      reason: '缺少空值判断', impact: '可能抛异常', suggestion: '增加判空'
    }]
  }));
  process.exit(2);
} else {
  // Verify codex child does not receive API key
  if (mode === 'codex' && process.env.OPENCR_API_KEY) {
    console.error(JSON.stringify({ status: 'error', message: 'API key leaked into codex env' }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    status: 'no_findings',
    taskId: 't0',
    mode,
    model,
    source: { repo: 'u7-u7/next-chapter', base, head, mergeBase: base, commits: 1 },
    focus: '默认',
    stats: { files: 1, additions: 3, deletions: 0, included: 1, patchBytes: 120 },
    reviewed: ['a.ts'],
    warnings: [],
    findings: []
  }));
}
`,
      'utf8'
    )

    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      OPENCR_API_KEY: 'sk-secret-do-not-leak',
      OPENCR_BASE_URL: 'http://127.0.0.1:1234/v1',
      OPENCR_MODEL: 'local-model'
    }

    assert.equal(buildChildEnv('codex', env).OPENCR_API_KEY, undefined)
    assert.equal(buildChildEnv('auto', env).OPENCR_API_KEY, 'sk-secret-do-not-leak')
    assert.deepEqual(
      buildCliArgs(fakeCli, { mode: 'codex', repo: 'u7-u7/next-chapter', baseSha: SHA_BASE, headSha: SHA_HEAD }),
      [fakeCli, 'codex', '--repo', 'u7-u7/next-chapter', '--base', SHA_BASE, '--head', SHA_HEAD, '--format', 'json']
    )

    // Generous timeout for normal runs (a loaded machine can take over 500 ms just to start node); only the sleep case needs a short one.
    const runner = createCliRunner({ repoRoot: dir, cliPath: fakeCli, env, timeoutMs: 20_000 })
    const quickRunner = createCliRunner({ repoRoot: dir, cliPath: fakeCli, env, timeoutMs: 500 })

    const okRes = await runner.runReview({
      mode: 'codex',
      repo: 'u7-u7/next-chapter',
      baseSha: SHA_BASE,
      headSha: SHA_HEAD
    })
    assert.equal(okRes.exitCode, 0)
    assert.equal(okRes.report.status, 'no_findings')

    const incRes = await runner.runReview({
      mode: 'auto',
      repo: 'u7-u7/next-chapter',
      baseSha: SHA_BASE,
      headSha: SHA_HEAD,
      focus: 'incomplete'
    })
    assert.equal(incRes.exitCode, 2)
    assert.equal(incRes.report.status, 'incomplete')
    assert.equal(incRes.report.warnings[0], 'b.bin 缺少文本补丁')
    assert.equal(incRes.report.findings.length, 1)

    await assert.rejects(
      runner.runReview({ mode: 'auto', repo: 'u7-u7/next-chapter', baseSha: SHA_BASE, headSha: SHA_HEAD, focus: 'fail-safe' }),
      /模型输出截断，请重试/
    )

    await assert.rejects(
      runner.runReview({ mode: 'auto', repo: 'u7-u7/next-chapter', baseSha: SHA_BASE, headSha: SHA_HEAD, focus: 'fail-secret' }),
      err => err instanceof Error && !err.message.includes('ghp_')
    )

    await assert.rejects(
      quickRunner.runReview({ mode: 'auto', repo: 'u7-u7/next-chapter', baseSha: SHA_BASE, headSha: SHA_HEAD, focus: 'sleep' }),
      /超时/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP security: Host, Origin, Sec-Fetch-Site, CSP, body limit, undeclared keys, concurrency and no-diff guard', async () => {
  let reviewCalls = 0
  let reviewEntered = false
  let releasePending = () => {}
  const pendingPromise = new Promise<void>(resolve => {
    releasePending = resolve
  })

  const mockFetch: typeof fetch = async input => {
    const url = String(input)
    if (url.endsWith('/commits/' + encodeURIComponent('opencr/demo-base-91f022f'))) {
      return Response.json({ sha: SHA_BASE })
    }
    if (url.endsWith('/commits/' + encodeURIComponent('opencr/demo-head-07ba5ae'))) {
      return Response.json({ sha: SHA_HEAD })
    }
    if (url.endsWith(`/compare/${SHA_BASE}...${SHA_HEAD}`)) {
      return Response.json({
        base_commit: { sha: SHA_BASE },
        merge_base_commit: { sha: SHA_BASE },
        total_commits: 1,
        files: [{ filename: 'a.ts' }]
      })
    }
    throw new Error('unexpected url: ' + url)
  }

  const { baseUrl, port, close } = await startTestServer({
    env: {
      OPENCR_BASE_URL: 'http://127.0.0.1:1234/v1',
      OPENCR_MODEL: 'local-model',
      OPENCR_API_KEY: 'secret-key-should-never-appear'
    },
    probeCodexBinary: () => false,
    fetchFn: mockFetch,
    maxConcurrent: 1,
    maxBodyBytes: 512,
    runReview: async params => {
      reviewCalls += 1
      reviewEntered = true
      assert.equal(params.baseSha, SHA_BASE)
      assert.equal(params.headSha, SHA_HEAD)
      await pendingPromise
      return {
        exitCode: 0,
        report: {
          status: 'no_findings',
          taskId: 'abc',
          mode: 'automatic',
          model: 'local-model',
          source: { repo: params.repo, base: params.baseSha, head: params.headSha, mergeBase: params.baseSha, commits: 1 },
          focus: '默认',
          stats: { files: 1, additions: 1, deletions: 0, included: 1, patchBytes: 40 },
          reviewed: ['a.ts'],
          warnings: [],
          findings: []
        }
      }
    }
  })

  try {
    // Static page has strict CSP and does not leak secrets
    const home = await fetch(baseUrl + '/')
    assert.equal(home.status, 200)
    assert.match(home.headers.get('content-security-policy') ?? '', /default-src 'none'/)
    assert.equal(home.headers.get('x-frame-options'), 'DENY')

    // Config never leaks API key / URL
    const cfgRes = await fetch(baseUrl + '/api/config')
    const cfgText = await cfgRes.text()
    assert.equal(cfgRes.status, 200)
    assert.ok(!cfgText.includes('secret-key-should-never-appear'))
    assert.ok(!cfgText.includes('127.0.0.1:1234'))
    const cfg = JSON.parse(cfgText)
    assert.equal(cfg.defaultMode, 'auto')
    assert.equal(cfg.modes.auto.available, true)

    // Invalid Host header (DNS rebinding) rejected with 403
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, path: '/api/config', headers: { Host: `evil.example:${port}` } },
        res => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(badHostStatus, 403)

    // Cross-origin POST rejected with 403
    const badOrigin = await fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ repo: 'u7-u7/next-chapter', base: 'main', head: 'dev', mode: 'auto' })
    })
    assert.equal(badOrigin.status, 403)

    // Missing Origin on POST rejected with 403
    const missingOrigin = await fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: 'u7-u7/next-chapter', base: 'main', head: 'dev', mode: 'auto' })
    })
    assert.equal(missingOrigin.status, 403)

    // Extra browser-supplied secret / endpoint parameters rejected with 400
    const extraField = await fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        repo: 'u7-u7/next-chapter',
        base: 'main',
        head: 'dev',
        mode: 'auto',
        apiKey: 'should-reject'
      })
    })
    assert.equal(extraField.status, 400)

    // Oversized body rejected with 413
    const oversized = await fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ repo: 'u7-u7/next-chapter', base: 'a', head: 'b', focus: 'x'.repeat(600) })
    })
    assert.equal(oversized.status, 413)

    // Same branch immediately returns no_diff without calling model
    const sameBranch = await fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ repo: 'u7-u7/next-chapter', base: 'main', head: 'main', mode: 'auto' })
    })
    assert.equal(sameBranch.status, 200)
    assert.equal((await sameBranch.json()).status, 'no_diff')
    assert.equal(reviewCalls, 0)

    // Concurrency limit returns 429 when maxConcurrent=1
    const firstPromise = fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        repo: 'u7-u7/next-chapter',
        base: 'opencr/demo-base-91f022f',
        head: 'opencr/demo-head-07ba5ae',
        mode: 'auto'
      })
    })
    // Wait until first request reaches runReview
    while (!reviewEntered) await new Promise(r => setTimeout(r, 10))

    const second = await fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        repo: 'u7-u7/next-chapter',
        base: 'opencr/demo-base-91f022f',
        head: 'opencr/demo-head-07ba5ae',
        mode: 'auto'
      })
    })
    assert.equal(second.status, 429)

    releasePending()
    const first = await firstPromise
    assert.equal(first.status, 200)
    assert.equal((await first.json()).status, 'no_findings')
    assert.equal(reviewCalls, 1)
  } finally {
    await close()
  }
})

test('detectCapabilities prefers codex when ready and falls back to auto otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'opencr-cap-'))
  try {
    const cli = join(dir, 'cli.ts')
    writeFileSync(cli, "const cmds = ['codex', 'auto'];", 'utf8')
    const both = detectCapabilities({
      repoRoot: dir,
      cliPath: cli,
      env: { OPENCR_BASE_URL: 'http://127.0.0.1:1234/v1', OPENCR_MODEL: 'm' },
      probeCodexBinary: () => true
    })
    assert.equal(both.defaultMode, 'codex')
    assert.equal(both.modes.codex.available, true)
    assert.equal(both.modes.auto.available, true)

    const autoOnly = detectCapabilities({
      repoRoot: dir,
      cliPath: cli,
      env: { OPENCR_BASE_URL: 'http://127.0.0.1:1234/v1', OPENCR_MODEL: 'm' },
      probeCodexBinary: () => false
    })
    assert.equal(autoOnly.defaultMode, 'auto')
    assert.equal(autoOnly.modes.codex.available, false)
    assert.equal(autoOnly.modes.auto.available, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('model ids are validated per mode, never accept keys, and default models follow server env', () => {
  assert.equal(validateModelId(undefined, 'codex'), undefined)
  assert.equal(validateModelId('  ', 'auto'), undefined)
  assert.equal(validateModelId(' gpt-6.3-astra ', 'codex'), 'gpt-6.3-astra')
  assert.equal(validateModelId('vendor/model-name:v1.2', 'auto'), 'vendor/model-name:v1.2')
  assert.equal(validateModelId('skywork-large', 'auto'), 'skywork-large')

  assert.throws(() => validateModelId('vendor/model', 'codex'))
  for (const bad of [
    'x'.repeat(129),
    '-flag',
    'a b',
    'a..b',
    'vendor//model',
    'name;rm -rf',
    '--model',
    'sk-1234567890abcdefghij',
    'ghp_1234567890abcdefghij',
    'Bearer abcdef1234567890',
    'A'.repeat(48)
  ]) {
    assert.throws(() => validateModelId(bad, 'auto'), bad)
  }
  assert.throws(() => validateModelId(42, 'auto'))

  const args = buildCliArgs('cli.ts', {
    mode: 'auto',
    repo: 'u7-u7/next-chapter',
    baseSha: SHA_BASE,
    headSha: SHA_HEAD,
    model: 'vendor/model:v1'
  })
  assert.equal(args[args.indexOf('--model') + 1], 'vendor/model:v1')
  assert.throws(() =>
    buildCliArgs('cli.ts', { mode: 'codex', repo: 'a/b', baseSha: SHA_BASE, headSha: SHA_HEAD, model: 'a/b' })
  )

  assert.equal(buildChildEnv('codex', { PATH: '/bin', OPENCR_CODEX_MODEL: 'my-codex', OPENCR_MODEL: 'api-m' }).OPENCR_CODEX_MODEL, 'my-codex')
  assert.equal(buildChildEnv('auto', { PATH: '/bin', OPENCR_CODEX_MODEL: 'my-codex' }).OPENCR_CODEX_MODEL, undefined)

  const dir = mkdtempSync(join(tmpdir(), 'opencr-model-cap-'))
  try {
    const cli = join(dir, 'cli.ts')
    writeFileSync(cli, "const cmds = ['codex', 'auto'];", 'utf8')
    const base = { repoRoot: dir, cliPath: cli, probeCodexBinary: () => true }
    const withDefaults = detectCapabilities({ ...base, env: { OPENCR_BASE_URL: 'http://127.0.0.1:1/v1', OPENCR_MODEL: 'api-default' } })
    assert.equal(withDefaults.modes.codex.defaultModel, reviewModel)
    assert.equal(withDefaults.modes.auto.defaultModel, 'api-default')

    const custom = detectCapabilities({ ...base, env: { OPENCR_CODEX_MODEL: 'my-codex' } })
    assert.equal(custom.modes.codex.defaultModel, 'my-codex')
    assert.equal(custom.modes.auto.defaultModel, null)

    const secretLike = detectCapabilities({ ...base, env: { OPENCR_MODEL: 'sk-1234567890abcdefghij', OPENCR_BASE_URL: 'http://127.0.0.1:1/v1' } })
    assert.equal(secretLike.modes.auto.defaultModel, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('misconfigured default models are blocked: display, execution and report always name the same valid model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opencr-model-env-'))
  try {
    const cli = join(dir, 'cli.ts')
    const started = join(dir, 'started')
    const override = join(dir, 'reported-model')
    writeFileSync(
      cli,
      `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(started)}, 'yes')
const args = process.argv.slice(2)
const mode = args[0]
const flag = args.includes('--model') ? args[args.indexOf('--model') + 1] : undefined
const fromEnv = mode === 'codex' ? process.env.OPENCR_CODEX_MODEL : process.env.OPENCR_MODEL
const reported = existsSync(${JSON.stringify(override)}) ? readFileSync(${JSON.stringify(override)}, 'utf8') : flag ?? fromEnv ?? ${JSON.stringify(reviewModel)}
console.log(JSON.stringify({
  status: 'no_findings', taskId: 't', mode, model: reported,
  source: { repo: 'a/b', base: ${JSON.stringify(SHA_BASE)}, head: ${JSON.stringify(SHA_HEAD)}, mergeBase: ${JSON.stringify(SHA_BASE)}, commits: 1 },
  focus: 'f', stats: { files: 1, additions: 1, deletions: 0, included: 1, patchBytes: 5 }, reviewed: ['a.ts'], warnings: [], findings: []
}))
`,
      'utf8'
    )
    const api = 'http://127.0.0.1:1234/v1'
    const bad = [
      'sk-1234567890abcdefghij', // key-shaped
      'x'.repeat(129), // too long
      'bad model', // whitespace
      'a//b', // API mode shape rejected
      'é-model' // non-ASCII
    ]
    const base = { repoRoot: dir, cliPath: cli, probeCodexBinary: () => true }
    for (const value of bad) {
      const auto = detectCapabilities({ ...base, env: { OPENCR_BASE_URL: api, OPENCR_MODEL: value } })
      assert.equal(auto.modes.auto.available, false, value)
      assert.equal(auto.modes.auto.defaultModel, null, value)
      assert.ok(!JSON.stringify(auto).includes(value), 'never echoes the configured value: ' + value)
      assert.match(auto.modes.auto.detail, /不是有效的模型名/)
      assert.equal(auto.defaultMode, 'codex')

      const codexValue = value === 'a//b' ? 'a/b' : value
      const codex = detectCapabilities({ ...base, env: { OPENCR_CODEX_MODEL: codexValue, OPENCR_BASE_URL: api, OPENCR_MODEL: 'good-model' } })
      assert.equal(codex.modes.codex.available, false, codexValue)
      assert.equal(codex.modes.codex.defaultModel, null)
      assert.ok(!JSON.stringify(codex).includes(codexValue))
      assert.equal(codex.defaultMode, 'auto', 'falls back to a correctly configured mode')
      assert.equal(buildChildEnv('codex', { PATH: '/bin', OPENCR_CODEX_MODEL: codexValue }).OPENCR_CODEX_MODEL, undefined)
      assert.equal(buildChildEnv('auto', { PATH: '/bin', OPENCR_MODEL: value }).OPENCR_MODEL, undefined)
    }
    // Valid values are shown and passed exactly as they will run: trimmed, never truncated.
    const long = 'vendor/model-'.repeat(10).slice(0, 128)
    assert.equal(detectCapabilities({ ...base, env: { OPENCR_BASE_URL: api, OPENCR_MODEL: '  ' + long + ' ' } }).modes.auto.defaultModel, long)
    assert.equal(buildChildEnv('auto', { PATH: '/bin', OPENCR_MODEL: ' local-model ' }).OPENCR_MODEL, 'local-model')

    const params = { repo: 'a/b', baseSha: SHA_BASE, headSha: SHA_HEAD } as const
    const runner = (env: NodeJS.ProcessEnv) => createCliRunner({ repoRoot: dir, cliPath: cli, env: { PATH: process.env.PATH, ...env }, timeoutMs: 5000 })

    // A bad default with no explicit model never starts the CLI.
    await assert.rejects(
      runner({ OPENCR_MODEL: 'sk-1234567890abcdefghij', OPENCR_BASE_URL: api }).runReview({ ...params, mode: 'auto' }),
      (e: unknown) => e instanceof Error && (e as { statusCode?: number }).statusCode === 400 && !e.message.includes('sk-')
    )
    assert.equal(existsSync(started), false)

    // An explicit valid model wins and the bad default never reaches the child; the report carries that same model.
    const explicit = await runner({ OPENCR_MODEL: 'bad model', OPENCR_BASE_URL: api }).runReview({ ...params, mode: 'auto', model: 'vendor/ok:1' })
    assert.equal(explicit.report.model, 'vendor/ok:1')

    // Defaults report themselves untruncated, including the codex built-in.
    assert.equal((await runner({ OPENCR_MODEL: ' ' + long + ' ', OPENCR_BASE_URL: api }).runReview({ ...params, mode: 'auto' })).report.model, long)
    assert.equal((await runner({}).runReview({ ...params, mode: 'codex' })).report.model, reviewModel)
    assert.equal((await runner({ OPENCR_CODEX_MODEL: 'my-codex' }).runReview({ ...params, mode: 'codex' })).report.model, 'my-codex')

    // A report naming anything else (different model, key-shaped, overlong, malformed) is rejected, never shown.
    for (const reported of ['other-model', 'sk-1234567890abcdefghij', 'x'.repeat(129), 'bad model', '']) {
      writeFileSync(override, reported)
      await assert.rejects(
        runner({ OPENCR_MODEL: 'local-model', OPENCR_BASE_URL: api }).runReview({ ...params, mode: 'auto' }),
        (e: unknown) => e instanceof Error && !e.message.includes(reported || '\0'),
        reported
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('review API refuses to start a mode whose default model is misconfigured', async () => {
  let calls = 0
  const { baseUrl, close } = await startTestServer({
    env: { OPENCR_BASE_URL: 'http://127.0.0.1:1234/v1', OPENCR_MODEL: 'sk-1234567890abcdefghij' },
    probeCodexBinary: () => false,
    fetchFn: async () => Response.json({ sha: SHA_BASE }),
    runReview: async () => {
      calls += 1
      throw new Error('must not run')
    }
  })
  try {
    const cfg = await (await fetch(baseUrl + '/api/config')).json()
    assert.equal(cfg.modes.auto.available, false)
    assert.equal(cfg.modes.auto.defaultModel, null)
    assert.ok(!JSON.stringify(cfg).includes('sk-1234567890'))
    const res = await fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ repo: 'u7-u7/next-chapter', base: 'main', head: 'dev', mode: 'auto' })
    })
    assert.equal(res.status, 400)
    assert.ok(!JSON.stringify(await res.json()).includes('sk-1234567890'))
    assert.equal(calls, 0)
  } finally {
    await close()
  }
})

test('review API forwards the validated model id only and rejects keys or malformed values', async () => {
  const seenModels: Array<string | undefined> = []
  const mockFetch: typeof fetch = async input => {
    const url = String(input)
    if (url.endsWith('/commits/' + encodeURIComponent('opencr/demo-base-91f022f'))) return Response.json({ sha: SHA_BASE })
    if (url.endsWith('/commits/' + encodeURIComponent('opencr/demo-head-07ba5ae'))) return Response.json({ sha: SHA_HEAD })
    if (url.endsWith(`/compare/${SHA_BASE}...${SHA_HEAD}`)) {
      return Response.json({
        base_commit: { sha: SHA_BASE },
        merge_base_commit: { sha: SHA_BASE },
        total_commits: 1,
        files: [{ filename: 'a.ts' }]
      })
    }
    throw new Error('unexpected url: ' + url)
  }

  const { baseUrl, close } = await startTestServer({
    env: { OPENCR_BASE_URL: 'http://127.0.0.1:1234/v1', OPENCR_MODEL: 'local-model' },
    probeCodexBinary: () => false,
    fetchFn: mockFetch,
    runReview: async params => {
      seenModels.push(params.model)
      return {
        exitCode: 0,
        report: {
          status: 'no_findings',
          taskId: 't',
          mode: 'automatic',
          model: params.model ?? 'local-model',
          source: { repo: params.repo, base: params.baseSha, head: params.headSha, mergeBase: params.baseSha, commits: 1 },
          focus: '默认',
          stats: { files: 1, additions: 1, deletions: 0, included: 1, patchBytes: 10 },
          reviewed: ['a.ts'],
          warnings: [],
          findings: []
        }
      }
    }
  })

  const post = (body: Record<string, unknown>) =>
    fetch(baseUrl + '/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        repo: 'u7-u7/next-chapter',
        base: 'opencr/demo-base-91f022f',
        head: 'opencr/demo-head-07ba5ae',
        mode: 'auto',
        ...body
      })
    })

  try {
    const cfg = await (await fetch(baseUrl + '/api/config')).json()
    assert.equal(cfg.modes.auto.defaultModel, 'local-model')
    assert.equal(cfg.limits.maxModelIdLength, 128)

    const home = await (await fetch(baseUrl + '/')).text()
    assert.ok(home.includes('settings-dialog'))
    assert.ok(!home.includes('focus-input') && !home.includes('budget-input'))

    assert.equal((await post({})).status, 200)
    assert.equal((await post({ model: '' })).status, 200)
    assert.equal((await post({ model: 'vendor/model-name:v2' })).status, 200)
    assert.deepEqual(seenModels, [undefined, undefined, 'vendor/model-name:v2'])

    for (const model of ['sk-1234567890abcdefghij', 'bad model', 'x'.repeat(129), 7, 'a//b']) {
      const res = await post({ model })
      assert.equal(res.status, 400, String(model))
    }
    assert.equal((await post({ apiKey: 'nope', model: 'ok-model' })).status, 400)
    assert.equal((await post({ baseUrl: 'http://evil.example' })).status, 400)
    assert.equal(seenModels.length, 3)
  } finally {
    await close()
  }
})
