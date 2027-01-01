// 仓库托管界面：读取 /api/github/ 的真实结果并渲染。
// 所有仓库名、PR 标题、模型输出都按不可信纯文本处理（只用 textContent 与节点 API）。
// 页面不保存令牌：登录态由服务端 HttpOnly Cookie 维护，浏览器只记一个“登录后回到托管视图”的非敏感标记。
import { pullUrl, validateReport } from './pr.js'

export const API = '/api/github/'
export const RETURN_KEY = 'opencr-hosting-return'

const int = (v, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max
const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max
const KEY = /^[A-Za-z0-9._-]{1,300}$/
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

// 报告状态：hasReport 表示可打开详情；retry 表示可以改用手动审查复查该 PR。均不会被显示为“通过”。
const REPORT_STATES = {
  findings: { label: '发现问题', tone: 'warn', hasReport: true },
  no_findings: { label: '本轮未发现问题', tone: 'ok', hasReport: true, hint: '不代表 PR 已通过或获批准。' },
  incomplete: { label: '覆盖不完整', tone: 'warn', hasReport: true, hint: '部分文件未完整纳入审查，请在报告中核对警告。' },
  failed: { label: '审查失败', tone: 'danger', retry: true, hint: '模型或 GitHub 调用失败，未产生报告，也不代表通过。可用手动审查复查该 PR。' },
  stale: { label: '版本已变化', tone: 'neutral', retry: true, hint: '审查期间 PR 已更新或状态变化，本次结果已作废；新的提交会触发新一轮审查。' },
  expired: { label: '已过期', tone: 'neutral', retry: true, hint: '排队超过 1 小时仍未执行，已放弃。需要时可用手动审查。' },
  interrupted: { label: '已中断', tone: 'warn', retry: true, hint: '服务在模型调用中重启，为避免重复计费未自动重试。' },
  revoked: { label: '无权访问', tone: 'danger', hint: 'GitHub 安装授权已撤销或不再有权访问该仓库。请检查 App 安装后重新启用。' },
  limited: { label: '超出日限额', tone: 'warn', retry: true, hint: '当日托管调用次数已用完（按 UTC 自然日），明日恢复，或由部署者调高 OPENCR_DAILY_LIMIT。' }
}
const UNKNOWN_STATE = { label: '未知状态', tone: 'neutral', hint: '服务返回了此版本页面不认识的状态，未作为通过处理。' }

export function reportState(status) {
  return Object.hasOwn(REPORT_STATES, status) ? REPORT_STATES[status] : UNKNOWN_STATE
}

const MAIL_STATES = {
  disabled: { label: '未发送邮件', tone: 'neutral' },
  pending: { label: '邮件待发送', tone: 'warn' },
  sent: { label: '邮件已提交', tone: 'ok' },
  failed: { label: '邮件发送失败', tone: 'danger' },
  cancelled: { label: '邮件已取消', tone: 'neutral' }
}

export function mailState(mail) {
  return Object.hasOwn(MAIL_STATES, mail) ? MAIL_STATES[mail] : { label: '邮件状态未知', tone: 'neutral' }
}

export function normalizeSubscriptions(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(s => s && typeof s === 'object' && int(s.id, 1) && int(s.installation, 1) && text(s.name, 140) && typeof s.paused === 'boolean')
    .map(s => ({ id: s.id, installation: s.installation, name: s.name, paused: s.paused }))
}

export function normalizeStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const configured = raw.configured === true
  const authenticated = configured && raw.authenticated === true
  return {
    configured,
    authenticated,
    mailEnabled: raw.mailEnabled === true,
    mode: raw.mode === 'codex' || raw.mode === 'api' ? raw.mode : '',
    dailyLimit: int(raw.dailyLimit, 1, 1000) ? raw.dailyLimit : null,
    used: int(raw.used, 0) ? raw.used : null,
    queued: int(raw.queued, 0) ? raw.queued : null,
    login: typeof raw.login === 'string' && LOGIN.test(raw.login) ? raw.login : '',
    subscriptions: authenticated ? normalizeSubscriptions(raw.subscriptions) : [],
    steps: Array.isArray(raw.steps) ? raw.steps.filter(s => text(s, 200)).slice(0, 6) : []
  }
}

export function normalizeReports(raw) {
  const list = raw && typeof raw === 'object' && Array.isArray(raw.reports) ? raw.reports : []
  const count = v => (int(v, 0, 1_000_000) ? v : null)
  return list
    .filter(r => r && typeof r === 'object' && text(r.key, 300) && KEY.test(r.key) && text(r.name, 140) && int(r.pr, 1) && int(r.time, 0))
    .map(r => ({
      key: r.key,
      name: r.name,
      pr: r.pr,
      time: r.time,
      status: typeof r.status === 'string' ? r.status : '',
      mail: typeof r.mail === 'string' ? r.mail : 'disabled',
      tries: int(r.tries, 0, 100) ? r.tries : 0,
      next: int(r.next, 0) ? r.next : null,
      reviewed: count(r.reviewed),
      expected: count(r.expected),
      findings: count(r.findings)
    }))
}

export function normalizeRepositories(raw) {
  const list = raw && typeof raw === 'object' && Array.isArray(raw.repositories) ? raw.repositories : []
  return list
    .filter(r => r && typeof r === 'object' && int(r.id, 1) && int(r.installation, 1) && text(r.name, 140))
    .map(r => ({ id: r.id, installation: r.installation, name: r.name }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

// 只接受服务端返回的固定 GitHub OAuth 授权页；其他地址一律不跳转。
export function safeLoginUrl(raw) {
  const value = raw && typeof raw === 'object' ? raw.url : null
  if (typeof value !== 'string' || value.length > 2000) return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  const ok = url.protocol === 'https:' && url.hostname === 'github.com' && !url.port && !url.username && !url.password &&
    url.pathname === '/login/oauth/authorize'
  return ok ? url.href : null
}

// 详情必须通过与本地报告相同的严格校验，并与列表条目一致，否则拒绝显示。
export function checkHostedReport(entry, detail) {
  if (!detail || typeof detail !== 'object' || !detail.report) return { ok: false, message: '这条记录没有可查看的报告' }
  const checked = validateReport(detail.report)
  if (!checked.ok) return { ok: false, message: `报告内容未通过校验，已拒绝显示：${checked.message}` }
  const { source } = checked.report
  if (source.repo !== entry.name || source.pr !== entry.pr || !entry.key.endsWith(`-${source.base}-${source.head}`)) {
    return { ok: false, message: '报告与列表记录的仓库、PR 或提交版本不一致，已拒绝显示' }
  }
  return { ok: true, report: checked.report, exitCode: checked.report.status === 'incomplete' ? 2 : 0 }
}

export function consumeReturnMarker(storage) {
  try {
    const marked = storage?.getItem(RETURN_KEY) === '1'
    if (marked) storage.removeItem(RETURN_KEY)
    return marked
  } catch {
    return false
  }
}

const MODE_LABEL = { codex: 'Codex CLI', api: 'API 模式' }

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild)
}

function h(tag, className, content) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (content !== undefined) node.textContent = content
  return node
}

function pill(label, tone) {
  return h('span', `hosting-pill is-${tone}`, label)
}

function button(label, className, onClick, { focus, disabled, aria } = {}) {
  const btn = h('button', className, label)
  btn.type = 'button'
  if (focus) btn.dataset.focus = focus
  if (aria) btn.setAttribute('aria-label', aria)
  btn.disabled = Boolean(disabled)
  btn.addEventListener('click', onClick)
  return btn
}

function formatTime(ms) {
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function extLink(href, label, className) {
  const link = h('a', className, label)
  if (typeof href === 'string' && href.startsWith('https://github.com/')) {
    link.href = href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
  }
  return link
}

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function createHosting({
  root,
  onBack,
  onOpenReport,
  onManualPull,
  storage = null,
  fetchFn = (...args) => fetch(...args),
  navigate = url => location.assign(url)
}) {
  const s = {
    visible: false,
    loaded: false,
    loading: false,
    loadError: '',
    status: null,
    notice: null, // { tone, text }
    reports: { items: null, loading: false, error: '' },
    picker: { open: false, loading: false, repos: null, error: '', filter: '' },
    busy: new Set(),
    confirmRemove: 0,
    focus: '',
    seq: 0,
    epoch: 0
  }

  async function api(path, body) {
    let res
    try {
      res = await fetchFn(API + path, body === undefined
        ? { headers: { Accept: 'application/json' } }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    } catch {
      throw new ApiError(0, '无法连接本机服务，请确认 openCR 仍在运行')
    }
    let payload = null
    try {
      payload = await res.json()
    } catch {
      payload = null
    }
    if (!res.ok) {
      const message = typeof payload?.message === 'string' && payload.message.length <= 200 ? payload.message : `请求失败（HTTP ${res.status}）`
      throw new ApiError(res.status, message)
    }
    return payload
  }

  const setNotice = (tone, message) => { s.notice = message ? { tone, text: message } : null }
  const blankReports = () => ({ items: null, loading: false, error: '' })
  const blankPicker = () => ({ open: false, loading: false, repos: null, error: '', filter: '' })
  // epoch 代表“当前会话与视图”的代次：退出、失效、离开托管视图或读取失败都会递增，
  // 此前发出的 status / reports / 详情 / 仓库列表 / 订阅操作 / 登录响应一律丢弃，不再展示旧数据或跳转。
  const stale = epoch => epoch !== s.epoch

  let loginTimer = null
  function clearLoginTimer() {
    if (loginTimer !== null) {
      clearTimeout(loginTimer)
      loginTimer = null
    }
  }

  function dropSession(nextStatus) {
    s.epoch++
    clearLoginTimer()
    s.busy.clear()
    s.loading = false
    if (nextStatus !== undefined) s.status = nextStatus
    else if (s.status) s.status = { ...s.status, authenticated: false, subscriptions: [], login: '', queued: null }
    s.reports = blankReports()
    s.picker = blankPicker()
    s.confirmRemove = 0
  }

  function sessionLost(message = '登录已过期或失效，请重新登录 GitHub。') {
    dropSession()
    setNotice('warn', message)
    s.focus = 'login'
    render()
  }

  // 调用前必须先确认响应未过期；401 只在当前代次内才代表登录失效。
  function explain(error, fallback) {
    if (error.status === 401) {
      sessionLost()
      return ''
    }
    if (error.status === 0) return error.message
    if (error.status === 403) return `${fallback}：验证失败或无权访问。请重新登录，并确认 GitHub App 仍安装在该仓库且你是其管理员。`
    return `${fallback}：${error.message}`
  }

  async function loadReports(seq, epoch) {
    s.reports.loading = true
    s.reports.error = ''
    render()
    try {
      const items = normalizeReports(await api('reports'))
      if (seq !== s.seq || stale(epoch)) return
      s.reports.items = items
    } catch (error) {
      if (seq !== s.seq || stale(epoch)) return
      const message = explain(error, '读取报告失败')
      if (stale(epoch)) return
      if (message) s.reports.error = message
    }
    if (seq !== s.seq || stale(epoch)) return
    s.reports.loading = false
    render()
  }

  async function refresh({ keepNotice = false } = {}) {
    const seq = ++s.seq
    const epoch = s.epoch
    s.loading = true
    s.loadError = ''
    if (!keepNotice) setNotice('', '')
    render()
    try {
      const status = normalizeStatus(await api('status'))
      if (seq !== s.seq || stale(epoch)) return
      if (!status) throw new ApiError(502, '状态响应格式不正确')
      const wasAuthed = Boolean(s.status?.authenticated)
      const prevLogin = s.status?.login || ''
      s.loaded = true
      if (!status.authenticated) {
        // 变为未登录或未配置时递增 epoch，立即作废所有在途详情/仓库列表/订阅/登录请求。
        dropSession(status)
        if (wasAuthed && !keepNotice) setNotice('warn', '登录已过期或失效，请重新登录 GitHub。')
        render()
        return
      }
      if (wasAuthed && status.login && prevLogin && status.login !== prevLogin) {
        dropSession(status)
      } else {
        s.status = status
        s.loading = false
      }
    } catch (error) {
      if (seq !== s.seq || stale(epoch)) return
      // 读取状态失败时清空已有身份与敏感数据，避免继续显示过期信息。
      dropSession(null)
      s.loaded = false
      s.loadError = error.message
      render()
      return
    }
    await loadReports(seq, s.epoch)
  }

  async function login() {
    if (s.busy.has('login') || s.busy.has('logout')) return
    const epoch = s.epoch
    s.busy.add('login')
    setNotice('', '')
    render()
    try {
      const url = safeLoginUrl(await api('login', {}))
      if (stale(epoch) || !s.visible) return
      if (!url) throw new ApiError(502, '服务返回的登录地址不是 GitHub 授权页，已拒绝跳转')
      try { storage?.setItem(RETURN_KEY, '1') } catch { /* 仅为方便回到托管视图，写入失败不影响登录 */ }
      navigate(url)
      // 正常情况下页面已经离开；若仍停留（导航被拦截或从缓存返回），恢复按钮并提示重试。
      clearLoginTimer()
      loginTimer = setTimeout(() => {
        loginTimer = null
        if (stale(epoch) || !s.visible || !s.busy.has('login')) return
        s.busy.delete('login')
        setNotice('warn', '没有跳转到 GitHub，可以再点一次重试。')
        s.focus = 'login'
        render()
      }, 6000)
      loginTimer?.unref?.()
    } catch (error) {
      if (stale(epoch) || !s.visible) return
      setNotice('danger', `无法发起登录：${error.message}`)
      s.busy.delete('login')
      s.focus = 'login'
      render()
    }
  }

  async function logout() {
    if (s.busy.has('logout')) return
    // 先清掉敏感内容并作废所有在途读取，再通知服务端；失败时重新读取真实状态。
    dropSession()
    const epoch = s.epoch
    s.seq++
    s.busy.add('logout')
    setNotice('', '')
    render()
    try {
      await api('logout', {})
      if (stale(epoch) || !s.visible) return
      s.busy.delete('logout')
      setNotice('info', '已退出登录。已托管的仓库仍会在后台继续审查，重新登录即可管理。')
      s.focus = 'login'
      render()
    } catch (error) {
      if (stale(epoch) || !s.visible) return
      s.busy.delete('logout')
      if (error.status === 401) {
        setNotice('info', '已退出登录。已托管的仓库仍会在后台继续审查，重新登录即可管理。')
        s.focus = 'login'
        render()
        return
      }
      const p = refresh()
      const refreshSeq = s.seq
      await p
      if (s.visible && s.seq === refreshSeq && s.status?.authenticated) {
        setNotice('danger', `退出失败：${error.message}`)
        render()
      }
    }
  }

  async function loadRepositories() {
    const p = s.picker
    const epoch = s.epoch
    p.open = true
    p.loading = true
    p.error = ''
    s.focus = 'filter'
    render()
    try {
      const repos = normalizeRepositories(await api('repositories'))
      if (stale(epoch) || s.picker !== p) return
      p.repos = repos
    } catch (error) {
      if (stale(epoch) || s.picker !== p) return
      const message = explain(error, '读取仓库失败')
      if (stale(epoch) || s.picker !== p) return
      if (message) p.error = message
    }
    p.loading = false
    render()
  }

  function togglePicker() {
    if (s.picker.open) {
      s.picker.open = false
      s.focus = 'add'
      render()
    } else {
      loadRepositories()
    }
  }

  async function manage(sub, action, focus) {
    if (s.busy.size) return
    const key = `sub:${sub.id}`
    const epoch = s.epoch
    s.busy.add(key)
    s.confirmRemove = 0
    setNotice('', '')
    render()
    try {
      const result = await api('subscriptions', { id: sub.id, action })
      if (stale(epoch)) return
      s.status = { ...s.status, subscriptions: normalizeSubscriptions(result?.subscriptions) }
      const done = { enable: '已开启托管', pause: '已暂停托管', remove: '已停止托管' }[action]
      const extra = action === 'remove' ? '，历史报告仍保留' : action === 'enable' ? '。只审查此后新开或更新的 PR，不回扫旧 PR' : '。已排队的任务会被丢弃'
      setNotice('ok', `${sub.name} ${done}${extra}。`)
    } catch (error) {
      if (stale(epoch)) return
      const fallback = { enable: '开启托管失败', pause: '暂停失败', remove: '停止托管失败' }[action]
      const message = explain(error, fallback)
      if (stale(epoch)) return
      if (message) setNotice('danger', message)
    } finally {
      if (!stale(epoch)) s.busy.delete(key)
    }
    s.focus = focus
    render()
  }

  async function openReport(entry) {
    const key = `report:${entry.key}`
    if (s.busy.has(key)) return
    const epoch = s.epoch
    s.busy.add(key)
    setNotice('', '')
    render()
    try {
      const detail = await api(`reports/${encodeURIComponent(entry.key)}`)
      if (stale(epoch) || !s.visible) return
      const checked = checkHostedReport(entry, detail)
      if (!checked.ok) setNotice('danger', checked.message)
      else onOpenReport({ report: checked.report, exitCode: checked.exitCode, entry })
    } catch (error) {
      if (stale(epoch) || !s.visible) return
      const message = explain(error, '读取报告失败')
      if (stale(epoch) || !s.visible) return
      if (message) setNotice('danger', message)
    } finally {
      if (!stale(epoch)) s.busy.delete(key)
    }
    s.focus = `report:${entry.key}`
    render()
  }

  // —— 渲染 ——

  function card(title, options = {}) {
    const box = h('section', 'hosting-card')
    const head = h('div', 'hosting-card-head')
    const titleWrap = h('div', 'hosting-card-title')
    titleWrap.appendChild(h('h2', 'hosting-h2', title))
    if (options.count !== undefined) titleWrap.appendChild(h('span', 'hosting-count', String(options.count)))
    head.appendChild(titleWrap)
    if (options.actions) {
      const actions = h('div', 'hosting-actions')
      for (const a of options.actions) actions.appendChild(a)
      head.appendChild(actions)
    }
    box.appendChild(head)
    return box
  }

  function note(tone, message) {
    const box = h('div', `hosting-note is-${tone}`, message)
    if (tone === 'danger' || tone === 'warn') box.setAttribute('role', 'alert')
    return box
  }

  function renderHead() {
    const head = h('div', 'hosting-head')
    const copy = h('div', 'hosting-head-copy')
    const title = h('h1', 'page-title', '仓库托管')
    title.id = 'hosting-title'
    copy.appendChild(title)
    copy.appendChild(h('p', 'page-lead', '登录自己的 GitHub，选择由 openCR 持续托管的公开仓库：新 PR 自动生成初审报告，并可邮件提醒。'))
    head.appendChild(copy)
    head.appendChild(button('返回手动审查', 'btn-outline', () => onBack(), { focus: 'back' }))
    return head
  }

  function renderLoading() {
    const box = h('section', 'hosting-card hosting-loading')
    box.setAttribute('role', 'status')
    box.appendChild(h('span', 'spinner'))
    box.appendChild(h('span', '', '正在读取托管状态…'))
    return box
  }

  function renderLoadError() {
    const box = card('无法读取托管状态')
    box.appendChild(note('danger', s.loadError))
    box.appendChild(h('p', 'hosting-text', '手动审查、模型设置与本地报告不受影响。'))
    const row = h('div', 'hosting-actions')
    row.appendChild(button('重试', 'btn-outline', () => refresh(), { focus: 'retry' }))
    box.appendChild(row)
    return box
  }

  function renderSetup() {
    const box = card('尚未启用自动托管')
    box.appendChild(h('p', 'hosting-text', '手动审查、模型设置和本地报告不受影响。启用托管需要部署者配置 GitHub App 并重启服务：'))

    const steps = h('ol', 'hosting-steps')
    const callback = `${location.origin}/api/github/callback`
    const one = h('li')
    one.appendChild(document.createTextNode('创建专用 GitHub App，Callback URL 填 '))
    one.appendChild(h('code', '', callback))
    one.appendChild(document.createTextNode('；只给 Metadata、Contents、Pull requests 的只读权限，订阅 Pull request 事件，只安装到要托管的公开仓库。'))
    steps.appendChild(one)
    const two = h('li')
    two.appendChild(document.createTextNode('GitHub 要通过 HTTPS 投递事件：Webhook URL 填 '))
    two.appendChild(h('code', '', 'https://你的域名/api/github/webhook'))
    two.appendChild(document.createTextNode('，并设置 Webhook 密钥。公网反向代理只放行这一条路径（仅 POST），不要代理根路径、其他 API 或登录回调。'))
    steps.appendChild(two)
    const three = h('li')
    three.appendChild(document.createTextNode('把配置写入项目之外的私有环境文件（清单见下），用 '))
    three.appendChild(h('code', '', 'node --env-file=/绝对路径/opencr.env web/server.ts'))
    three.appendChild(document.createTextNode(' 重启，回到本页点“重新检测”。若已配置仍显示本页，请检查状态目录是否为服务账户专用且权限为仅本人。'))
    steps.appendChild(three)
    box.appendChild(steps)

    const details = h('details', 'hosting-details')
    details.appendChild(h('summary', '', '环境变量清单（只列变量名，密钥自行填写）'))
    details.appendChild(h('pre', 'hosting-code',
      'OPENCR_APP_ID=\nOPENCR_OWNER_ID=            # 你的 GitHub 用户数字 ID\nOPENCR_APP_CLIENT_ID=\nOPENCR_APP_CLIENT_SECRET=\nOPENCR_APP_PRIVATE_KEY=\nOPENCR_WEBHOOK_SECRET=       # 至少 32 字符\nOPENCR_STATE_DIR=/绝对路径/专用状态目录\nOPENCR_HOSTING_MODE=codex    # 或 api（另需 OPENCR_BASE_URL、OPENCR_MODEL）\n# 邮件提醒可选：OPENCR_RESEND_KEY、OPENCR_MAIL_FROM、OPENCR_MAIL_TO'))
    box.appendChild(details)
    box.appendChild(h('p', 'hosting-text hosting-muted', '完整说明见仓库内 web/HOSTING.md。'))

    const row = h('div', 'hosting-actions')
    row.appendChild(button('重新检测', 'btn-outline', () => refresh(), { focus: 'retry', disabled: s.loading }))
    box.appendChild(row)
    return box
  }

  function facts(status) {
    const list = h('dl', 'hosting-facts')
    const add = (label, value, tone) => {
      const item = h('div', 'hosting-fact')
      item.appendChild(h('dt', '', label))
      const dd = h('dd')
      if (tone) dd.appendChild(pill(value, tone))
      else dd.textContent = value
      item.appendChild(dd)
      list.appendChild(item)
    }
    add('审查引擎', MODE_LABEL[status.mode] ?? '服务端模型')
    add('邮件提醒', status.mailEnabled ? '已配置' : '未配置', status.mailEnabled ? 'ok' : 'neutral')
    if (status.dailyLimit !== null && status.used !== null) add('今日用量', `${status.used} / ${status.dailyLimit}`)
    if (status.queued !== null) add('排队中', String(status.queued))
    return list
  }

  function renderLogin() {
    const box = card('登录 GitHub 后管理托管仓库')
    box.appendChild(h('p', 'hosting-text', '登录只用于确认你是这台服务的唯一管理员，并读取你能管理、且已安装本 GitHub App 的公开仓库。点击下方按钮才会跳转到 GitHub 授权页。'))
    const ul = h('ul', 'hosting-list-plain')
    for (const line of [
      '登录不会启动任何审查，开启托管也不会回扫已有 PR。',
      '登录凭据只保存在服务端内存，会话 30 分钟，浏览器不接触令牌。',
      '关闭页面或退出登录不会停止已托管的仓库；手动审查不受影响。'
    ]) ul.appendChild(h('li', '', line))
    box.appendChild(ul)
    box.appendChild(facts(s.status))
    const row = h('div', 'hosting-actions')
    row.appendChild(button(s.busy.has('login') ? '正在跳转…' : s.busy.has('logout') ? '退出中…' : '使用 GitHub 登录', 'btn-primary btn-compact', login,
      { focus: 'login', disabled: s.busy.has('login') || s.busy.has('logout') }))
    box.appendChild(row)
    return box
  }

  function renderSummary() {
    const status = s.status
    const box = card('托管概览', {
      actions: [
        button('刷新', 'btn-outline', () => refresh(), { focus: 'refresh', disabled: s.loading }),
        button(s.busy.has('logout') ? '退出中…' : '退出登录', 'btn-outline', logout, { focus: 'logout', disabled: s.busy.has('logout') })
      ]
    })
    box.appendChild(h('p', 'hosting-text', status.login ? `已登录为 ${status.login}` : '已登录'))
    box.appendChild(facts(status))
    if (!status.mailEnabled) {
      box.appendChild(note('info', '未配置邮件提醒：报告仍会保存在下方“最近报告”中，但不会发送邮件。邮件为可选项，配置方法见 web/HOSTING.md。'))
    }
    if (status.dailyLimit !== null && status.used !== null && status.used >= status.dailyLimit) {
      box.appendChild(note('warn', '今日托管调用额度已用完，新的 PR 会记为“超出日限额”，不会调用模型。'))
    }
    return box
  }

  function renderSubscriptions() {
    const subs = s.status.subscriptions
    const box = card('托管仓库', {
      count: subs.length,
      actions: [button(s.picker.open ? '收起' : '添加仓库', 'btn-outline', togglePicker, { focus: 'add', disabled: s.busy.size > 0 })]
    })
    if (!subs.length) {
      if (!s.picker.open) {
        box.appendChild(h('p', 'hosting-empty', '还没有托管任何仓库。点击“添加仓库”选择已安装 GitHub App 的公开仓库；开启后只审查此后新开或更新的 PR，不回扫旧 PR。'))
      } else {
        box.appendChild(renderPicker())
      }
      return box
    }
    const list = h('ul', 'hosting-rows')
    for (const sub of subs) {
      const row = h('li', 'hosting-row')
      const main = h('div', 'hosting-row-main')
      main.appendChild(h('span', 'hosting-name mono-text', sub.name))
      main.appendChild(sub.paused ? pill('已暂停', 'warn') : pill('托管中', 'ok'))
      row.appendChild(main)
      const actions = h('div', 'hosting-row-actions')
      const busy = s.busy.has(`sub:${sub.id}`)
      const locked = s.busy.size > 0
      if (s.confirmRemove === sub.id) {
        actions.appendChild(h('span', 'hosting-confirm-text', '停止后不再审查，排队任务将丢弃，历史报告保留。'))
        actions.appendChild(button('确认停止', 'btn-outline btn-danger', () => manage(sub, 'remove', 'add'),
          { focus: `sub:${sub.id}:confirm`, disabled: locked, aria: `确认停止托管 ${sub.name}` }))
        actions.appendChild(button('取消', 'btn-outline', () => { s.confirmRemove = 0; s.focus = `sub:${sub.id}:remove`; render() },
          { focus: `sub:${sub.id}:cancel`, disabled: locked }))
      } else {
        actions.appendChild(button(sub.paused ? (busy ? '恢复中…' : '恢复') : (busy ? '暂停中…' : '暂停'), 'btn-outline',
          () => manage(sub, sub.paused ? 'enable' : 'pause', `sub:${sub.id}:toggle`),
          { focus: `sub:${sub.id}:toggle`, disabled: locked, aria: `${sub.paused ? '恢复' : '暂停'}托管 ${sub.name}` }))
        actions.appendChild(button('停止托管', 'btn-outline', () => { s.confirmRemove = sub.id; s.focus = `sub:${sub.id}:confirm`; render() },
          { focus: `sub:${sub.id}:remove`, disabled: locked, aria: `停止托管 ${sub.name}` }))
      }
      row.appendChild(actions)
      list.appendChild(row)
    }
    box.appendChild(list)
    if (subs.some(sub => sub.paused)) {
      box.appendChild(h('p', 'hosting-text hosting-muted', '暂停也可能由 GitHub 卸载安装、移除仓库或撤销授权触发；恢复时会重新核对权限，不会回扫暂停期间的 PR。'))
    }
    if (s.picker.open) box.appendChild(renderPicker())
    return box
  }

  function renderPicker() {
    const p = s.picker
    const box = h('div', 'hosting-picker')
    const head = h('div', 'hosting-picker-head')
    head.appendChild(h('span', 'hosting-picker-title', '选择要托管的仓库'))
    head.appendChild(button('重新读取', 'text-action-btn', loadRepositories, { focus: 'reload', disabled: p.loading || s.busy.size > 0 }))
    box.appendChild(head)

    if (p.loading) {
      const wait = h('div', 'hosting-loading')
      wait.setAttribute('role', 'status')
      wait.appendChild(h('span', 'spinner'))
      wait.appendChild(h('span', '', '正在从 GitHub 读取已安装的仓库…'))
      box.appendChild(wait)
      return box
    }
    if (p.error) {
      box.appendChild(note('danger', p.error))
      return box
    }
    const repos = p.repos ?? []
    if (!repos.length) {
      box.appendChild(h('p', 'hosting-empty', '没有可托管的仓库。请先在 GitHub 上把本 GitHub App 安装到要托管的公开仓库（你需是仓库管理员），再点“重新读取”。私有仓库不支持托管。'))
      return box
    }
    const filter = h('input', 'field-input mono-text hosting-filter')
    filter.type = 'search'
    filter.placeholder = '筛选 owner/repo'
    filter.autocomplete = 'off'
    filter.spellcheck = false
    filter.value = p.filter
    filter.dataset.focus = 'filter'
    filter.setAttribute('aria-label', '筛选可托管的仓库')
    box.appendChild(filter)
    const list = h('ul', 'hosting-rows hosting-picker-list')
    box.appendChild(list)
    const draw = () => {
      clear(list)
      const term = p.filter.trim().toLowerCase()
      const shown = repos.filter(r => !term || r.name.toLowerCase().includes(term))
      for (const repo of shown.slice(0, 100)) {
        const row = h('li', 'hosting-row')
        const main = h('div', 'hosting-row-main')
        main.appendChild(h('span', 'hosting-name mono-text', repo.name))
        row.appendChild(main)
        const existing = s.status.subscriptions.find(sub => sub.id === repo.id)
        const actions = h('div', 'hosting-row-actions')
        if (existing) {
          actions.appendChild(existing.paused ? pill('已暂停，请在上方恢复', 'warn') : pill('托管中', 'ok'))
        } else {
          actions.appendChild(button('开启托管', 'btn-outline', () => manage({ id: repo.id, name: repo.name }, 'enable', 'filter'),
            { focus: `enable:${repo.id}`, disabled: s.busy.size > 0, aria: `开启托管 ${repo.name}` }))
        }
        row.appendChild(actions)
        list.appendChild(row)
      }
      if (!shown.length) list.appendChild(h('li', 'hosting-empty', '没有匹配的仓库。'))
      else if (shown.length > 100) list.appendChild(h('li', 'hosting-empty', `还有 ${shown.length - 100} 个仓库，请用筛选缩小范围。`))
    }
    filter.addEventListener('input', () => { p.filter = filter.value; draw() })
    draw()
    return box
  }

  function reportRow(entry) {
    const info = reportState(entry.status)
    const mail = mailState(entry.mail)
    const row = h('li', 'hosting-report')

    const top = h('div', 'hosting-report-top')
    top.appendChild(pill(info.label, info.tone))
    const href = pullUrl(entry.name, entry.pr)
    const label = `${entry.name} #${entry.pr}`
    top.appendChild(href ? extLink(href, label, 'hosting-name mono-text hosting-link') : h('span', 'hosting-name mono-text', label))
    top.appendChild(h('span', 'hosting-time', formatTime(entry.time)))
    row.appendChild(top)

    const meta = h('div', 'hosting-report-meta')
    if (info.hasReport && entry.reviewed !== null && entry.expected !== null) {
      meta.appendChild(h('span', '', `已审查 ${entry.reviewed}/${entry.expected} 个文件`))
    }
    if (info.hasReport && entry.findings !== null) meta.appendChild(h('span', '', `${entry.findings} 项问题`))
    let mailText = mail.label
    if (entry.mail === 'pending' && entry.tries > 0) mailText += `（已尝试 ${entry.tries} 次）`
    meta.appendChild(pill(mailText, mail.tone))
    row.appendChild(meta)

    if (info.hint) row.appendChild(h('p', `hosting-hint is-${info.tone}`, info.hint))
    if (entry.mail === 'failed') row.appendChild(h('p', 'hosting-hint is-neutral', '邮件发送失败不影响报告，结果已保存在这里；不会因此重新审查。'))
    if (entry.mail === 'pending' && entry.next) {
      row.appendChild(h('p', 'hosting-hint is-neutral', `邮件最早在 ${formatTime(entry.next)} 重试，共最多 3 次。`))
    }

    const actions = h('div', 'hosting-row-actions')
    if (info.hasReport) {
      const key = `report:${entry.key}`
      actions.appendChild(button(s.busy.has(key) ? '读取中…' : '查看报告', 'btn-outline', () => openReport(entry),
        { focus: key, disabled: s.busy.has(key), aria: `查看报告 ${label}` }))
    }
    if (info.retry && href) {
      actions.appendChild(button('手动审查此 PR', 'btn-outline', () => onManualPull(href),
        { focus: `manual:${entry.key}`, aria: `手动审查 ${label}` }))
    }
    if (actions.firstChild) row.appendChild(actions)
    return row
  }

  function renderReports() {
    const r = s.reports
    const box = card('最近报告', {
      count: r.items ? r.items.length : undefined,
      actions: [button('刷新', 'btn-outline', () => refresh({ keepNotice: true }), { focus: 'refresh-reports', disabled: s.loading || r.loading })]
    })
    if (r.error) box.appendChild(note('danger', r.error))
    if (r.loading && !r.items) {
      const wait = h('div', 'hosting-loading')
      wait.setAttribute('role', 'status')
      wait.appendChild(h('span', 'spinner'))
      wait.appendChild(h('span', '', '正在读取报告…'))
      box.appendChild(wait)
    } else if (r.items && !r.items.length) {
      box.appendChild(h('p', 'hosting-empty', '暂无报告。开启托管后，新开、重新打开或更新的非草稿 PR 会在此出现。'))
    } else if (r.items) {
      const list = h('ul', 'hosting-reports')
      for (const entry of r.items) list.appendChild(reportRow(entry))
      box.appendChild(list)
    }
    return box
  }

  function restoreFocus() {
    const key = s.focus
    if (!key) return
    s.focus = ''
    const target = [...root.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === key && !node.disabled)
    if (!target) return
    target.focus({ preventScroll: true })
    if (target instanceof HTMLInputElement) target.setSelectionRange(target.value.length, target.value.length)
  }

  function render() {
    if (!s.visible) return
    // 重新渲染前记住筛选框的焦点，避免刷新报告时打断输入。
    const active = document.activeElement
    if (!s.focus && root.contains(active) && active.dataset?.focus === 'filter') s.focus = 'filter'
    clear(root)
    root.appendChild(renderHead())
    if (s.notice) root.appendChild(note(s.notice.tone, s.notice.text))
    if (!s.status && s.loading) root.appendChild(renderLoading())
    else if (!s.status && s.loadError) root.appendChild(renderLoadError())
    else if (s.status && !s.status.configured) root.appendChild(renderSetup())
    else if (s.status && !s.status.authenticated) root.appendChild(renderLogin())
    else if (s.status) {
      if (s.loadError) root.appendChild(note('danger', s.loadError))
      root.appendChild(renderSummary())
      root.appendChild(renderSubscriptions())
      root.appendChild(renderReports())
    }
    restoreFocus()
  }

  return {
    get visible() { return s.visible },
    // returned：刚从 GitHub 登录页回来。
    open({ returned = false } = {}) {
      s.visible = true
      s.focus = 'back'
      const p = refresh({ keepNotice: true })
      const seq = s.seq
      p.then(() => {
        if (!s.visible || seq !== s.seq) return
        if (returned && s.status?.configured && !s.status.authenticated) {
          setNotice('warn', '没有检测到登录结果，可能已取消授权，或登录账号不是这台服务配置的管理员。可以重试。')
          render()
        }
      })
    },
    close() {
      dropSession(null)
      s.seq++
      s.visible = false
      s.loaded = false
      s.loadError = ''
      s.notice = null
    },
    // 从报告返回列表时把焦点还给对应的“查看报告”按钮。
    returnTo(key) {
      s.focus = `report:${key}`
      render()
    },
    refresh,
    state: s
  }
}
