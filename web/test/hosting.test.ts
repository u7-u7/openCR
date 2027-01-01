import assert from 'node:assert/strict'
import { createHash, createHmac, generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createOpenCRWebServer } from '../app.ts'
import { reviewQueue } from '../review-queue.ts'
import { configuration, githubApp } from '../github-app.ts'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

test('托管默认关闭，手动接口可用', async t => {
  let calls = 0
  const { server } = createOpenCRWebServer({ env: {}, probeCodexBinary: () => false,
    fetchFn: async () => { calls++; throw new Error() } })
  t.after(() => { server.close() })
  const origin = await listen(server)
  assert.equal((await fetch(origin + '/api/config')).status, 200)
  assert.equal((await (await fetch(origin + '/api/github/status')).json()).configured, false)
  assert.equal((await fetch(origin + '/api/github/login', { method: 'POST', headers: { origin } })).status, 503)
  assert.equal(calls, 0)
})

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const repo = { id: 12, full_name: 'demo/lib', private: false, visibility: 'public', permissions: { admin: true } }
const base = 'a'.repeat(40), head = 'b'.repeat(40)
const pull = { number: 3, draft: false, state: 'open', changed_files: 1, commits: 1, base: { sha: base, repo }, head: { sha: head } }
const event = { action: 'opened', repository: repo, installation: { id: 7 }, number: 3, pull_request: pull }

for (const mode of ['api', 'codex']) test('GitHub 托管全流程 ' + mode, { timeout: 25_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'opencr-managed-'))
  const file = join(dir, 'queue.json')
  const snapshot = () => JSON.parse(readFileSync(file, 'utf8'))
  let origin = '', challenge = '', owner = 99, models = 0, current = head, mailOK = false
  const mails: string[] = []
  let hold: (() => Promise<void>) | undefined
  const env: NodeJS.ProcessEnv = {
    OPENCR_APP_ID: '11', OPENCR_OWNER_ID: '42', OPENCR_APP_CLIENT_ID: 'client', OPENCR_APP_CLIENT_SECRET: 'secret-app',
    OPENCR_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    OPENCR_WEBHOOK_SECRET: 'x'.repeat(40), OPENCR_STATE_DIR: dir, OPENCR_HOSTING_MODE: mode, OPENCR_DAILY_LIMIT: '1',
    OPENCR_API_KEY: 'secret-model', OPENCR_RESEND_KEY: 'secret-mail', OPENCR_MAIL_FROM: 'a@example.invalid',
    OPENCR_MAIL_TO: 'b@example.invalid', PATH: dir, HOME: dir, CODEX_HOME: dir
  }
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}')
  writeFileSync(join(dir, 'codex'), '#!' + process.execPath + '\n' + `
    const fs = require('node:fs')
    const task = JSON.parse(fs.readFileSync(0, 'utf8'))
    if (Object.keys(process.env).some(k => k.startsWith('OPENCR_')) || !process.argv.includes('--no-subagents') ||
      !process.argv.includes('read-only') || !process.argv.includes('--ignore-user-config')) process.exit(1)
    fs.appendFileSync(process.env.HOME + '/calls', '1')
    const text = JSON.stringify({ taskId: task.taskId, reviewed: [], findings: [] })
    for (const type of ['thread.started','turn.started','item.completed','turn.completed']) {
      const item = { type:'agent_message', phase:'final_answer', text }
      console.log(JSON.stringify({type, item}))
    }
  `, { mode: 0o700 })
  const mock = createServer(async (req, res) => {
    const path = req.url!
    const chunks = []
    for await (const part of req) chunks.push(part)
    const raw = Buffer.concat(chunks).toString()
    const body = JSON.parse(raw || '{}')
    const send = (v: unknown) => res.end(JSON.stringify(v))
    if (path === '/chat/completions') {
      models++
      assert.equal(mode, 'api')
      assert.equal(req.headers.authorization, 'Bearer secret-model')
      assert.doesNotMatch(raw, /secret-|user-token|installation-token/)
      assert(!body.tools)
      const task = JSON.parse(body.messages[1].content)
      const content = JSON.stringify({ taskId: task.taskId, reviewed: ['a.ts'], findings: [
        { file: 'a.ts', side: 'new', line: 1, severity: 'high', reason: 'risk', impact: 'bad', suggestion: 'fix' }
      ] })
      return send({ choices: [{ finish_reason: 'stop', message: { content } }] })
    }
    if (path === '/emails') {
      assert.equal(snapshot().history[0].mail, 'pending')
      assert.equal(req.headers.authorization, 'Bearer secret-mail')
      assert.deepEqual(body.to, ['b@example.invalid'])
      assert.doesNotMatch(raw, /untrusted|risk|secret-|token/)
      mails.push(String(req.headers['idempotency-key']))
      if (!mailOK) res.statusCode = 503
      return send({ id: 'fake' })
    }
    if (path === '/login/oauth/access_token') {
      assert.equal(body.redirect_uri, origin + '/api/github/callback')
      assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), challenge)
      return send({ access_token: 'user-token' })
    }
    if (path.startsWith('/user')) {
      assert.equal(req.headers.authorization, 'Bearer user-token')
      if (path === '/user') return send({ id: owner, login: 'owner' })
      if (path.startsWith('/user/installations?')) return send({ total_count: 101,
        installations: path.endsWith('page=1') ? [{ id: 1, app_id: 88 }] : [{ id: 7, app_id: 11 }] })
      assert(path.startsWith('/user/installations/7/repositories?'))
      return send({ total_count: 101, repositories: path.endsWith('page=1') ?
        [{ ...repo, id: 13, private: true }, { ...repo, id: 14, permissions: { admin: false } }] :
        [{ ...repo, visibility: undefined, permissions: {} }, { ...repo, id: 15, visibility: 'internal' }] })
    }
    if (path === '/app/installations/7/access_tokens') {
      const [h, p, sig] = req.headers.authorization!.slice(7).split('.')
      assert(verify('RSA-SHA256', Buffer.from(h + '.' + p), publicKey, Buffer.from(sig, 'base64url')))
      assert.deepEqual(body, { repository_ids: [12], permissions: { contents: 'read', pull_requests: 'read' } })
      return send({ token: 'installation-token' })
    }
    if (path === '/repos/demo/lib') {
      if (req.headers.authorization === 'Bearer user-token') await hold?.()
      return send(repo)
    }
    assert.equal(req.headers.authorization, 'Bearer installation-token')
    if (path === '/repos/demo/lib/pulls/3') return send({ ...pull, head: { sha: current } })
    assert.equal(path, '/repos/demo/lib/compare/' + base + '...' + current)
    send({ base_commit: { sha: base }, merge_base_commit: { sha: base }, total_commits: 1,
      files: [{ filename: 'a.ts', status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+untrusted' }] })
  })
  const remote = await listen(mock)
  if (mode === 'api') Object.assign(env, { OPENCR_BASE_URL: remote, OPENCR_MODEL: 'mock' })
  assert(configuration(env))
  assert(!configuration({ ...env, OPENCR_DAILY_LIMIT: '0' }))
  const start = () => createOpenCRWebServer({ env, fetchFn: async (input, init) => {
    const url = new URL(String(input))
    assert(['github.com', 'api.github.com', 'api.resend.com'].includes(url.hostname))
    assert.equal(init?.redirect, 'error')
    return fetch(remote + url.pathname + url.search, init)
  } }).server
  let server = start()
  t.after(() => { server.close(); mock.close(); rmSync(dir, { recursive: true, force: true }) })
  origin = await listen(server)
  let cookie = ''
  const api = (path: string, body?: object) => fetch(origin + '/api/github/' + path, {
    headers: { origin, cookie, 'content-type': 'application/json' },
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), redirect: 'manual'
  })
  async function login() {
    const r = await api('login', {})
    const url = new URL((await r.json()).url)
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    challenge = url.searchParams.get('code_challenge')!
    const path = 'callback?code=fake&state=' + url.searchParams.get('state')
    assert.equal((await api(path)).status, 403)
    cookie = r.headers.get('set-cookie')!.split(';')[0]
    const result = await fetch(origin + '/api/github/' + path, { headers: { cookie, 'sec-fetch-site': 'cross-site' }, redirect: 'manual' })
    assert.equal((await api(path)).status, 403)
    if (owner !== 42) return assert.equal(result.status, 403)
    assert.equal(result.status, 303)
    const session = result.headers.getSetCookie().find(c => c.startsWith('ocr_session='))!
    assert.match(session, /HttpOnly; SameSite=Lax/)
    cookie = session.split(';')[0]
  }
  const hook = (data: object, name = 'pull_request', bad = false, route = 'webhook') => {
    const body = JSON.stringify(data, null, 2)
    const mac = createHmac('sha256', env.OPENCR_WEBHOOK_SECRET!).update(bad ? body.trim() + ' ' : body).digest('hex')
    return fetch(origin + '/api/github/' + route, { method: 'POST', body, headers: {
      'x-hub-signature-256': 'sha256=' + mac, 'x-github-delivery': randomUUID(), 'x-github-event': name
    } })
  }
  const manage = (action: string, id = 12) => api('subscriptions', { action, id })
  const waitFor = async (fn: () => boolean) => {
    for (let i = 0; i < 150; i++) {
      if (fn()) return
      await delay(50)
    }
    assert.fail(JSON.stringify(snapshot().history))
  }
  assert.equal((await manage('enable')).status, 401)
  await login()
  owner = 42
  await login()
  assert.equal((await (await api('repositories')).json()).repositories.length, 1)
  assert.equal((await manage('enable', 13)).status, 403)
  assert.equal((await manage('enable', 15)).status, 403)
  assert.equal((await api('subscriptions', { id: 12, action: 'enable', to: 'x' })).status, 400)
  const suspend = () => hook({ action: 'suspend', installation: event.installation }, 'installation')
  async function race(cancel: () => Promise<Response>) {
    const gate = new EventEmitter()
    hold = async () => { gate.emit('started'); await once(gate, 'release') }
    const pending = manage('enable')
    await once(gate, 'started')
    try { assert((await cancel()).ok) } finally { hold = undefined; gate.emit('release') }
    assert.equal((await pending).status, 403)
  }
  if (mode === 'api') {
    await race(suspend)
    assert.deepEqual(snapshot().subscriptions, [])
    await manage('enable')
    await manage('pause')
    await race(suspend)
    assert(snapshot().subscriptions[0].paused)
    await manage('enable')
    await race(() => manage('pause'))
    await race(() => manage('remove'))
    assert.deepEqual(snapshot().subscriptions, [])
  }
  assert.equal((await manage('enable')).status, 200)
  assert.equal((await hook(event, 'pull_request', true)).status, 403)
  assert.equal((await hook(event, 'pull_request', false, 'webhook?bypass')).status, 403)
  assert.equal((await (await hook({ ...event, pull_request: { ...pull, draft: true } })).json()).accepted, false)
  assert.equal((await (await hook(event)).json()).accepted, true)
  assert.equal((await (await hook({ ...event, action: 'synchronize' })).json()).accepted, false)
  await api('logout', {})
  assert.equal((await api('reports')).status, 401)
  await waitFor(() => mails.length === 1)
  await delay(80)
  await new Promise<void>(resolve => server.close(() => resolve()))
  const state = snapshot()
  assert.equal(state.history[0].mail, 'pending')
  assert.equal(state.history[0].status, mode === 'api' ? 'findings' : 'incomplete')
  assert.doesNotMatch(JSON.stringify(state), /secret-|user-token|installation-token|PRIVATE KEY|untrusted/)
  state.history[0].next = 0
  writeFileSync(file, JSON.stringify(state))
  mailOK = true
  server = start()
  origin = await listen(server)
  await login()
  await waitFor(() => snapshot().history[0].mail === 'sent')
  assert.deepEqual(mails, [state.history[0].key, state.history[0].key])
  const list = (await (await api('reports')).json()).reports
  const detail = await (await api('reports/' + list[0].key)).json()
  assert.equal(detail.report.source.head, head)
  assert.equal(detail.report.mode, mode === 'api' ? 'automatic' : 'codex')
  assert.equal((await (await hook(event)).json()).accepted, false)
  const changed = (sha: string) => ({ ...event, action: 'synchronize', pull_request: { ...pull, head: { sha } } })
  await hook(changed('c'.repeat(40)))
  await waitFor(() => snapshot().history[0].status === 'stale')
  current = 'd'.repeat(40)
  await hook(changed(current))
  await waitFor(() => snapshot().history[0].status === 'limited')
  assert.equal(mode === 'api' ? models : readFileSync(join(dir, 'calls'), 'utf8').length, 1)
  await manage('pause')
  assert.equal((await (await hook(changed('e'.repeat(40)))).json()).accepted, false)
  await manage('enable')
  await hook({ action: 'deleted', installation: { id: 7 } }, 'installation')
  assert(snapshot().subscriptions[0].paused)
  await manage('remove')
  assert.deepEqual(snapshot().subscriptions, [])
  await manage('enable')
  await hook({ action: 'revoked', sender: { id: 42 } }, 'github_app_authorization')
  assert(snapshot().subscriptions[0].paused)
  assert.equal((await api('reports')).status, 401)
  await login()
  await manage('enable')
  await hook({ action: 'revoked', sender: { id: 42 } }, 'github_app_authorization')
  assert.equal((await api('reports')).status, 401)
  assert(snapshot().subscriptions[0].paused)
})

function queueConfig(dir: string) {
  return configuration({
    OPENCR_APP_ID: '11', OPENCR_OWNER_ID: '42', OPENCR_APP_CLIENT_ID: 'client', OPENCR_APP_CLIENT_SECRET: 'secret-app',
    OPENCR_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    OPENCR_WEBHOOK_SECRET: 'x'.repeat(40), OPENCR_STATE_DIR: dir, OPENCR_HOSTING_MODE: 'codex',
    OPENCR_RESEND_KEY: 'test', OPENCR_MAIL_FROM: 'a@example.invalid', OPENCR_MAIL_TO: 'b@example.invalid'
  })!
}

test('崩溃后不重复扣费，暂停取消待发通知，安装撤销清空排队任务', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'opencr-recovery-'))
  const config = queueConfig(dir)
  let calls = 0
  const offline = async () => { calls++; throw new Error() }
  const gh = githubApp(config, offline)
  let queue = reviewQueue(config, gh, offline)
  t.after(() => { queue.close(); gh.close(); rmSync(dir, { recursive: true, force: true }) })
  const sub = { id: 12, installation: 7, name: 'demo/lib' }
  queue.manage(12, sub)
  assert(queue.receive('pull_request', 'first', 'mac1', { ...event, action: 'ready_for_review' }))
  assert(!queue.receive('pull_request', 'first', 'mac2', event))
  queue.close()
  const path = join(dir, 'queue.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  state.jobs[0].running = true
  writeFileSync(path, JSON.stringify(state))
  queue = reviewQueue(config, gh, offline)
  for (let i = 0; i < 100 && !queue.state.history.length; i++) await delay(10)
  assert.equal(queue.state.history[0].status, 'interrupted')
  queue.manage(12)
  assert.equal(queue.state.history[0].mail, 'cancelled')
  queue.manage(12, sub)
  const update = { ...event, pull_request: { ...pull, head: { sha: 'c'.repeat(40) } } }
  assert(queue.receive('pull_request', 'second', 'mac2', update))
  queue.receive('installation_repositories', 'third', 'mac3', {
    action: 'removed', installation: event.installation, repositories_removed: [repo]
  })
  assert.equal(queue.state.jobs.length, 0)
  assert(queue.state.subscriptions[0].paused)
  for (const action of ['removed', 'deleted', 'suspend']) {
    const name = action === 'removed' ? 'installation_repositories' : 'installation'
    const data = { action, installation: event.installation, repositories_removed: [repo] }
    const delivery = randomUUID()
    assert(queue.receive(name, delivery, action, data))
    queue.manage(12, sub)
    assert(!queue.receive(name, delivery, action, data))
    assert(!queue.state.subscriptions[0].paused)
    queue.state.history[0].mail = 'pending'
    assert(queue.receive('pull_request', randomUUID(), randomUUID(), update))
    assert(queue.receive(name, randomUUID(), action, data))
    assert(queue.state.subscriptions[0].paused)
    assert.equal(queue.state.jobs.length, 0)
    assert.equal(queue.state.history[0].mail, 'cancelled')
  }
  assert.equal(calls, 0)
})

test('付费中暂停、移除并重启不重扣，未付费的草稿就绪与新 SHA 仍可审查', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'opencr-billing-'))
  let calls = 0, draft = true, current = head
  let charged: { used: number; versions: string[]; jobs: { key: string }[] } | undefined
  async function waitFor(done: () => boolean) {
    for (let i = 0; i < 200 && !done(); i++) await delay(10)
    assert(done())
  }
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { taskId } = JSON.parse(JSON.parse(raw).messages[1].content)
    if (++calls === 1) {
      charged = JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf8'))
      queue.manage(12)
    }
    const findings = calls === 3 ? [
      { file: 'a.ts', side: 'new', line: 1, severity: 'high', reason: 'x'.repeat(8001), impact: 'bad', suggestion: 'fix' }
    ] : []
    const content = JSON.stringify({ taskId, reviewed: ['a.ts'], findings })
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }))
  })
  const config = { ...queueConfig(dir), codexEnv: undefined, base: await listen(model), model: 'mock' }
  const offline = async () => { throw new Error('禁止外发') }
  const gh = githubApp(config, offline)
  gh.reader = async () => async path => path.startsWith('/pulls/') ? { ...pull, draft, head: { sha: current } } : {
    base_commit: { sha: base }, merge_base_commit: { sha: base }, total_commits: 1,
    files: [{ filename: 'a.ts', status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+test' }]
  }
  let queue = reviewQueue(config, gh, offline)
  t.after(() => { queue.close(); gh.close(); model.close(); rmSync(dir, { recursive: true, force: true }) })
  const sub = { id: 12, installation: 7, name: 'demo/lib' }
  const send = (action: string) => queue.receive('pull_request', randomUUID(), randomUUID(),
    { ...event, action, pull_request: { ...pull, head: { sha: current } } })
  queue.manage(12, sub)
  assert(send('opened'))
  queue.manage(12)
  assert.equal(queue.state.used, 0)
  queue.manage(12, sub)
  assert(send('reopened'))
  await waitFor(() => !queue.state.jobs.length)
  assert.equal(queue.state.history[0].status, 'stale')
  draft = false
  for (let i = 0; i < 10; i++) assert.equal(send('ready_for_review'), i === 0)
  await waitFor(() => queue.state.subscriptions[0].paused)
  assert(charged)
  assert.equal(charged.used, 1)
  assert.deepEqual(charged.versions, [charged.jobs[0].key])
  queue.manage(12, sub)
  assert(!send('reopened'))
  queue.manage(12, undefined, true)
  queue.close()
  queue = reviewQueue(config, gh, offline)
  queue.manage(12, sub)
  assert(!send('reopened'))
  assert.equal(queue.state.used, 1)
  assert.equal(queue.state.history.length, 1)
  current = 'c'.repeat(40)
  assert(send('synchronize'))
  await waitFor(() => !queue.state.jobs.length)
  assert.equal(queue.state.history[0].status, 'no_findings')
  assert.equal(queue.state.versions.length, 2)
  assert.equal(queue.state.used, 2)
  assert.equal(calls, 2)
  current = 'd'.repeat(40)
  assert(send('synchronize'))
  await waitFor(() => !queue.state.jobs.length)
  assert.equal(queue.state.history[0].status, 'failed')
  assert.equal(queue.state.history[0].report, undefined)
  assert.equal(calls, 3)
})

test('PR 404 和比较 422 复查仓库，只有确认失权时暂停', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'opencr-resource-'))
  const config = queueConfig(dir)
  let hidden = false, tokens = 0
  const gh = githubApp(config, async input => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/access_tokens')) return Response.json({ token: String(++tokens) })
    if (path === '/repos/demo/lib') return Response.json({ ...repo, private: hidden })
    if (path.endsWith('/pulls/5')) hidden = true
    if (hidden || path.endsWith('/pulls/3')) return new Response(null, { status: 404 })
    if (path.endsWith('/pulls/4')) return Response.json({ ...pull, number: 4 })
    assert(path.includes('/compare/'))
    return new Response(null, { status: 422 })
  })
  const queue = reviewQueue(config, gh, async () => { throw new Error() })
  t.after(() => { queue.close(); gh.close(); rmSync(dir, { recursive: true, force: true }) })
  queue.manage(12, { id: 12, installation: 7, name: 'demo/lib' })
  for (const number of [3, 4, 5, 6]) {
    assert(queue.receive('pull_request', randomUUID(), randomUUID(),
      { ...event, number, pull_request: { ...pull, number } }))
  }
  for (let i = 0; i < 150 && queue.state.jobs.length; i++) await delay(20)
  assert.deepEqual(queue.state.history.map(h => h.status), ['revoked', 'stale', 'stale'])
  assert.equal(tokens, 6)
  assert.equal(queue.state.used, 0)
  assert(queue.state.subscriptions[0].paused)
  assert.equal(queue.state.jobs.length, 0)
})
