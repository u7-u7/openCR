import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  checkHostedReport, consumeReturnMarker, createHosting, mailState, normalizeReports, normalizeRepositories,
  normalizeStatus, reportState, safeLoginUrl, RETURN_KEY
} from '../public/hosting.js'

const HEAD = 'b'.repeat(40)
const BASE = 'a'.repeat(40)
const report = (over: Record<string, unknown> = {}) => ({
  status: 'findings', taskId: 'e'.repeat(64), mode: 'automatic', model: 'mock',
  source: { repo: 'demo/lib', base: BASE, head: HEAD, mergeBase: BASE, commits: 1, pr: 3, expectedFiles: 1 },
  focus: '功能正确性', stats: { files: 1, additions: 1, deletions: 0, included: 1, patchBytes: 6 },
  reviewed: ['a.ts'], warnings: [],
  findings: [{ file: 'a.ts', side: 'new', line: 1, severity: 'high', reason: '<img src=x onerror=alert(1)>', impact: 'i', suggestion: 's' }],
  ...over
})
const entry = { key: `7-12-3-${BASE}-${HEAD}`, name: 'demo/lib', pr: 3, time: 1, status: 'findings', mail: 'sent', tries: 0, next: null, reviewed: 1, expected: 1, findings: 1 }

test('状态与列表只接受合法字段，未登录时不带订阅', () => {
  assert.equal(normalizeStatus(null), null)
  const anon = normalizeStatus({ configured: true, authenticated: false, mailEnabled: true, mode: 'api', dailyLimit: 20, used: 1,
    subscriptions: [{ id: 1, installation: 1, name: 'a/b', paused: false }], login: 'owner' })!
  assert.deepEqual(anon.subscriptions, [])
  assert.equal(anon.authenticated, false)
  const unconfigured = normalizeStatus({ configured: false, authenticated: true })!
  assert.equal(unconfigured.authenticated, false)
  const ok = normalizeStatus({ configured: true, authenticated: true, login: 'bad login!', mode: 'x',
    subscriptions: [{ id: 1, installation: 2, name: 'a/b', paused: true }, { id: '1', installation: 2, name: 'x', paused: false }, { id: 2 }] })!
  assert.equal(ok.login, '')
  assert.equal(ok.mode, '')
  assert.equal(ok.subscriptions.length, 1)
  const reports = normalizeReports({ reports: [
    { key: entry.key, name: 'demo/lib', pr: 3, time: 5, status: 'failed', mail: 'weird' },
    { key: '../x', name: 'demo/lib', pr: 3, time: 5 }, { key: 'ok', name: 'n', pr: 0, time: 5 }] })
  assert.equal(reports.length, 1)
  assert.equal(reports[0].status, 'failed')
  assert.equal(normalizeRepositories({ repositories: [{ id: 2, installation: 1, name: 'b/b' }, { id: 1, installation: 1, name: 'a/a' }, { id: 0 }] })[0].name, 'a/a')
})

test('失败、过期等状态不会被当作通过；邮件独立展示', () => {
  for (const status of ['failed', 'stale', 'expired', 'interrupted', 'revoked', 'limited', 'surprise']) {
    const info = reportState(status)
    assert.notEqual(info.tone, 'ok', status)
    assert.ok(!info.hasReport, status)
  }
  assert.equal(reportState('no_findings').label, '本轮未发现问题')
  assert.ok(reportState('incomplete').hasReport)
  assert.equal(mailState('failed').tone, 'danger')
  assert.equal(mailState('???').tone, 'neutral')
})

test('登录只接受固定的 GitHub 授权页，详情必须与列表记录一致', () => {
  assert.ok(safeLoginUrl({ url: 'https://github.com/login/oauth/authorize?client_id=x&state=y' }))
  for (const url of ['https://evil.example/login/oauth/authorize', 'http://github.com/login/oauth/authorize', 'https://github.com.evil.example/login/oauth/authorize',
    'https://user@github.com/login/oauth/authorize', 'https://github.com/login/device', 'javascript:alert(1)', 42, undefined]) {
    assert.equal(safeLoginUrl({ url }), null, String(url))
  }
  assert.equal(safeLoginUrl(null), null)
  const checked = checkHostedReport(entry, { report: report() })
  assert.ok(checked.ok)
  assert.equal(checked.exitCode, 0)
  assert.equal(checkHostedReport(entry, {}).ok, false)
  assert.equal(checkHostedReport(entry, { report: report({ status: 'no_findings' }) }).ok, false)
  assert.equal(checkHostedReport({ ...entry, pr: 4 }, { report: report() }).ok, false)
  assert.equal(checkHostedReport({ ...entry, name: 'demo/other' }, { report: report() }).ok, false)
  assert.equal(checkHostedReport({ ...entry, key: `7-12-3-${BASE}-${'c'.repeat(40)}` }, { report: report() }).ok, false)
})

test('Web Storage 不可用时回到托管标记安全降级', () => {
  assert.equal(consumeReturnMarker(null), false)
  assert.equal(consumeReturnMarker({ getItem() { throw new Error('SecurityError') }, removeItem() {} }), false)
  const store = new Map([[RETURN_KEY, '1']])
  const storage = { getItem: (k: string) => store.get(k) ?? null, removeItem: (k: string) => store.delete(k) }
  assert.equal(consumeReturnMarker(storage), true)
  assert.equal(consumeReturnMarker(storage), false)
})

// —— 极简 DOM：足够驱动 createHosting 的渲染与点击 ——
class FakeNode {
  tag: string
  children: FakeNode[] = []
  parent: FakeNode | null = null
  className = ''
  dataset: Record<string, string> = {}
  attrs: Record<string, string> = {}
  listeners: Record<string, Array<() => void>> = {}
  disabled = false
  hidden = false
  _text = ''
  value = ''
  constructor(tag: string) { this.tag = tag }
  get firstChild() { return this.children[0] ?? null }
  set textContent(v: string) { this.children = []; this._text = v }
  get textContent(): string { return this._text + this.children.map(c => c.textContent).join('') }
  appendChild(n: FakeNode) { n.parent = this; this.children.push(n); return n }
  removeChild(n: FakeNode) { this.children = this.children.filter(c => c !== n); return n }
  setAttribute(k: string, v: string) { this.attrs[k] = v }
  addEventListener(type: string, fn: () => void) { (this.listeners[type] ??= []).push(fn) }
  click() { if (!this.disabled) for (const fn of this.listeners.click ?? []) fn() }
  focus() {}
  contains(n: unknown) { return n === this }
  setSelectionRange() {}
  querySelectorAll(): FakeNode[] {
    const out: FakeNode[] = []
    const walk = (n: FakeNode) => { for (const c of n.children) { if (c.dataset.focus) out.push(c); walk(c) } }
    walk(this)
    return out
  }
  all(): FakeNode[] { return this.children.flatMap(c => [c, ...c.all()]) }
  button(label: string) { return this.all().find(n => n.tag === 'button' && n.textContent === label) }
}

function harness(routes: Record<string, (body?: unknown) => Promise<{ status: number; body: unknown }>>, storage: unknown = null) {
  ;(globalThis as any).document = { createElement: (tag: string) => new FakeNode(tag), createTextNode: (t: string) => { const n = new FakeNode('#text'); n._text = t; return n }, activeElement: null }
  ;(globalThis as any).location = { origin: 'http://127.0.0.1:4173' }
  ;(globalThis as any).HTMLInputElement = class {}
  const calls: string[] = []
  const nav: string[] = []
  const opened: unknown[] = []
  const root = new FakeNode('section')
  const fetchFn = async (url: string, init?: { method?: string; body?: string }) => {
    const key = `${init?.method ?? 'GET'} ${url.replace('/api/github/', '')}`
    calls.push(key)
    const route = routes[key]
    if (!route) return { ok: false, status: 404, json: async () => ({ status: 'error', message: '没有这个接口' }) }
    const { status, body } = await route(init?.body ? JSON.parse(init.body) : undefined)
    return { ok: status < 400, status, json: async () => body }
  }
  const ui = createHosting({ root: root as any, storage: storage as any, fetchFn: fetchFn as any, navigate: u => nav.push(u),
    onBack() {}, onOpenReport: o => opened.push(o), onManualPull() {} })
  return { ui, root, calls, nav, opened }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5))
const deferred = () => { let resolve!: (v: any) => void; const promise = new Promise<any>(r => { resolve = r }); return { promise, resolve } }
const authed = { configured: true, authenticated: true, mailEnabled: true, mode: 'api', dailyLimit: 20, used: 1, login: 'owner',
  subscriptions: [{ id: 12, installation: 7, name: 'demo/lib', paused: false }], queued: 0 }
const listed = { reports: [{ ...entry }] }

test('未配置：只读取一次匿名状态，给出回调地址与 webhook 指引，不出现登录按钮', async () => {
  const h = harness({ 'GET status': async () => ({ status: 200, body: { configured: false, authenticated: false, mailEnabled: false, steps: ['x'] } }) })
  h.ui.open()
  await settle()
  const text = h.root.textContent
  assert.deepEqual(h.calls, ['GET status'])
  assert.match(text, /http:\/\/127\.0\.0\.1:4173\/api\/github\/callback/)
  assert.match(text, /\/api\/github\/webhook/)
  assert.ok(!h.root.button('使用 GitHub 登录'))
  assert.ok(h.root.all().some(n => n.tag === 'details'))
})

test('未登录：不自动发起登录；点击后才请求并只跳转固定授权页；存储不可用也能继续', async () => {
  const h = harness({
    'GET status': async () => ({ status: 200, body: { configured: true, authenticated: false, mailEnabled: true, mode: 'codex' } }),
    'POST login': async () => ({ status: 200, body: { url: 'https://github.com/login/oauth/authorize?state=s' } })
  }, null)
  h.ui.open()
  await settle()
  assert.deepEqual(h.calls, ['GET status'])
  assert.deepEqual(h.nav, [])
  h.root.button('使用 GitHub 登录')!.click()
  await settle()
  assert.deepEqual(h.calls, ['GET status', 'POST login'])
  assert.deepEqual(h.nav, ['https://github.com/login/oauth/authorize?state=s'])
})

test('未登录：服务返回的登录地址异常时拒绝跳转并提示', async () => {
  const h = harness({
    'GET status': async () => ({ status: 200, body: { configured: true, authenticated: false } }),
    'POST login': async () => ({ status: 200, body: { url: 'https://evil.example/x' } })
  })
  h.ui.open()
  await settle()
  h.root.button('使用 GitHub 登录')!.click()
  await settle()
  assert.deepEqual(h.nav, [])
  assert.match(h.root.textContent, /已拒绝跳转/)
})

test('退出后，迟到的报告与详情响应不会重新展示旧数据', async () => {
  const lateReports = deferred()
  const lateDetail = deferred()
  let firstReports = true
  const h = harness({
    'GET status': async () => ({ status: 200, body: authed }),
    'GET reports': async () => {
      if (firstReports) { firstReports = false; return { status: 200, body: listed } }
      return lateReports.promise
    },
    [`GET reports/${entry.key}`]: async () => lateDetail.promise,
    'POST logout': async () => ({ status: 200, body: { authenticated: false } })
  })
  h.ui.open()
  await settle()
  assert.match(h.root.textContent, /demo\/lib #3/)
  // 打开详情（挂起）并再发起一次刷新（挂起），随后退出
  h.root.button('查看报告')!.click()
  h.root.button('刷新')!.click()
  await settle()
  h.root.all().find(n => n.tag === 'button' && n.textContent === '退出登录')!.click()
  await settle()
  lateReports.resolve({ status: 200, body: listed })
  lateDetail.resolve({ status: 200, body: { report: report() } })
  await settle()
  assert.equal(h.opened.length, 0)
  assert.ok(!/demo\/lib #3/.test(h.root.textContent))
  assert.ok(h.root.button('使用 GitHub 登录'))
  assert.match(h.root.textContent, /已退出登录/)
})

test('离开托管视图后，迟到的详情不会覆盖手动结果；会话失效（401）回到登录', async () => {
  const lateDetail = deferred()
  const h = harness({
    'GET status': async () => ({ status: 200, body: authed }),
    'GET reports': async () => ({ status: 200, body: listed }),
    [`GET reports/${entry.key}`]: async () => lateDetail.promise
  })
  h.ui.open()
  await settle()
  h.root.button('查看报告')!.click()
  await settle()
  h.ui.close()
  lateDetail.resolve({ status: 200, body: { report: report() } })
  await settle()
  assert.equal(h.opened.length, 0)

  const expired = harness({
    'GET status': async () => ({ status: 200, body: authed }),
    'GET reports': async () => ({ status: 200, body: listed }),
    'POST subscriptions': async () => ({ status: 401, body: { status: 'error', message: '请先登录 GitHub' } })
  })
  expired.ui.open()
  await settle()
  expired.root.button('暂停')!.click()
  await settle()
  assert.ok(expired.root.button('使用 GitHub 登录'))
  assert.match(expired.root.textContent, /登录已过期/)
  assert.ok(!/demo\/lib/.test(expired.root.textContent))
})

test('reports 返回 401 时及时清空敏感信息并重渲染登录入口', async () => {
  const h = harness({
    'GET status': async () => ({ status: 200, body: authed }),
    'GET reports': async () => ({ status: 401, body: { status: 'error', message: '登录已过期' } })
  })
  h.ui.open()
  await settle()
  assert.ok(h.root.button('使用 GitHub 登录'))
  assert.ok(!h.root.textContent.includes('demo/lib'))
  assert.ok(!h.root.textContent.includes('正在读取'))
  assert.equal((h.ui.state as any).status?.authenticated, false)
})

test('刷新变为未登录时作废在途详情；状态失败或重开时不闪现过期身份', async () => {
  let canLogin = true
  let failStatus = false
  let pendingStatus: ReturnType<typeof deferred> | null = null
  const holdDetail = deferred()
  const h = harness({
    'GET status': async () => {
      if (pendingStatus) return pendingStatus.promise
      if (failStatus) return { status: 502, body: { status: 'error', message: '状态不可用' } }
      return { status: 200, body: canLogin ? authed : { configured: true, authenticated: false } }
    },
    'GET reports': async () => ({ status: 200, body: listed }),
    [`GET reports/${entry.key}`]: async () => holdDetail.promise
  })
  h.ui.open()
  await settle()
  assert.ok(h.root.textContent.includes('demo/lib'))
  // 详情在途时刷新变为未登录，迟到的详情不得打开
  h.root.button('查看报告')!.click()
  await settle()
  canLogin = false
  await h.ui.refresh()
  holdDetail.resolve({ status: 200, body: { report: report() } })
  await settle()
  assert.equal(h.opened.length, 0)
  assert.ok(h.root.button('使用 GitHub 登录'))
  assert.ok(!h.root.textContent.includes('demo/lib'))

  // 重新登录态下，读取状态失败时不得继续展示旧身份/仓库
  canLogin = true
  await h.ui.refresh()
  assert.ok(h.root.textContent.includes('owner'))
  failStatus = true
  await h.ui.refresh()
  assert.ok(!h.root.textContent.includes('owner'))
  assert.ok(!h.root.textContent.includes('demo/lib'))
  assert.match(h.root.textContent, /无法读取托管状态/)

  // 恢复登录后离开再重开，等待新状态期间不得闪现过期身份
  failStatus = false
  await h.ui.refresh()
  assert.ok(h.root.textContent.includes('owner'))
  h.ui.close()
  pendingStatus = deferred()
  h.ui.open()
  assert.ok(!h.root.textContent.includes('owner'))
  assert.ok(!h.root.textContent.includes('demo/lib'))
  assert.match(h.root.textContent, /正在读取托管状态/)
  pendingStatus.resolve({ status: 200, body: { configured: true, authenticated: false } })
  pendingStatus = null
  await settle()
  assert.ok(h.root.button('使用 GitHub 登录'))
})

test('点击登录后切回手动页，迟到的登录地址不会跳转，重开后仍可正常登录', async () => {
  const firstLogin = deferred()
  let count = 0
  const h = harness({
    'GET status': async () => ({ status: 200, body: { configured: true, authenticated: false } }),
    'POST login': async () => {
      count++
      if (count === 1) return firstLogin.promise
      return { status: 200, body: { url: 'https://github.com/login/oauth/authorize?state=second' } }
    }
  })
  h.ui.open()
  await settle()
  h.root.button('使用 GitHub 登录')!.click()
  await settle()
  h.ui.close()
  firstLogin.resolve({ status: 200, body: { url: 'https://github.com/login/oauth/authorize?state=first' } })
  await settle()
  assert.deepEqual(h.nav, [])

  // 重新打开托管页，busy 已释放，正常登录照常跳转
  h.ui.open()
  await settle()
  const btn = h.root.button('使用 GitHub 登录')!
  assert.equal(btn.disabled, false)
  btn.click()
  await settle()
  assert.deepEqual(h.nav, ['https://github.com/login/oauth/authorize?state=second'])
})

test('报告详情通过校验后才交给现有详情视图，内容不经 innerHTML', async () => {
  const h = harness({
    'GET status': async () => ({ status: 200, body: authed }),
    'GET reports': async () => ({ status: 200, body: listed }),
    [`GET reports/${entry.key}`]: async () => ({ status: 200, body: { report: report() } })
  })
  h.ui.open()
  await settle()
  h.root.button('查看报告')!.click()
  await settle()
  assert.equal(h.opened.length, 1)
  for (const file of ['app.js', 'pr.js', 'hosting.js']) {
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8')), file)
  }
})

test('真实服务提供 /hosting.js，未配置时状态接口匿名可读且手动接口照常工作', async t => {
  const { createOpenCRWebServer } = await import('../app.ts')
  const { server } = createOpenCRWebServer({ env: {}, probeCodexBinary: () => false, fetchFn: async () => { throw new Error('offline') } })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => server.close())
  const address = server.address()
  assert(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const js = await fetch(origin + '/hosting.js')
  assert.equal(js.status, 200)
  assert.match(js.headers.get('content-type') ?? '', /javascript/)
  assert.match(await fetch(origin + '/').then(r => r.text()), /id="hosting-btn"/)
  assert.equal((await (await fetch(origin + '/api/github/status')).json()).configured, false)
  assert.equal((await fetch(origin + '/api/config')).status, 200)
})
