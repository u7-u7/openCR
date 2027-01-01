import { MAX_REPORT_BYTES, findingUrl, parsePullUrl, pullUrl, validateReport } from '/pr.js'
import { consumeReturnMarker, createHosting, mailState } from '/hosting.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const THEME_STORAGE_KEY = 'opencr-workbench-theme'
const SAMPLE_REPO = 'u7-u7/next-chapter'

const SEVERITY_LABEL = {
  high: '高',
  medium: '中',
  low: '低'
}

const SEVERITY_ORDER = {
  high: 0,
  medium: 1,
  low: 2
}

const state = {
  config: null,
  theme: 'dark',
  view: 'review', // 'review' 手动审查 | 'hosting' 仓库托管；切换只显隐，不清空手动输入与结果
  hostedReport: null, // 托管视图中打开的自动初审报告：{ report, exitCode, entry }

  repoInputRaw: '',
  repo: null, // { repo, defaultBranch, isPrivate, description, branches, pagination }
  pr: null, // PR 模式：服务端读取的可信 PR 元数据（与 repo 互斥）
  prStale: false, // 审查前服务端发现 PR 已更新，需要刷新
  repoLoading: false,
  repoLoadingTarget: '',
  repoError: null,
  repoRequestSeq: 0,
  repoAbort: null,
  loadingMoreBranches: false,
  lookupBusy: false,
  lookupSeq: 0, // 精确查找的代次：任何用户改选/清空/切库都会让更早发出的查询失效
  lookupRef: '',
  lookupRole: '',

  baseBranch: '',
  headBranch: '',
  pref: { mode: null, models: { codex: '', auto: '' } }, // saved, non-sensitive, per-browser
  prefNotice: '',
  storageOk: true,
  draft: null,
  settingsTrigger: null,

  reviewing: false,
  reviewRequestSeq: 0,
  reviewTimerId: null,
  reviewStartedAt: 0,
  localReport: null, // 只读本地报告查看态：{ report, exitCode } 或 { error }；与新建任务互不影响
  reviewResult: null, // { kind: 'loading' | 'no_diff' | 'error' | 'report', ... }
  severityFilter: 'all',
  findingQuery: ''
}

const el = {
  workspaceRoot: document.getElementById('workspace-root'),
  envPopoverWrap: document.getElementById('env-popover-wrap'),
  envStatusBtn: document.getElementById('env-status-btn'),
  envLedDot: document.getElementById('env-led-dot'),
  envStatusLabel: document.getElementById('env-status-label'),
  envPopover: document.getElementById('env-popover'),
  envGithubDetail: document.getElementById('env-github-detail'),
  envCodexDetail: document.getElementById('env-codex-detail'),
  envAutoDetail: document.getElementById('env-auto-detail'),
  themeToggleBtn: document.getElementById('theme-toggle-btn'),
  hostingBtn: document.getElementById('hosting-btn'),
  hostingSection: document.getElementById('hosting-section'),

  compareStage: document.getElementById('compare-stage'),
  topologyCaption: document.getElementById('topology-caption'),
  topoBaseLabel: document.getElementById('topo-base-label'),
  topoHeadLabel: document.getElementById('topo-head-label'),
  topoScopeLabel: document.getElementById('topo-scope-label'),

  form: document.getElementById('review-form'),
  repoInput: document.getElementById('repo-input'),
  repoKbdHint: document.getElementById('repo-kbd-hint'),
  clearRepoBtn: document.getElementById('clear-repo-btn'),
  loadRepoBtn: document.getElementById('load-repo-btn'),
  loadRepoBtnText: document.getElementById('load-repo-btn-text'),
  repoStatus: document.getElementById('repo-status'),

  compareBaseDefault: document.getElementById('compare-base-default'),
  resetBaseBtn: document.getElementById('reset-base-btn'),
  swapBranchesBtn: document.getElementById('swap-branches-btn'),
  branchStage: document.getElementById('branch-stage'),
  prStage: document.getElementById('pr-stage'),
  prCard: document.getElementById('pr-card'),
  workbench: document.getElementById('workbench'),
  openReportBtn: document.getElementById('open-report-btn'),
  reportFile: document.getElementById('report-file'),
  branchCountHint: document.getElementById('branch-count-hint'),
  preflightBanner: document.getElementById('preflight-banner'),

  settingsBtn: document.getElementById('settings-btn'),
  engineDot: document.getElementById('engine-dot'),
  engineSummaryText: document.getElementById('engine-summary-text'),
  engineFixBtn: document.getElementById('engine-fix-btn'),
  enginePrefNote: document.getElementById('engine-pref-note'),

  settingsDialog: document.getElementById('settings-dialog'),
  settingsForm: document.getElementById('settings-form'),
  settingsCloseBtn: document.getElementById('settings-close-btn'),
  settingsNotice: document.getElementById('settings-notice'),
  settingsCancelBtn: document.getElementById('settings-cancel-btn'),
  settingsResetBtn: document.getElementById('settings-reset-btn'),
  settingsSaveBtn: document.getElementById('settings-save-btn'),
  guideCodex: document.getElementById('guide-codex'),
  guideAuto: document.getElementById('guide-auto'),
  modelInput: document.getElementById('model-input'),
  modelError: document.getElementById('model-error'),
  startReviewBtn: document.getElementById('start-review-btn'),
  startReviewSpinner: document.getElementById('start-review-spinner'),
  startReviewText: document.getElementById('start-review-text'),
  resultSection: document.getElementById('result-section')
}

const engineEls = Object.fromEntries(
  ['codex', 'auto'].map(mode => [
    mode,
    {
      option: document.getElementById(`engine-option-${mode}`),
      radio: document.getElementById(`engine-radio-${mode}`),
      dot: document.getElementById(`engine-state-dot-${mode}`),
      state: document.getElementById(`engine-state-${mode}`),
      detail: document.getElementById(`engine-detail-${mode}`),
      model: document.getElementById(`engine-model-${mode}`)
    }
  ])
)

function clearElement(node) {
  while (node.firstChild) node.removeChild(node.firstChild)
}

function createNode(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function createSvgIcon(paths, size = 15, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)

  for (const item of paths) {
    const child = document.createElementNS(SVG_NS, item.tag ?? 'path')
    for (const [k, v] of Object.entries(item.attrs)) {
      child.setAttribute(k, v)
    }
    svg.appendChild(child)
  }
  return svg
}

function makeCheckIcon(size = 14, className = '') {
  return createSvgIcon(
    [{ attrs: { d: 'M3.5 8.2L6.6 11.3L12.7 4.8', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } }],
    size,
    className
  )
}

function makeAlertIcon(size = 15) {
  return createSvgIcon(
    [
      { attrs: { d: 'M8 2.2L14 13H2L8 2.2Z', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linejoin': 'round' } },
      { attrs: { d: 'M8 6.2V9.3', stroke: 'currentColor', 'stroke-width': '1.45', 'stroke-linecap': 'round' } },
      { tag: 'circle', attrs: { cx: '8', cy: '11.2', r: '0.8', fill: 'currentColor' } }
    ],
    size
  )
}

function makeErrorIcon(size = 15) {
  return createSvgIcon(
    [
      { tag: 'circle', attrs: { cx: '8', cy: '8', r: '6', stroke: 'currentColor', 'stroke-width': '1.4' } },
      { attrs: { d: 'M5.8 5.8L10.2 10.2M10.2 5.8L5.8 10.2', stroke: 'currentColor', 'stroke-width': '1.45', 'stroke-linecap': 'round' } }
    ],
    size
  )
}

function makeInfoIcon(size = 15) {
  return createSvgIcon(
    [
      { tag: 'circle', attrs: { cx: '8', cy: '8', r: '6', stroke: 'currentColor', 'stroke-width': '1.4' } },
      { attrs: { d: 'M8 7.3V11', stroke: 'currentColor', 'stroke-width': '1.45', 'stroke-linecap': 'round' } },
      { tag: 'circle', attrs: { cx: '8', cy: '5.1', r: '0.8', fill: 'currentColor' } }
    ],
    size
  )
}

function makeExternalIcon(size = 12) {
  return createSvgIcon(
    [
      { attrs: { d: 'M9.5 2.5H13.5V6.5', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } },
      { attrs: { d: 'M7 9L13.5 2.5', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round' } },
      { attrs: { d: 'M12.5 9.2V12.5A1 1 0 0 1 11.5 13.5H3.5A1 1 0 0 1 2.5 12.5V4.5A1 1 0 0 1 3.5 3.5H6.8', stroke: 'currentColor', 'stroke-width': '1.35', 'stroke-linecap': 'round' } }
    ],
    size
  )
}

function makeSearchIcon(size = 14, className = '') {
  return createSvgIcon(
    [
      { tag: 'circle', attrs: { cx: '7', cy: '7', r: '4.5', stroke: 'currentColor', 'stroke-width': '1.4' } },
      { attrs: { d: 'M10.4 10.4L13.5 13.5', stroke: 'currentColor', 'stroke-width': '1.45', 'stroke-linecap': 'round' } }
    ],
    size,
    className
  )
}

function makeCopyIcon(size = 13) {
  return createSvgIcon(
    [
      { tag: 'rect', attrs: { x: '5.5', y: '5.5', width: '7.5', height: '7.5', rx: '1.5', stroke: 'currentColor', 'stroke-width': '1.35' } },
      { attrs: { d: 'M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5', stroke: 'currentColor', 'stroke-width': '1.35', 'stroke-linecap': 'round' } }
    ],
    size
  )
}

function makeChevronRightIcon(size = 14, className = '') {
  return createSvgIcon(
    [{ attrs: { d: 'M6 4L10 8L6 12', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } }],
    size,
    className
  )
}

function makeFileIcon(size = 13) {
  return createSvgIcon(
    [
      { attrs: { d: 'M4 2.25h5.25L12.5 5.5v8.25a.75.75 0 0 1-.75.75H4.25a.75.75 0 0 1-.75-.75V3a.75.75 0 0 1 .5-.75Z', stroke: 'currentColor', 'stroke-width': '1.3', 'stroke-linejoin': 'round' } },
      { attrs: { d: 'M9 2.5V5.75H12.25', stroke: 'currentColor', 'stroke-width': '1.3', 'stroke-linejoin': 'round' } }
    ],
    size
  )
}

// 外链只接受 pr.js 生成的固定 github.com 地址，且始终新窗口、无 referrer。
function makeExtLink(href, label, className, icon = true) {
  const link = document.createElement('a')
  if (className) link.className = className
  if (typeof href === 'string' && href.startsWith('https://github.com/')) {
    link.href = href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
  }
  link.appendChild(createNode('span', '', label))
  if (icon) link.appendChild(makeExternalIcon(12))
  return link
}

function shortSha(sha) {
  return typeof sha === 'string' && sha.length >= 7 ? sha.slice(0, 7) : ''
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatElapsed(seconds) {
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`
}

// Theme Management
function readStoredTheme() {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // Ignore storage errors in restricted environments.
  }
  return 'dark'
}

function applyTheme(theme, persist = false) {
  state.theme = theme === 'light' ? 'light' : 'dark'
  document.documentElement.classList.add('is-theme-switching')
  document.documentElement.dataset.theme = state.theme
  el.themeToggleBtn.setAttribute('aria-label', state.theme === 'dark' ? '切换浅色主题' : '切换深色主题')
  el.themeToggleBtn.setAttribute('title', state.theme === 'dark' ? '切换浅色主题' : '切换深色主题')
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      document.documentElement.classList.remove('is-theme-switching')
    })
  })
  if (persist) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, state.theme)
    } catch {
      // Ignore storage errors.
    }
  }
}

// Model preference: only the engine and model ID are stored, never credentials or endpoints.
const PREF_STORAGE_KEY = 'opencr-model-pref-v1'
const MODES = ['codex', 'auto']
const MAX_MODEL_ID_LENGTH = 128
const MODEL_PATTERNS = {
  codex: /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/,
  auto: /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/
}

function looksLikeSecret(value) {
  return (
    /^(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/i.test(value) ||
    /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}/.test(value) ||
    /^github_pat_/i.test(value) ||
    /^xox[a-z]-/i.test(value) ||
    /^AIza[A-Za-z0-9_-]{20,}/.test(value) ||
    /^AKIA[A-Z0-9]{12,}/.test(value) ||
    /bearer/i.test(value) ||
    (/^[A-Za-z0-9+_=-]{40,}$/.test(value) && !/[-._]/.test(value))
  )
}

function checkModelId(mode, raw) {
  const value = String(raw ?? '').trim()
  if (!value) return { ok: true, value: '' }
  if (value.length > MAX_MODEL_ID_LENGTH) {
    return { ok: false, message: `模型 ID 不能超过 ${MAX_MODEL_ID_LENGTH} 个字符` }
  }
  if (looksLikeSecret(value)) {
    return { ok: false, message: '这看起来像密钥，请只填写模型名称' }
  }
  if (!MODEL_PATTERNS[mode].test(value) || value.includes('..') || value.includes('//')) {
    return {
      ok: false,
      message:
        mode === 'codex'
          ? 'Codex 模型 ID 仅支持字母、数字、点、下划线和连字符'
          : 'API 模型 ID 仅支持字母、数字及 . _ - : / @ + 字符'
    }
  }
  return { ok: true, value }
}

function emptyPref() {
  return { mode: null, models: { codex: '', auto: '' } }
}

function loadPreference() {
  let raw = null
  try {
    raw = window.localStorage.getItem(PREF_STORAGE_KEY)
  } catch {
    state.storageOk = false
    return { pref: emptyPref(), notice: '' }
  }
  if (raw === null) return { pref: emptyPref(), notice: '' }
  try {
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.v !== 1) throw new Error('shape')
    const pref = emptyPref()
    if (data.mode !== null && data.mode !== undefined) {
      if (!MODES.includes(data.mode)) throw new Error('mode')
      pref.mode = data.mode
    }
    let dropped = false
    const models = data.models && typeof data.models === 'object' ? data.models : {}
    for (const mode of MODES) {
      const value = models[mode]
      if (value === undefined || value === '') continue
      const result = typeof value === 'string' ? checkModelId(mode, value) : { ok: false }
      if (result.ok) pref.models[mode] = result.value
      else dropped = true
    }
    return { pref, notice: dropped ? '已忽略本地偏好中无效的模型 ID。' : '' }
  } catch {
    try {
      window.localStorage.removeItem(PREF_STORAGE_KEY)
    } catch {
      // Storage may be read-only; the in-memory defaults still apply.
    }
    return { pref: emptyPref(), notice: '本地模型偏好已损坏，已恢复为服务端默认。' }
  }
}

function persistPreference(pref, clear) {
  try {
    if (clear) {
      window.localStorage.removeItem(PREF_STORAGE_KEY)
    } else {
      window.localStorage.setItem(PREF_STORAGE_KEY, JSON.stringify({ v: 1, mode: pref.mode, models: pref.models }))
    }
    state.storageOk = true
    return true
  } catch {
    state.storageOk = false
    return false
  }
}

function currentMode() {
  return state.pref.mode ?? state.config?.defaultMode ?? 'codex'
}

function currentModel(mode = currentMode()) {
  return state.pref.models[mode] || ''
}

function modeStatus(mode) {
  return state.config?.modes?.[mode] ?? null
}

function normalizeRepoCandidate(raw) {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 240) return null
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      if (url.hostname.toLowerCase() !== 'github.com' || url.port || url.username || url.password || url.search || url.hash) {
        return null
      }
      const parts = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
      if (parts.length !== 2) return null
      const owner = parts[0]
      const repo = parts[1].endsWith('.git') && parts[1].length > 4 ? parts[1].slice(0, -4) : parts[1]
      if (/^[A-Za-z0-9._-]+$/.test(owner) && /^[A-Za-z0-9._-]+$/.test(repo) && !/^\.{1,2}$/.test(owner) && !/^\.{1,2}$/.test(repo)) {
        return `${owner}/${repo}`
      }
    } catch {
      return null
    }
    return null
  }
  if (trimmed.includes('://') || trimmed.includes('@') || /\s/.test(trimmed)) return null
  const parts = trimmed.replace(/^\/+|\/+$/g, '').split('/')
  if (parts.length !== 2) return null
  const [owner, repo] = parts
  if (/^[A-Za-z0-9._-]+$/.test(owner) && /^[A-Za-z0-9._-]+$/.test(repo) && !/^\.{1,2}$/.test(owner) && !/^\.{1,2}$/.test(repo)) {
    return `${owner}/${repo}`
  }
  return null
}

// 地址栏同时接受仓库地址与 PR 地址；key 用于判断“已加载/加载中”是否仍对应当前输入。
function parseInput(raw) {
  const pull = parsePullUrl(raw)
  if (pull) return { kind: 'pr', repo: pull.repo, number: pull.number, key: `${pull.repo}#${pull.number}`.toLowerCase() }
  const repo = normalizeRepoCandidate(raw)
  return repo ? { kind: 'repo', repo, key: repo.toLowerCase() } : null
}

function loadedKey() {
  if (state.repo) return state.repo.repo.toLowerCase()
  if (state.pr) return `${state.pr.repo}#${state.pr.number}`.toLowerCase()
  return null
}

function hasLoaded() {
  return Boolean(state.repo || state.pr)
}

function getBranchByName(name) {
  if (!state.repo || !name) return null
  return state.repo.branches.find(b => b.name === name) ?? null
}

function getClientPreflightIssue() {
  if (!state.repo || !state.baseBranch || !state.headBranch) return null
  if (state.baseBranch === state.headBranch) {
    return '基准分支与待审分支相同，无新增改动（不会调用模型）'
  }
  const baseObj = getBranchByName(state.baseBranch)
  const headObj = getBranchByName(state.headBranch)
  if (baseObj && headObj && baseObj.sha === headObj.sha) {
    return `两个分支指向同一提交（${shortSha(baseObj.sha)}），无新增改动（不会调用模型）`
  }
  return null
}

// Accessible keyboard-first branch combobox
function createBranchCombobox(config) {
  const root = document.getElementById(config.rootId)
  const input = document.getElementById(config.inputId)
  const toggle = document.getElementById(config.toggleId)
  const dropdown = document.getElementById(config.dropdownId)
  const listbox = document.getElementById(config.listboxId)
  const footer = document.getElementById(config.footerId)

  let isOpen = false
  let activeIndex = -1
  let filtered = []
  let query = ''

  function getSelectedName() {
    return config.getValue()
  }

  function setDisabled(disabled) {
    input.disabled = disabled
    toggle.disabled = disabled
    if (disabled) close(false)
  }

  function syncInputToSelected() {
    input.value = getSelectedName()
    query = ''
  }

  function computeFiltered() {
    const branches = state.repo?.branches ?? []
    const needle = query.trim().toLowerCase()
    filtered = needle ? branches.filter(b => b.name.toLowerCase().includes(needle)) : branches.slice()
    if (activeIndex >= filtered.length) {
      activeIndex = filtered.length > 0 ? 0 : -1
    }
  }

  function renderList() {
    computeFiltered()
    clearElement(listbox)
    const selectedName = getSelectedName()
    const baseObj = getBranchByName(state.baseBranch)

    if (filtered.length === 0) {
      listbox.appendChild(createNode('li', 'combobox-empty', state.repo ? '已加载分支中无匹配项' : '请先加载仓库'))
      input.removeAttribute('aria-activedescendant')
    } else {
      filtered.forEach((branch, idx) => {
        const li = document.createElement('li')
        li.id = `${config.listboxId}-opt-${idx}`
        li.className = 'combobox-option' + (idx === activeIndex ? ' is-active' : '')
        li.setAttribute('role', 'option')
        li.setAttribute('aria-selected', branch.name === selectedName ? 'true' : 'false')

        const left = createNode('span', 'option-left')
        left.appendChild(makeCheckIcon(14, 'option-check'))
        left.appendChild(createNode('span', 'option-name', branch.name))

        const right = createNode('span', 'option-right')
        if (state.repo && branch.name === state.repo.defaultBranch) {
          right.appendChild(createNode('span', 'option-tag', '默认'))
        }
        if (config.role === 'head' && baseObj && branch.name !== baseObj.name && branch.sha === baseObj.sha) {
          right.appendChild(createNode('span', 'option-tag is-same', '同基准'))
        }
        right.appendChild(createNode('span', 'option-sha', shortSha(branch.sha)))

        li.appendChild(left)
        li.appendChild(right)

        li.addEventListener('mousedown', event => {
          event.preventDefault()
          selectBranch(branch.name)
        })
        li.addEventListener('mouseenter', () => {
          activeIndex = idx
          updateActiveDescendant()
        })

        listbox.appendChild(li)
      })
      updateActiveDescendant()
    }

    renderFooter()
  }

  function updateActiveDescendant() {
    const options = listbox.querySelectorAll('.combobox-option')
    options.forEach((opt, i) => {
      opt.classList.toggle('is-active', i === activeIndex)
    })
    if (activeIndex >= 0 && activeIndex < options.length) {
      const activeEl = options[activeIndex]
      input.setAttribute('aria-activedescendant', activeEl.id)
      if (typeof activeEl.scrollIntoView === 'function') {
        activeEl.scrollIntoView({ block: 'nearest' })
      }
    } else {
      input.removeAttribute('aria-activedescendant')
    }
  }

  function renderFooter() {
    clearElement(footer)
    if (!state.repo) {
      footer.hidden = true
      return
    }
    const actions = []
    const trimmedQuery = query.trim()
    const exactExists = trimmedQuery && state.repo.branches.some(b => b.name === trimmedQuery)

    if (trimmedQuery && !exactExists) {
      const lookupBtn = createNode(
        'button',
        'dropdown-action-btn',
        state.lookupBusy ? '正在向 GitHub 查询…' : `精确查找远端分支 “${trimmedQuery}”`
      )
      lookupBtn.type = 'button'
      lookupBtn.disabled = state.lookupBusy
      lookupBtn.addEventListener('mousedown', event => {
        event.preventDefault()
        lookupExactBranch(trimmedQuery, name => {
          config.onSelect(name)
          close(false)
        }, config.role)
      })
      actions.push(lookupBtn)
    }

    if (state.repo.pagination?.hasMore) {
      const moreBtn = createNode(
        'button',
        'dropdown-action-btn',
        state.loadingMoreBranches
          ? '正在加载更多分支…'
          : `加载更多分支（已加载 ${state.repo.branches.length} 个）`
      )
      moreBtn.type = 'button'
      moreBtn.disabled = state.loadingMoreBranches
      moreBtn.addEventListener('mousedown', event => {
        event.preventDefault()
        loadMoreBranches()
      })
      actions.push(moreBtn)
    }

    if (actions.length === 0) {
      footer.hidden = true
    } else {
      actions.forEach(btn => footer.appendChild(btn))
      footer.hidden = false
    }
  }

  function open(resetQuery = false) {
    if (input.disabled || !state.repo) return
    if (resetQuery) {
      query = ''
      cancelLookupFor(config.role)
    }
    isOpen = true
    dropdown.hidden = false
    input.setAttribute('aria-expanded', 'true')
    computeFiltered()
    const selectedIdx = filtered.findIndex(b => b.name === getSelectedName())
    activeIndex = selectedIdx >= 0 ? selectedIdx : filtered.length > 0 ? 0 : -1
    renderList()
  }

  function close(restoreSelected = true) {
    if (!isOpen) return
    isOpen = false
    dropdown.hidden = true
    input.setAttribute('aria-expanded', 'false')
    input.removeAttribute('aria-activedescendant')
    if (restoreSelected) {
      // 放弃下拉（Esc、Tab、点外部、收起）即放弃尚未返回的精确查找，迟到的结果不会改动选择。
      cancelLookupFor(config.role)
      syncInputToSelected()
    }
  }

  function selectBranch(name) {
    cancelLookup()
    config.onSelect(name)
    query = ''
    input.value = name
    close(false)
    renderUI()
  }

  input.addEventListener('focus', () => {
    if (!state.repo || input.disabled) return
    input.select()
    open(true)
  })

  input.addEventListener('input', () => {
    query = input.value
    if (state.lookupBusy && state.lookupRole === config.role && query.trim() !== state.lookupRef) cancelLookup()
    if (!isOpen) open(false)
    else {
      activeIndex = 0
      renderList()
    }
  })

  input.addEventListener('keydown', event => {
    if (input.disabled) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!isOpen) {
        open(true)
        return
      }
      if (filtered.length > 0) {
        activeIndex = (activeIndex + 1) % filtered.length
        updateActiveDescendant()
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!isOpen) {
        open(true)
        return
      }
      if (filtered.length > 0) {
        activeIndex = activeIndex <= 0 ? filtered.length - 1 : activeIndex - 1
        updateActiveDescendant()
      }
    } else if (event.key === 'Home' && isOpen && filtered.length > 0) {
      event.preventDefault()
      activeIndex = 0
      updateActiveDescendant()
    } else if (event.key === 'End' && isOpen && filtered.length > 0) {
      event.preventDefault()
      activeIndex = filtered.length - 1
      updateActiveDescendant()
    } else if (event.key === 'Enter' && isOpen) {
      event.preventDefault()
      if (activeIndex >= 0 && activeIndex < filtered.length) {
        selectBranch(filtered[activeIndex].name)
      } else if (query.trim()) {
        lookupExactBranch(query.trim(), name => {
          config.onSelect(name)
          close(false)
        }, config.role)
      }
    } else if (event.key === 'Escape' && isOpen) {
      event.preventDefault()
      close(true)
    } else if (event.key === 'Tab' && isOpen) {
      close(true)
    }
  })

  toggle.addEventListener('click', () => {
    if (input.disabled) return
    if (isOpen) {
      close(true)
    } else {
      input.focus()
      open(true)
    }
  })

  document.addEventListener('mousedown', event => {
    if (isOpen && !root.contains(event.target)) {
      close(true)
    }
  })

  return {
    setDisabled,
    syncInputToSelected,
    refreshIfOpen() {
      if (isOpen) renderList()
    },
    focus() {
      input.focus()
    }
  }
}

const headCombobox = createBranchCombobox({
  role: 'head',
  rootId: 'head-combobox',
  inputId: 'head-branch-input',
  toggleId: 'head-branch-toggle',
  dropdownId: 'head-branch-dropdown',
  listboxId: 'head-branch-listbox',
  footerId: 'head-branch-footer',
  getValue: () => state.headBranch,
  onSelect: name => {
    applyBranchChange(state.baseBranch, name)
  }
})

const baseCombobox = createBranchCombobox({
  role: 'base',
  rootId: 'base-combobox',
  inputId: 'base-branch-input',
  toggleId: 'base-branch-toggle',
  dropdownId: 'base-branch-dropdown',
  listboxId: 'base-branch-listbox',
  footerId: 'base-branch-footer',
  getValue: () => state.baseBranch,
  onSelect: name => {
    applyBranchChange(name, state.headBranch)
  }
})

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options)
  let payload = null
  try {
    payload = await res.json()
  } catch {
    payload = null
  }
  if (!res.ok) {
    const message = typeof payload?.message === 'string' ? payload.message : `请求失败（HTTP ${res.status}）`
    throw Object.assign(new Error(message), { status: res.status, payload })
  }
  return payload
}

function stopReviewTimer() {
  if (state.reviewTimerId !== null) {
    clearInterval(state.reviewTimerId)
    state.reviewTimerId = null
  }
}

function clearReviewResult() {
  state.reviewing = false
  state.reviewRequestSeq += 1
  stopReviewTimer()
  state.reviewResult = null
  state.severityFilter = 'all'
  state.findingQuery = ''
}

function applyBranchChange(nextBase, nextHead) {
  if (nextBase === state.baseBranch && nextHead === state.headBranch) {
    return false
  }
  state.baseBranch = nextBase
  state.headBranch = nextHead
  cancelLookup()
  clearReviewResult()
  return true
}

function abortPendingRepoLoad() {
  if (state.repoAbort) {
    state.repoAbort.abort()
    state.repoAbort = null
  }
  state.repoRequestSeq += 1
  state.repoLoading = false
  state.repoLoadingTarget = ''
}

function resetRepoState() {
  state.repo = null
  state.pr = null
  state.prStale = false
  state.repoError = null
  state.baseBranch = ''
  state.headBranch = ''
  state.loadingMoreBranches = false
  cancelLookup()
  clearReviewResult()
  headCombobox.syncInputToSelected()
  baseCombobox.syncInputToSelected()
}

async function loadRepository(rawInput, force = false) {
  const input = parseInput(rawInput.trim())
  if (!input) {
    if (force) {
      abortPendingRepoLoad()
      resetRepoState()
      state.repoError = '请输入有效的 GitHub 仓库地址或 PR 地址（owner/repo、https://github.com/owner/repo 或 …/pull/123）'
      renderUI()
    }
    return
  }

  if (!force && ((hasLoaded() && loadedKey() === input.key && !state.repoError) || (state.repoLoading && state.repoLoadingTarget === input.key))) {
    return
  }

  abortPendingRepoLoad()
  const controller = new AbortController()
  state.repoAbort = controller
  const reqSeq = state.repoRequestSeq

  resetRepoState()
  state.repoLoading = true
  state.repoLoadingTarget = input.key
  renderUI()

  try {
    const url =
      input.kind === 'pr'
        ? `/api/pr?url=${encodeURIComponent(`https://github.com/${input.repo}/pull/${input.number}`)}`
        : `/api/repo?repo=${encodeURIComponent(input.repo)}`
    const data = await fetchJson(url, { signal: controller.signal })
    if (reqSeq !== state.repoRequestSeq) return
    if (input.kind === 'pr' && (data?.number !== input.number || String(data?.repo).toLowerCase() !== input.repo.toLowerCase())) {
      throw new Error('服务端返回的 PR 与输入不一致，已丢弃')
    }

    state.repoAbort = null
    if (input.kind === 'pr') state.pr = data
    else state.repo = data
    state.repoLoading = false
    state.repoLoadingTarget = ''
    state.repoError = null
    state.baseBranch = input.kind === 'repo' ? (data.defaultBranch ?? '') : ''
    state.headBranch = ''
    headCombobox.syncInputToSelected()
    baseCombobox.syncInputToSelected()
    renderUI()
  } catch (error) {
    if (error?.name === 'AbortError' || reqSeq !== state.repoRequestSeq) return
    state.repoAbort = null
    state.repoLoading = false
    state.repoLoadingTarget = ''
    state.repoError = error instanceof Error ? error.message : '读取失败，请稍后重试'
    renderUI()
  }
}

async function loadMoreBranches() {
  if (!state.repo || !state.repo.pagination?.hasMore || state.loadingMoreBranches) return
  const targetRepo = state.repo.repo
  const targetPage = state.repo.pagination.nextPage
  const reqSeq = state.repoRequestSeq
  state.loadingMoreBranches = true
  headCombobox.refreshIfOpen()
  baseCombobox.refreshIfOpen()

  try {
    const data = await fetchJson(
      `/api/branches?repo=${encodeURIComponent(targetRepo)}&page=${encodeURIComponent(String(targetPage))}`
    )
    if (reqSeq !== state.repoRequestSeq || !state.repo || state.repo.repo !== targetRepo) return

    const map = new Map(state.repo.branches.map(b => [b.name, b]))
    for (const item of data.branches ?? []) {
      map.set(item.name, item)
    }
    const defaultBranch = state.repo.defaultBranch
    state.repo.branches = [...map.values()].sort((a, b) => {
      if (a.name === defaultBranch) return -1
      if (b.name === defaultBranch) return 1
      return a.name.localeCompare(b.name)
    })
    state.repo.pagination = {
      loadedPages: (state.repo.pagination.loadedPages ?? 1) + 1,
      hasMore: Boolean(data.pagination?.hasMore),
      nextPage: data.pagination?.nextPage ?? null
    }
  } catch (error) {
    state.repoError = error instanceof Error ? error.message : '加载更多分支失败'
  } finally {
    if (reqSeq === state.repoRequestSeq) {
      state.loadingMoreBranches = false
      renderUI()
      headCombobox.refreshIfOpen()
      baseCombobox.refreshIfOpen()
    }
  }
}

// 放弃尚未返回的精确查找：代次加一使迟到的响应不再生效，并立即释放“查询中”状态。
function cancelLookup() {
  if (!state.lookupBusy) return
  state.lookupSeq += 1
  state.lookupBusy = false
  state.lookupRef = ''
  state.lookupRole = ''
  renderControls()
  headCombobox.refreshIfOpen()
  baseCombobox.refreshIfOpen()
}

function cancelLookupFor(role) {
  if (state.lookupBusy && state.lookupRole === role) cancelLookup()
}

// 精确查找期间不允许开始审查（界面上选中的仍是旧分支），结果只在仍是最新一次查询时才生效：
// 已有审查结果只会因用户真正切换到有效分支而清除，过时、取消或失败的查询从不触碰当前选择与结果。
async function lookupExactBranch(refName, onFound, role) {
  if (!state.repo || state.reviewing) return
  if (state.lookupBusy && state.lookupRole === role && state.lookupRef === refName) return
  if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(refName)) {
    state.repoError = '分支名包含无效字符'
    renderUI()
    return
  }
  const targetRepo = state.repo.repo
  const reqSeq = state.repoRequestSeq
  const seq = ++state.lookupSeq
  state.lookupBusy = true
  state.lookupRef = refName
  state.lookupRole = role ?? ''
  renderControls()
  headCombobox.refreshIfOpen()
  baseCombobox.refreshIfOpen()
  const current = () =>
    seq === state.lookupSeq && reqSeq === state.repoRequestSeq && state.repo?.repo === targetRepo && !state.reviewing

  try {
    const item = await fetchJson(
      `/api/branch?repo=${encodeURIComponent(targetRepo)}&ref=${encodeURIComponent(refName)}`
    )
    if (!current()) return
    if (item?.name !== refName || typeof item.sha !== 'string') throw new Error('服务端返回的分支与查询不一致，已丢弃')

    if (!state.repo.branches.some(b => b.name === item.name)) {
      state.repo.branches.push(item)
    }
    // 先释放查询状态，再应用选择：applyBranchChange 只会在分支真正变化时清除已有结果。
    state.lookupBusy = false
    state.lookupRef = ''
    state.lookupRole = ''
    onFound(item.name)
    state.repoError = null
    headCombobox.syncInputToSelected()
    baseCombobox.syncInputToSelected()
  } catch (error) {
    if (current()) {
      state.repoError = error instanceof Error ? error.message : '未找到该分支'
    }
  } finally {
    if (seq === state.lookupSeq && reqSeq === state.repoRequestSeq) {
      state.lookupBusy = false
      state.lookupRef = ''
      state.lookupRole = ''
      renderUI()
      headCombobox.refreshIfOpen()
      baseCombobox.refreshIfOpen()
    }
  }
}

async function triggerReview() {
  if (state.localReport || state.reviewing || state.repoLoading || state.lookupBusy) return
  const pr = state.pr
  if (pr ? state.prStale : !state.repo || !state.baseBranch || !state.headBranch || getClientPreflightIssue()) return
  const mode = currentMode()
  if (!modeStatus(mode)?.available) return

  const reqSeq = ++state.reviewRequestSeq
  const repoName = pr ? pr.repo : state.repo.repo
  const base = pr ? pr.base.ref : state.baseBranch
  const head = pr ? pr.head.ref : state.headBranch
  const model = currentModel(mode)

  // PR 按编号与已读取的两个固定 SHA 提交；服务端会重新核对，变化时拒绝并要求刷新。
  const payload = pr
    ? { repo: repoName, pr: pr.number, baseSha: pr.base.sha, headSha: pr.head.sha, mode }
    : { repo: repoName, base, head, mode }
  if (model) payload.model = model

  state.reviewing = true
  state.severityFilter = 'all'
  state.findingQuery = ''
  state.reviewStartedAt = Date.now()
  state.reviewResult = {
    kind: 'loading',
    repo: repoName,
    base,
    head,
    mode,
    pr
  }
  stopReviewTimer()
  state.reviewTimerId = setInterval(() => {
    const elapsedEl = document.getElementById('review-elapsed')
    if (elapsedEl) {
      const secs = Math.max(0, Math.floor((Date.now() - state.reviewStartedAt) / 1000))
      elapsedEl.textContent = formatElapsed(secs)
    }
  }, 1000)

  renderUI()
  el.resultSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' })

  try {
    const data = await fetchJson('/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
    if (reqSeq !== state.reviewRequestSeq) return

    if (data.status === 'no_diff') {
      state.reviewResult = {
        kind: 'no_diff',
        repo: repoName,
        base: data.baseRef ?? base,
        head: data.headRef ?? head,
        baseSha: data.baseSha ?? '',
        headSha: data.headSha ?? '',
        message: data.message ?? '无增量变更，未调用模型',
        pr
      }
    } else if (data.report) {
      state.reviewResult = {
        kind: 'report',
        exitCode: data.exitCode ?? 0,
        baseRef: data.baseRef ?? base,
        headRef: data.headRef ?? head,
        report: data.report,
        pr
      }
    } else {
      state.reviewResult = {
        kind: 'error',
        message: '服务端返回了无法识别的审查结果'
      }
    }
  } catch (error) {
    if (reqSeq !== state.reviewRequestSeq) return
    if (pr && error?.status === 409 && error.payload?.status === 'stale') {
      state.prStale = true
      state.reviewResult = null
    } else {
      state.reviewResult = {
        kind: 'error',
        message: error instanceof Error ? error.message : '代码审查失败，请重试'
      }
    }
  } finally {
    if (reqSeq === state.reviewRequestSeq) {
      state.reviewing = false
      stopReviewTimer()
      renderUI()
    }
  }
}

// 打开本地 openCR JSON 报告：只在浏览器内读取与校验，不上传、不保存、不调用模型。
async function openReportFile(file) {
  if (!file || state.reviewing) return
  let outcome
  if (file.size > MAX_REPORT_BYTES) {
    outcome = { ok: false, message: `文件超过 ${formatBytes(MAX_REPORT_BYTES)}，不是 openCR 报告` }
  } else {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      outcome = validateReport(JSON.parse(text))
    } catch {
      outcome = { ok: false, message: '文件不是有效的 UTF-8 JSON' }
    }
  }
  // 进入独立只读查看态：新建表单被隐藏，已有的仓库/PR 输入与结果原样保留。
  state.severityFilter = 'all'
  state.findingQuery = ''
  state.view = 'review'
  state.hostedReport = null
  hosting.close()
  state.localReport = outcome.ok
    ? { report: outcome.report, exitCode: outcome.report.status === 'incomplete' ? 2 : 0 }
    : { error: outcome.message }
  renderUI()
  window.scrollTo(0, 0)
}

function closeLocalReport() {
  state.localReport = null
  state.severityFilter = 'all'
  state.findingQuery = ''
  renderUI()
  window.scrollTo(0, 0)
}

// Render: Environment Popover
function renderHeader() {
  const cfg = state.config
  if (!cfg) return

  const anyReady = Boolean(cfg.modes?.codex?.available || cfg.modes?.auto?.available)
  el.envLedDot.className = 'led-dot ' + (anyReady ? 'is-ready' : 'is-warn')
  const viaGh = cfg.github?.client === 'gh'
  el.envStatusLabel.textContent = viaGh ? 'GitHub · gh' : cfg.github?.tokenConfigured ? 'GitHub 已授权' : 'GitHub 匿名'

  el.envGithubDetail.textContent = viaGh
    ? '本机 gh 只读公开仓库与 PR（服务端显式开启，不读取令牌）'
    : cfg.github?.tokenConfigured
      ? '已配置服务端只读令牌（高限额 / 支持私有库）'
      : '匿名模式（60 次/小时，仅公开仓库）'
  el.envCodexDetail.textContent = cfg.modes.codex.detail
  el.envAutoDetail.textContent = cfg.modes.auto.detail
}

// Render: Repo Strip Status (non-redundant metadata + clickable sample entry when empty)
function renderRepoStatus() {
  const container = el.repoStatus
  clearElement(container)
  container.className = 'repo-status'

  const hasText = el.repoInput.value.trim().length > 0
  el.clearRepoBtn.hidden = !hasText || state.reviewing
  el.repoKbdHint.hidden = hasText || document.activeElement === el.repoInput
  const typed = parseInput(el.repoInput.value)
  el.loadRepoBtnText.textContent = state.repoLoading
    ? '读取中…'
    : hasLoaded()
      ? '刷新'
      : typed?.kind === 'pr'
        ? '读取 PR'
        : '读取分支'

  if (state.repoLoading) {
    container.classList.add('is-loading')
    container.appendChild(createNode('span', 'spinner'))
    const loadingPr = state.repoLoadingTarget.includes('#')
    container.appendChild(createNode('span', '', loadingPr ? '正在向 GitHub 读取 PR 信息…' : '正在向 GitHub 读取仓库与分支列表…'))
    return
  }

  if (state.repoError && !hasLoaded()) {
    container.classList.add('is-error')
    container.appendChild(createNode('span', '', state.repoError))
    const retryBtn = createNode('button', 'text-action-btn', '重试')
    retryBtn.type = 'button'
    retryBtn.addEventListener('click', () => loadRepository(el.repoInput.value, true))
    container.appendChild(retryBtn)
    return
  }

  if (state.pr) {
    container.classList.add('is-loaded')
    const group = createNode('span', 'repo-meta-group')
    group.appendChild(createNode('span', 'repo-meta-item', 'PR 模式 · 无需选分支'))
    const prHref = pullUrl(state.pr.repo, state.pr.number)
    if (prHref) {
      group.appendChild(createNode('span', 'repo-meta-sep', '·'))
      group.appendChild(makeExtLink(prHref, 'GitHub', 'repo-ext-link'))
    }
    container.appendChild(group)
    if (state.repoError) container.appendChild(createNode('span', 'repo-inline-err', state.repoError))
    return
  }

  if (!state.repo) {
    container.appendChild(createNode('span', 'status-hint-text', '粘贴仓库或 PR 地址自动读取'))
    container.appendChild(createNode('span', 'repo-meta-sep', '·'))
    const sampleBtn = createNode('button', 'sample-repo-btn mono-text', `试试 ${SAMPLE_REPO}`)
    sampleBtn.id = 'sample-repo-btn'
    sampleBtn.type = 'button'
    sampleBtn.disabled = state.reviewing
    sampleBtn.addEventListener('click', () => {
      clearTimeout(repoDebounceTimer)
      el.repoInput.value = SAMPLE_REPO
      state.repoInputRaw = SAMPLE_REPO
      loadRepository(SAMPLE_REPO, true)
    })
    container.appendChild(sampleBtn)
    return
  }

  container.classList.add('is-loaded')
  const metaGroup = createNode('span', 'repo-meta-group')
  metaGroup.appendChild(createNode('span', 'repo-meta-item', state.repo.isPrivate ? '私有仓库' : '公开仓库'))
  metaGroup.appendChild(createNode('span', 'repo-meta-sep', '·'))
  const branchTotalText = state.repo.pagination?.hasMore
    ? `已加载 ${state.repo.branches.length}+ 分支`
    : `${state.repo.branches.length} 个分支`
  metaGroup.appendChild(createNode('span', 'repo-meta-item', branchTotalText))
  metaGroup.appendChild(createNode('span', 'repo-meta-sep', '·'))
  metaGroup.appendChild(makeExtLink(`https://github.com/${state.repo.repo}`, 'GitHub', 'repo-ext-link'))
  container.appendChild(metaGroup)

  if (state.repo.description) {
    const desc = createNode('span', 'repo-desc', state.repo.description)
    desc.title = state.repo.description
    container.appendChild(desc)
  }

  if (state.repoError) {
    container.appendChild(createNode('span', 'repo-inline-err', state.repoError))
  }
}

// Render: Editorial Stage & Integrated Live Git Topology
function renderPrCard() {
  const pr = state.pr
  const card = el.prCard
  clearElement(card)
  const STATE_LABEL = { open: '开放', closed: '已关闭', merged: '已合并' }

  const top = createNode('div', 'pr-card-top')
  top.appendChild(createNode('span', `pr-state is-${pr.state}`, STATE_LABEL[pr.state] ?? pr.state))
  if (pr.draft) top.appendChild(createNode('span', 'pr-state is-draft', '草稿'))
  const title = makeExtLink(pullUrl(pr.repo, pr.number), pr.title, 'pr-title', false)
  top.appendChild(title)
  card.appendChild(top)

  const meta = createNode('div', 'pr-meta mono-text')
  meta.appendChild(createNode('span', '', `${pr.repo} #${pr.number}`))
  meta.appendChild(createNode('span', 'prov-sep', '·'))
  meta.appendChild(createNode('span', '', `@${pr.author}`))
  card.appendChild(meta)

  const refs = createNode('div', 'pr-refs')
  const baseRef = createNode('span', 'pr-ref is-base')
  baseRef.appendChild(createNode('span', 'pr-ref-role', '基准'))
  baseRef.appendChild(createNode('span', 'pr-ref-name mono-text', pr.base.ref))
  baseRef.appendChild(createNode('span', 'pr-ref-sha mono-text', shortSha(pr.base.sha)))
  const headRef = createNode('span', 'pr-ref is-head')
  headRef.appendChild(createNode('span', 'pr-ref-role', '待审'))
  headRef.appendChild(createNode('span', 'pr-ref-name mono-text', pr.head.ref))
  headRef.appendChild(createNode('span', 'pr-ref-sha mono-text', shortSha(pr.head.sha)))
  refs.appendChild(baseRef)
  refs.appendChild(createNode('span', 'pr-ref-arrow', '←'))
  refs.appendChild(headRef)
  card.appendChild(refs)

  const facts = createNode('div', 'pr-facts')
  if (pr.head.fork) {
    facts.appendChild(
      createNode('span', 'pr-fork-tag', pr.head.repo ? `Fork 来源 ${pr.head.repo}` : 'Fork 来源（原仓库已删除）')
    )
  }
  facts.appendChild(createNode('span', '', `${pr.changedFiles} 个文件`))
  const diff = createNode('span', 'mono-text')
  diff.appendChild(createNode('span', 'metric-add', `+${pr.additions}`))
  diff.appendChild(createNode('span', '', ' / '))
  diff.appendChild(createNode('span', 'metric-del', `-${pr.deletions}`))
  facts.appendChild(diff)
  facts.appendChild(createNode('span', '', `${pr.commits} 次提交`))
  card.appendChild(facts)

  if (state.prStale) {
    const notice = createNode('div', 'preflight-strip pr-notice')
    notice.appendChild(makeAlertIcon(15))
    notice.appendChild(createNode('span', '', '该 PR 在读取后已有更新，未调用模型。请刷新 PR 信息后再开始审查。'))
    const refresh = createNode('button', 'text-action-btn', '刷新')
    refresh.type = 'button'
    refresh.addEventListener('click', () => loadRepository(el.repoInput.value, true))
    notice.appendChild(refresh)
    card.appendChild(notice)
  }
}

function renderCompareStage() {
  const prMode = Boolean(state.pr)
  el.branchStage.hidden = prMode
  el.prStage.hidden = !prMode
  if (prMode) {
    const pr = state.pr
    el.compareStage.dataset.graphState = state.reviewing ? 'reviewing' : 'ready'
    el.topologyCaption.textContent = state.reviewing
      ? '正在拉取 PR 补丁并执行只读代码审查…'
      : `审查 PR #${pr.number} 相对其基准的全部改动${pr.head.fork ? '（来自 fork，按 PR 身份读取）' : ''}。`
    el.topoBaseLabel.textContent = shortSha(pr.base.sha) || '基准'
    el.topoHeadLabel.textContent = shortSha(pr.head.sha) || '待审'
    el.topoScopeLabel.textContent = state.reviewing ? '审查中' : `PR #${pr.number}`
    el.compareBaseDefault.hidden = true
    el.resetBaseBtn.hidden = true
    el.swapBranchesBtn.disabled = true
    clearElement(el.preflightBanner)
    el.preflightBanner.hidden = true
    renderPrCard()
    return
  }

  const preflightIssue = getClientPreflightIssue()
  const baseObj = getBranchByName(state.baseBranch)
  const headObj = getBranchByName(state.headBranch)

  let graphState = 'idle'
  if (state.repoLoading) {
    graphState = 'loading'
  } else if (state.reviewing) {
    graphState = 'reviewing'
  } else if (state.repo && preflightIssue) {
    graphState = 'same'
  } else if (state.repo && state.baseBranch && state.headBranch) {
    graphState = 'ready'
  } else if (state.repo) {
    graphState = 'repo-loaded'
  }
  el.compareStage.dataset.graphState = graphState

  const baseShaShort = baseObj ? shortSha(baseObj.sha) : ''
  const headShaShort = headObj ? shortSha(headObj.sha) : ''

  // Dynamic, plain-language lead copy focused on what changes will be reviewed
  if (graphState === 'idle') {
    el.topologyCaption.textContent = '粘贴仓库或 PR 地址，分析新增改动；不克隆也不写入仓库。'
    el.topoBaseLabel.textContent = '基准'
    el.topoHeadLabel.textContent = '待审改动'
    el.topoScopeLabel.textContent = '增量范围'
  } else if (graphState === 'loading') {
    el.topologyCaption.textContent = state.repoLoadingTarget.includes('#') ? '正在读取 PR 元数据与固定提交…' : '正在读取仓库与分支提交信息…'
    el.topoBaseLabel.textContent = '读取中'
    el.topoHeadLabel.textContent = '…'
    el.topoScopeLabel.textContent = '增量范围'
  } else if (graphState === 'repo-loaded') {
    el.topologyCaption.textContent = '已自动选中仓库默认分支作为基准，请选择待审分支以确定审查范围。'
    el.topoBaseLabel.textContent = baseShaShort || '基准'
    el.topoHeadLabel.textContent = '待选择'
    el.topoScopeLabel.textContent = '仅审新增改动'
  } else if (graphState === 'same') {
    el.topologyCaption.textContent = '所选两个分支指向同一提交，没有需要审查的新增改动。'
    el.topoBaseLabel.textContent = baseShaShort || '基准'
    el.topoHeadLabel.textContent = headShaShort || '同提交'
    el.topoScopeLabel.textContent = '无新增改动'
  } else if (graphState === 'reviewing') {
    el.topologyCaption.textContent = '正在拉取增量补丁并执行只读代码审查…'
    el.topoBaseLabel.textContent = baseShaShort || '基准'
    el.topoHeadLabel.textContent = headShaShort || '待审'
    el.topoScopeLabel.textContent = '审查中'
  } else {
    el.topologyCaption.textContent = '只审查待审分支新增的改动。'
    el.topoBaseLabel.textContent = baseShaShort || '基准'
    el.topoHeadLabel.textContent = headShaShort || '待审'
    el.topoScopeLabel.textContent = '增量补丁'
  }

  // Slot meta (SHAs live on the topology SVG endpoints to avoid duplication)
  if (!state.repo) {
    el.compareBaseDefault.hidden = true
    el.resetBaseBtn.hidden = true
    el.branchCountHint.textContent = '未加载仓库'
  } else {
    const isDefaultBase = Boolean(state.baseBranch && state.baseBranch === state.repo.defaultBranch)
    el.compareBaseDefault.hidden = !isDefaultBase
    el.resetBaseBtn.hidden = !state.baseBranch || isDefaultBase

    el.branchCountHint.textContent = state.repo.pagination?.hasMore
      ? `已加载 ${state.repo.branches.length}+`
      : `共 ${state.repo.branches.length} 个`
  }

  el.swapBranchesBtn.disabled =
    !state.repo || !state.baseBranch || !state.headBranch || state.reviewing || state.repoLoading

  // Inline preflight notice
  clearElement(el.preflightBanner)
  if (preflightIssue) {
    el.preflightBanner.hidden = false
    el.preflightBanner.appendChild(makeAlertIcon(15))
    el.preflightBanner.appendChild(createNode('span', '', preflightIssue))
  } else {
    el.preflightBanner.hidden = true
  }
}

// Render: active engine readout + primary CTA
function renderControls() {
  const cfg = state.config
  const mode = currentMode()
  const status = modeStatus(mode)
  const model = currentModel(mode)
  const available = Boolean(status?.available)

  if (!cfg || !status) {
    el.engineDot.className = 'led-dot is-warn'
    el.engineSummaryText.textContent = '无法读取审查引擎配置，请刷新页面'
    el.engineFixBtn.hidden = true
  } else if (available) {
    el.engineDot.className = 'led-dot is-ready'
    const shownModel = model || status.defaultModel
    el.engineSummaryText.textContent = shownModel ? `${status.label} · ${shownModel}` : status.label
    el.engineFixBtn.hidden = true
  } else {
    el.engineDot.className = 'led-dot is-warn'
    el.engineSummaryText.textContent = state.pref.mode
      ? `${status.label} 当前不可用（已保存的选择，不会自动切换）`
      : `${status.label} 当前不可用`
    el.engineFixBtn.hidden = false
    el.engineFixBtn.disabled = state.reviewing
  }

  el.enginePrefNote.hidden = !state.prefNotice
  el.enginePrefNote.textContent = state.prefNotice

  const targetReady = state.pr
    ? !state.prStale
    : Boolean(state.repo) && Boolean(state.baseBranch) && Boolean(state.headBranch) && !getClientPreflightIssue()
  const canSubmit = targetReady && !state.repoLoading && !state.reviewing && !state.lookupBusy && available

  el.startReviewBtn.disabled = !canSubmit
  el.startReviewSpinner.hidden = !state.reviewing
  const playIcon = el.startReviewBtn.querySelector('.btn-play-icon')
  if (playIcon) playIcon.hidden = state.reviewing
  el.startReviewText.textContent = state.reviewing ? '审查中…' : '开始 CR'
}

// Determine highest severity for appropriate visual tone (avoid scary red icon for low-only findings)
function getHighestSeverity(findings) {
  if (findings.some(f => f.severity === 'high')) return 'high'
  if (findings.some(f => f.severity === 'medium')) return 'medium'
  return 'low'
}

// Render: Findings Filter Bar & List
function renderFindingsListSection(container, findings, source) {
  const counts = { high: 0, medium: 0, low: 0 }
  for (const f of findings) {
    if (f.severity in counts) counts[f.severity] += 1
  }

  const toolbar = createNode('div', 'findings-toolbar')

  const filterTabs = createNode('div', 'filter-tabs')
  filterTabs.setAttribute('role', 'group')
  filterTabs.setAttribute('aria-label', '按严重程度筛选问题')

  const tabs = [
    ['all', '全部', findings.length, null],
    ['high', '高', counts.high, 'sev-high'],
    ['medium', '中', counts.medium, 'sev-medium'],
    ['low', '低', counts.low, 'sev-low']
  ]

  for (const [key, label, count, dotClass] of tabs) {
    const btn = createNode('button', 'filter-tab' + (state.severityFilter === key ? ' is-active' : ''))
    btn.type = 'button'
    btn.setAttribute('aria-pressed', state.severityFilter === key ? 'true' : 'false')
    if (dotClass) btn.appendChild(createNode('span', `sev-dot ${dotClass}`))
    btn.appendChild(createNode('span', '', label))
    btn.appendChild(createNode('span', 'filter-count', String(count)))
    btn.addEventListener('click', () => {
      state.severityFilter = key
      renderResults()
    })
    filterTabs.appendChild(btn)
  }
  toolbar.appendChild(filterTabs)

  const searchWrap = createNode('div', 'findings-search-wrap')
  searchWrap.appendChild(makeSearchIcon(14, 'findings-search-icon'))
  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'findings-search-input'
  searchInput.placeholder = '按文件或关键词筛选…'
  searchInput.value = state.findingQuery
  searchInput.setAttribute('aria-label', '按文件或关键词筛选问题')
  searchInput.addEventListener('input', () => {
    state.findingQuery = searchInput.value
    updateFindingsItems(listEl, findings, source)
  })
  searchWrap.appendChild(searchInput)
  toolbar.appendChild(searchWrap)
  container.appendChild(toolbar)

  const listEl = createNode('div', 'findings-list')
  updateFindingsItems(listEl, findings, source)
  container.appendChild(listEl)
}

// 新增行链接到固定 head SHA；旧侧路径无法可靠映射（可能重命名或已删除），因此不生成链接。
function makeLocation(source, f) {
  const loc = createNode('span', 'finding-loc')
  const fileHref = findingUrl(source, f, false)
  const lineHref = findingUrl(source, f, true)
  if (fileHref && lineHref) {
    loc.appendChild(makeExtLink(fileHref, f.file, 'loc-link', false))
    loc.appendChild(createNode('span', 'loc-sep', ':'))
    loc.appendChild(makeExtLink(lineHref, String(f.line), 'loc-link', false))
  } else {
    loc.textContent = `${f.file}:${f.line}`
  }
  return loc
}

function updateFindingsItems(listEl, findings, source) {
  clearElement(listEl)
  const q = state.findingQuery.trim().toLowerCase()

  const filtered = findings
    .filter(f => state.severityFilter === 'all' || f.severity === state.severityFilter)
    .filter(f => {
      if (!q) return true
      return (
        f.file.toLowerCase().includes(q) ||
        f.reason.toLowerCase().includes(q) ||
        f.impact.toLowerCase().includes(q) ||
        f.suggestion.toLowerCase().includes(q)
      )
    })
    .slice()
    .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))

  if (filtered.length === 0) {
    listEl.appendChild(createNode('div', 'empty-filtered', '当前筛选条件下暂无匹配问题'))
    return
  }

  for (const f of filtered) {
    const item = createNode('article', `finding-item sev-${f.severity}`)

    const head = createNode('div', 'finding-head')
    const headLeft = createNode('div', 'finding-head-left')

    const sevBadge = createNode('span', `sev-badge sev-${f.severity}`)
    sevBadge.appendChild(createNode('span', `sev-dot sev-${f.severity}`))
    sevBadge.appendChild(createNode('span', '', `${SEVERITY_LABEL[f.severity] ?? f.severity}风险`))
    headLeft.appendChild(sevBadge)

    const locText = `${f.file}:${f.line}`
    headLeft.appendChild(makeLocation(source, f))
    const sideTag = createNode('span', `side-tag ${f.side === 'old' ? 'is-old' : 'is-new'}`, f.side === 'old' ? '删除行' : '新增行')
    if (f.side === 'old') sideTag.title = '旧版本行号，无法可靠映射到固定链接'
    headLeft.appendChild(sideTag)
    head.appendChild(headLeft)

    const copyBtn = createNode('button', 'copy-loc-btn')
    copyBtn.type = 'button'
    copyBtn.setAttribute('aria-label', `复制位置 ${locText}`)
    copyBtn.appendChild(makeCopyIcon(13))
    const copyLabel = createNode('span', '', '复制位置')
    copyBtn.appendChild(copyLabel)
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(locText)
        copyBtn.classList.add('is-copied')
        copyLabel.textContent = '已复制'
        setTimeout(() => {
          copyBtn.classList.remove('is-copied')
          copyLabel.textContent = '复制位置'
        }, 1500)
      } catch {
        copyLabel.textContent = '复制失败'
        setTimeout(() => {
          copyLabel.textContent = '复制位置'
        }, 1500)
      }
    })
    head.appendChild(copyBtn)
    item.appendChild(head)

    const body = createNode('div', 'finding-body')
    const rows = [
      ['依据与原因', f.reason, false],
      ['潜在影响', f.impact, false],
      ['修复建议', f.suggestion, true]
    ]
    for (const [key, val, isSuggestion] of rows) {
      const row = createNode('div', isSuggestion ? 'finding-row finding-row-suggestion' : 'finding-row')
      row.appendChild(createNode('div', 'finding-key', key))
      row.appendChild(createNode('div', 'finding-val', val))
      body.appendChild(row)
    }
    item.appendChild(body)
    listEl.appendChild(item)
  }
}

// Render: Streamlined Results Workspace
function renderResults() {
  const sec = el.resultSection
  const local = state.localReport
  const hosted = state.view === 'hosting' ? state.hostedReport : null
  const res = state.view === 'hosting'
    ? hosted
      ? { kind: 'report', hosted, exitCode: hosted.exitCode, report: hosted.report }
      : null
    : local
      ? local.error
        ? { kind: 'error', title: '无法打开报告', message: local.error, local: true }
        : { kind: 'report', imported: true, exitCode: local.exitCode, report: local.report }
      : state.reviewResult
  clearElement(sec)

  el.workspaceRoot.dataset.hasResult = res ? 'true' : 'false'

  if (!res) {
    sec.hidden = true
    return
  }
  sec.hidden = false

  if (res.kind === 'loading') {
    const rail = createNode('div', 'progress-rail')
    rail.appendChild(createNode('div', 'progress-rail-fill'))
    sec.appendChild(rail)

    const header = createNode('div', 'result-header is-loading')
    const top = createNode('div', 'result-header-top')
    const titleBlock = createNode('div', 'result-title-block')
    const iconBox = createNode('div', 'result-status-icon is-loading')
    iconBox.appendChild(createNode('span', 'spinner'))
    titleBlock.appendChild(iconBox)

    const textWrap = createNode('div')
    textWrap.appendChild(createNode('h2', 'result-title', res.pr ? `正在审查 ${res.repo} #${res.pr.number}` : `正在审查 ${res.repo}`))
    const modeLabel = state.config?.modes?.[res.mode]?.label ?? res.mode
    textWrap.appendChild(
      createNode('p', 'result-subtitle mono-text', `${res.base} ${res.pr ? '←' : '→'} ${res.head} · ${modeLabel}`)
    )
    titleBlock.appendChild(textWrap)
    top.appendChild(titleBlock)

    const actions = createNode('div', 'result-header-actions')
    const elapsed = createNode('span', 'elapsed-badge', '0s')
    elapsed.id = 'review-elapsed'
    actions.appendChild(elapsed)
    top.appendChild(actions)
    header.appendChild(top)
    sec.appendChild(header)
    return
  }

  if (res.kind === 'no_diff') {
    const header = createNode('div', 'result-header is-neutral')
    const top = createNode('div', 'result-header-top')
    const titleBlock = createNode('div', 'result-title-block')
    const iconBox = createNode('div', 'result-status-icon is-neutral')
    iconBox.appendChild(makeInfoIcon(16))
    titleBlock.appendChild(iconBox)

    const textWrap = createNode('div')
    textWrap.appendChild(createNode('h2', 'result-title', '无新增改动 · 未调用模型'))
    textWrap.appendChild(createNode('p', 'result-subtitle', res.message))
    titleBlock.appendChild(textWrap)
    top.appendChild(titleBlock)
    header.appendChild(top)

    const summaryRow = createNode('div', 'result-summary-row')
    const prov = createNode('div', 'summary-provenance mono-text')
    prov.appendChild(createNode('span', '', res.pr ? `${res.repo} #${res.pr.number}` : res.repo))
    prov.appendChild(createNode('span', 'prov-sep', '·'))
    prov.appendChild(createNode('span', '', res.pr ? `${res.base} ← ${res.head}` : `${res.base} → ${res.head}`))
    if (res.baseSha && res.headSha) {
      prov.appendChild(createNode('span', 'prov-sep', '·'))
      prov.appendChild(createNode('span', '', `${shortSha(res.baseSha)} → ${shortSha(res.headSha)}`))
    }
    summaryRow.appendChild(prov)
    header.appendChild(summaryRow)
    sec.appendChild(header)
    return
  }

  if (res.kind === 'error') {
    const header = createNode('div', 'result-header is-error')
    const top = createNode('div', 'result-header-top')
    const titleBlock = createNode('div', 'result-title-block')
    const iconBox = createNode('div', 'result-status-icon is-error')
    iconBox.appendChild(makeErrorIcon(16))
    titleBlock.appendChild(iconBox)

    const textWrap = createNode('div')
    textWrap.appendChild(createNode('h2', 'result-title', res.title ?? '审查未能完成'))
    textWrap.appendChild(createNode('p', 'result-subtitle', res.message))
    titleBlock.appendChild(textWrap)
    top.appendChild(titleBlock)

    const actions = createNode('div', 'result-header-actions')
    const retryBtn = createNode('button', 'btn-outline', res.local ? '返回新建审查' : '重试审查')
    retryBtn.type = 'button'
    retryBtn.addEventListener('click', () => (res.local ? closeLocalReport() : triggerReview()))
    actions.appendChild(retryBtn)
    top.appendChild(actions)
    header.appendChild(top)
    sec.appendChild(header)
    return
  }

  // Completed Report (findings | no_findings | incomplete)
  const report = res.report
  const findings = Array.isArray(report.findings) ? report.findings : []
  const warnings = Array.isArray(report.warnings) ? report.warnings : []
  const reviewed = Array.isArray(report.reviewed) ? report.reviewed : []

  let headerTone = 'is-ok'
  let iconTone = 'is-ok'
  let titleText = '本轮未发现问题'
  let subText = ''
  let iconNode = makeCheckIcon(16)

  if (report.status === 'incomplete' || res.exitCode === 2) {
    headerTone = 'is-incomplete'
    iconTone = 'is-incomplete'
    titleText =
      findings.length > 0 ? `覆盖不完整 · 已发现 ${findings.length} 条问题` : '审查覆盖不完整（退出码 2）'
    subText = '部分文件未完整纳入本次补丁审查，请结合下方警告复核。'
    iconNode = makeAlertIcon(16)
  } else if (report.status === 'findings' || findings.length > 0) {
    const highest = getHighestSeverity(findings)
    headerTone = ''
    iconTone = `is-${highest}`
    if (highest === 'low') {
      titleText = `发现 ${findings.length} 条低风险建议`
      iconNode = makeInfoIcon(16)
    } else if (highest === 'medium') {
      titleText = `发现 ${findings.length} 条待复核问题`
      iconNode = makeAlertIcon(16)
    } else {
      titleText = `发现 ${findings.length} 条待复核问题`
      iconNode = makeAlertIcon(16)
    }
  }

  const header = createNode('div', `result-header ${headerTone}`.trim())
  const top = createNode('div', 'result-header-top')
  const titleBlock = createNode('div', 'result-title-block')
  const iconBox = createNode('div', `result-status-icon ${iconTone}`)
  iconBox.appendChild(iconNode)
  titleBlock.appendChild(iconBox)

  const textWrap = createNode('div')
  textWrap.appendChild(createNode('h2', 'result-title', titleText))
  if (res.imported) {
    subText = `${subText ? subText + ' ' : ''}仅在浏览器内核对格式与一致性，不能证明报告出自 openCR。`.trim()
  } else if (res.hosted) {
    subText = `${subText ? subText + ' ' : ''}由本机服务自动生成的初审，仅供参考，不代表 PR 已通过或获批准。`.trim()
  }
  if (subText) {
    textWrap.appendChild(createNode('p', 'result-subtitle', subText))
  }
  titleBlock.appendChild(textWrap)
  top.appendChild(titleBlock)

  const actions = createNode('div', 'result-header-actions')
  if (res.imported) {
    top.classList.add('is-local')
    actions.appendChild(createNode('span', 'readonly-badge', '只读本地报告'))
    const closeBtn = createNode('button', 'btn-outline', '返回新建审查')
    closeBtn.type = 'button'
    closeBtn.addEventListener('click', closeLocalReport)
    actions.appendChild(closeBtn)
  } else if (res.hosted) {
    top.classList.add('is-local')
    actions.appendChild(createNode('span', 'readonly-badge', '托管自动初审'))
    const backBtn = createNode('button', 'btn-outline', '返回仓库托管')
    backBtn.type = 'button'
    backBtn.addEventListener('click', closeHostedReport)
    actions.appendChild(backBtn)
  } else {
    const rerunBtn = createNode('button', 'btn-outline', '重新审查')
    rerunBtn.type = 'button'
    rerunBtn.addEventListener('click', () => triggerReview())
    actions.appendChild(rerunBtn)
  }
  top.appendChild(actions)
  header.appendChild(top)

  // Compact Unified Stats & Provenance Row (clean, zero redundant boxes)
  const summaryRow = createNode('div', 'result-summary-row')

  const statsWrap = createNode('div', 'summary-stats')

  const statFiles = createNode('span', 'summary-stat')
  statFiles.appendChild(createNode('span', 'summary-stat-label', '文件'))
  statFiles.appendChild(createNode('span', 'summary-stat-val', `${reviewed.length}/${report.stats.files}`))
  statsWrap.appendChild(statFiles)

  const statDiff = createNode('span', 'summary-stat')
  statDiff.appendChild(createNode('span', 'summary-stat-label', '改动'))
  const diffVal = createNode('span', 'summary-stat-val')
  diffVal.appendChild(createNode('span', 'metric-add', `+${report.stats.additions}`))
  diffVal.appendChild(createNode('span', '', ' / '))
  diffVal.appendChild(createNode('span', 'metric-del', `-${report.stats.deletions}`))
  statDiff.appendChild(diffVal)
  statsWrap.appendChild(statDiff)

  const statBytes = createNode('span', 'summary-stat')
  statBytes.appendChild(createNode('span', 'summary-stat-label', '补丁'))
  statBytes.appendChild(createNode('span', 'summary-stat-val', formatBytes(report.stats.patchBytes)))
  statsWrap.appendChild(statBytes)

  summaryRow.appendChild(statsWrap)

  const prov = createNode('div', 'summary-provenance')
  const src = report.source
  const prHref = src.pr ? pullUrl(src.repo, src.pr) : null
  if (prHref) {
    prov.appendChild(makeExtLink(prHref, `${src.repo} #${src.pr}`, 'prov-link mono-text'))
    prov.appendChild(createNode('span', 'prov-sep', '·'))
    const refs = res.pr
      ? `${res.pr.base.ref} (${shortSha(src.base)}) ← ${res.pr.head.ref} (${shortSha(src.head)})`
      : `${shortSha(src.base)} ← ${shortSha(src.head)}`
    prov.appendChild(createNode('span', 'mono-text', refs))
    if (res.pr?.head.fork) {
      prov.appendChild(createNode('span', 'pr-fork-tag', res.pr.head.repo ? `Fork ${res.pr.head.repo}` : 'Fork'))
    }
  } else if (res.imported) {
    prov.appendChild(createNode('span', 'mono-text', `${src.repo} ${shortSha(src.base)} → ${shortSha(src.head)}`))
  } else {
    prov.appendChild(
      createNode('span', 'mono-text', `${res.baseRef} (${shortSha(src.base)}) → ${res.headRef} (${shortSha(src.head)})`)
    )
  }
  prov.appendChild(createNode('span', 'prov-sep', '·'))
  prov.appendChild(createNode('span', '', `${report.source.commits} 次提交`))
  prov.appendChild(createNode('span', 'prov-sep', '·'))
  const MODE_NAMES = { codex: 'Codex CLI', automatic: 'API 模式', claude: 'Claude Code', bridge: '会话桥接' }
  const modeText = `${MODE_NAMES[report.mode] ?? report.mode}${report.model ? ` (${report.model})` : ''}`
  prov.appendChild(createNode('span', '', modeText))
  if (res.hosted) {
    const entry = res.hosted.entry
    prov.appendChild(createNode('span', 'prov-sep', '·'))
    prov.appendChild(createNode('span', '', `${new Date(entry.time).toLocaleString('zh-CN', { hour12: false })} 自动审查 · ${mailState(entry.mail).label}`))
  }
  summaryRow.appendChild(prov)

  header.appendChild(summaryRow)
  sec.appendChild(header)

  // Warnings
  if (warnings.length > 0) {
    const warnPanel = createNode('div', 'warnings-panel')
    const warnHead = createNode('h3', 'warnings-head')
    warnHead.appendChild(makeAlertIcon(15))
    warnHead.appendChild(createNode('span', '', `覆盖警告（${warnings.length}）`))
    warnPanel.appendChild(warnHead)
    const ul = createNode('ul', 'warnings-list')
    for (const w of warnings) {
      ul.appendChild(createNode('li', '', w))
    }
    warnPanel.appendChild(ul)
    sec.appendChild(warnPanel)
  }

  // Findings or Clean Pass
  if (findings.length > 0) {
    renderFindingsListSection(sec, findings, report.source)
  } else if (report.status === 'no_findings') {
    const clean = createNode('div', 'clean-state')
    const cleanIcon = createNode('div', 'clean-state-icon')
    cleanIcon.appendChild(makeCheckIcon(18))
    clean.appendChild(cleanIcon)
    const cleanText = createNode('div')
    cleanText.appendChild(createNode('p', 'clean-state-title', '本轮审查未发现问题'))
    cleanText.appendChild(
      createNode('p', 'clean-state-desc', `已覆盖 ${reviewed.length} 个文件，重点：${report.focus || '默认重点'}。这不代表代码没有问题或已获批准。`)
    )
    clean.appendChild(cleanText)
    sec.appendChild(clean)
  }

  // Reviewed Files Disclosure
  if (reviewed.length > 0) {
    const details = document.createElement('details')
    details.className = 'reviewed-disclosure'
    const summary = document.createElement('summary')
    summary.appendChild(createNode('span', '', `已审查文件清单（${reviewed.length}）`))
    summary.appendChild(makeChevronRightIcon(14, 'disclosure-chevron'))
    details.appendChild(summary)

    const ul = createNode('ul', 'reviewed-file-list')
    for (const file of reviewed) {
      const li = createNode('li', 'reviewed-file-item')
      li.appendChild(makeFileIcon(13))
      li.appendChild(createNode('span', '', file))
      ul.appendChild(li)
    }
    details.appendChild(ul)
    sec.appendChild(details)
  }
}

function renderUI() {
  const repoReady = Boolean(state.repo) && !state.repoLoading
  headCombobox.setDisabled(!repoReady || state.reviewing)
  baseCombobox.setDisabled(!repoReady || state.reviewing)
  el.loadRepoBtn.disabled = state.repoLoading || state.reviewing
  el.repoInput.disabled = state.reviewing
  el.settingsBtn.disabled = state.reviewing
  el.resetBaseBtn.disabled = state.reviewing
  el.openReportBtn.disabled = state.reviewing
  const hostingView = state.view === 'hosting'
  el.compareStage.hidden = hostingView || Boolean(state.localReport)
  el.workbench.hidden = hostingView || Boolean(state.localReport)
  el.hostingSection.hidden = !hostingView || Boolean(state.hostedReport)
  el.hostingBtn.setAttribute('aria-pressed', hostingView ? 'true' : 'false')

  renderHeader()
  renderRepoStatus()
  renderCompareStage()
  renderControls()
  renderResults()
}

// 仓库托管视图：与手动审查并列，切换只显隐，手动输入、分支选择与结果原样保留。
// 部分环境会让 window.sessionStorage 的 getter 本身抛 SecurityError，只在此安全取一次；取不到时手动与托管仍可用。
const sessionStore = (() => {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
})()

const hosting = createHosting({
  root: el.hostingSection,
  storage: sessionStore,
  onBack: () => showReview(),
  onOpenReport: opened => {
    if (state.view !== 'hosting') return
    state.hostedReport = opened
    state.severityFilter = 'all'
    state.findingQuery = ''
    renderUI()
    window.scrollTo(0, 0)
  },
  onManualPull: url => openManualPull(url)
})

function showHosting(options) {
  state.view = 'hosting'
  state.hostedReport = null
  setEnvPopover(false)
  hosting.open(options)
  renderUI()
  window.scrollTo(0, 0)
}

function showReview() {
  state.view = 'review'
  state.hostedReport = null
  hosting.close()
  renderUI()
  window.scrollTo(0, 0)
  el.hostingBtn.focus()
}

function closeHostedReport() {
  const key = state.hostedReport?.entry.key
  state.hostedReport = null
  state.severityFilter = 'all'
  state.findingQuery = ''
  renderUI()
  window.scrollTo(0, 0)
  if (key) hosting.returnTo(key)
}

// 失败的托管审查可转手动复查：只把 PR 地址填入并读取元数据，不会自动开始审查。
function openManualPull(url) {
  state.view = 'review'
  state.hostedReport = null
  hosting.close()
  if (state.reviewing) {
    renderUI()
    return
  }
  state.localReport = null
  el.repoInput.value = url
  state.repoInputRaw = url
  renderUI()
  window.scrollTo(0, 0)
  loadRepository(url, true)
}

el.hostingBtn.addEventListener('click', () => (state.view === 'hosting' ? showReview() : showHosting()))

// Environment popover toggle
function setEnvPopover(open) {
  el.envPopover.hidden = !open
  el.envStatusBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
}

el.envStatusBtn.addEventListener('click', () => {
  setEnvPopover(el.envPopover.hidden)
})

document.addEventListener('mousedown', event => {
  if (!el.envPopover.hidden && !el.envPopoverWrap.contains(event.target)) {
    setEnvPopover(false)
  }
})

// Theme toggle
el.themeToggleBtn.addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark', true)
})

// Global keyboard shortcuts ('/' focuses repo input, Escape closes popover)
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !el.envPopover.hidden) {
    setEnvPopover(false)
    el.envStatusBtn.focus()
    return
  }
  if (el.settingsDialog.open) return
  if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const tag = document.activeElement?.tagName
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !el.repoInput.disabled && !state.localReport && state.view === 'review') {
      event.preventDefault()
      el.repoInput.focus()
      el.repoInput.select()
    }
  }
})

// Repo input wiring
let repoDebounceTimer = null

el.repoInput.addEventListener('focus', () => {
  el.repoKbdHint.hidden = true
})

el.repoInput.addEventListener('blur', () => {
  el.repoKbdHint.hidden = el.repoInput.value.trim().length > 0
})

el.repoInput.addEventListener('input', () => {
  const val = el.repoInput.value
  state.repoInputRaw = val
  clearTimeout(repoDebounceTimer)

  const candidate = parseInput(val)
  const loadedMismatch = Boolean(hasLoaded() && (!candidate || candidate.key !== loadedKey()))
  const loadingMismatch = Boolean(state.repoLoading && (!candidate || candidate.key !== state.repoLoadingTarget))

  if (loadedMismatch || loadingMismatch) {
    abortPendingRepoLoad()
    resetRepoState()
    renderUI()
  } else if (state.repoError && !hasLoaded()) {
    state.repoError = null
    renderRepoStatus()
  } else {
    renderRepoStatus()
  }

  if (candidate) {
    repoDebounceTimer = setTimeout(() => {
      loadRepository(val, false)
    }, 420)
  }
})

el.repoInput.addEventListener('paste', () => {
  clearTimeout(repoDebounceTimer)
  repoDebounceTimer = setTimeout(() => {
    const val = el.repoInput.value
    if (parseInput(val)) {
      loadRepository(val, false)
    }
  }, 40)
})

el.repoInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault()
    clearTimeout(repoDebounceTimer)
    loadRepository(el.repoInput.value, true)
  }
})

el.clearRepoBtn.addEventListener('click', () => {
  clearTimeout(repoDebounceTimer)
  abortPendingRepoLoad()
  el.repoInput.value = ''
  state.repoInputRaw = ''
  resetRepoState()
  renderUI()
  el.repoInput.focus()
})

el.loadRepoBtn.addEventListener('click', () => {
  clearTimeout(repoDebounceTimer)
  loadRepository(el.repoInput.value, true)
})

// Branch actions
el.resetBaseBtn.addEventListener('click', () => {
  if (!state.repo || state.reviewing) return
  if (applyBranchChange(state.repo.defaultBranch, state.headBranch)) {
    baseCombobox.syncInputToSelected()
    renderUI()
  }
})

el.swapBranchesBtn.addEventListener('click', () => {
  if (!state.repo || !state.baseBranch || !state.headBranch || state.reviewing) return
  if (applyBranchChange(state.headBranch, state.baseBranch)) {
    baseCombobox.syncInputToSelected()
    headCombobox.syncInputToSelected()
    renderUI()
  }
})

// Model settings dialog
function engineAvailable(mode) {
  return Boolean(modeStatus(mode)?.available)
}

function syncModelInput() {
  el.modelInput.value = state.draft.models[state.draft.mode] || ''
}

function renderSettingsDialog() {
  const draft = state.draft
  for (const mode of MODES) {
    const parts = engineEls[mode]
    const status = modeStatus(mode)
    const available = Boolean(status?.available)
    parts.radio.checked = draft.mode === mode
    parts.dot.className = 'led-dot ' + (available ? 'is-ready' : 'is-off')
    parts.state.textContent = !status ? '未知' : available ? '可用' : '不可用'
    parts.detail.textContent = status?.detail ?? '无法读取服务端配置'
    parts.model.textContent = status?.defaultModel ? `默认模型 ${status.defaultModel}` : '未配置默认模型'
  }

  const selectedAvailable = engineAvailable(draft.mode)
  el.guideCodex.hidden = !(draft.mode === 'codex' && !selectedAvailable)
  el.guideAuto.hidden = !(draft.mode === 'auto' && !selectedAvailable)

  const status = modeStatus(draft.mode)
  el.modelInput.placeholder = status?.defaultModel ? `跟随服务端默认：${status.defaultModel}` : '服务端未配置默认模型'

  const check = checkModelId(draft.mode, draft.models[draft.mode])
  el.modelError.hidden = check.ok
  el.modelError.textContent = check.ok ? '' : check.message
  el.modelInput.setAttribute('aria-invalid', check.ok ? 'false' : 'true')

  const canSave = check.ok && (selectedAvailable || draft.cleared)
  el.settingsSaveBtn.disabled = !canSave
  el.settingsSaveBtn.title = selectedAvailable || draft.cleared ? '' : '所选引擎当前不可用，无法保存'

  let notice = draft.notice
  if (!notice && state.prefNotice) notice = { text: state.prefNotice, tone: 'warn' }
  if (!notice && !state.storageOk) {
    notice = { text: '当前浏览器无法保存偏好，设置仅在本次页面打开期间有效。', tone: 'warn' }
  }
  el.settingsNotice.hidden = !notice
  el.settingsNotice.textContent = notice ? notice.text : ''
  el.settingsNotice.className = 'dlg-notice' + (notice?.tone === 'warn' ? ' is-warn' : '')
}

function openSettings(trigger) {
  if (state.reviewing || el.settingsDialog.open) return
  state.settingsTrigger = trigger
  state.draft = { mode: currentMode(), models: { ...state.pref.models }, cleared: false, notice: null }
  syncModelInput()
  renderSettingsDialog()
  el.settingsDialog.showModal()
  engineEls[state.draft.mode].radio.focus()
}

function saveSettings() {
  const draft = state.draft
  if (!draft) return
  const chosen = checkModelId(draft.mode, draft.models[draft.mode])
  if (!chosen.ok || !(engineAvailable(draft.mode) || draft.cleared)) return

  const before = { mode: currentMode(), model: currentModel() }
  const next = emptyPref()
  if (!draft.cleared) {
    next.mode = draft.mode
    for (const mode of MODES) {
      const result = checkModelId(mode, draft.models[mode])
      next.models[mode] = result.ok ? result.value : ''
    }
  }
  const stored = persistPreference(next, draft.cleared)
  state.pref = next
  state.prefNotice = stored ? '' : '浏览器无法保存偏好，本次设置仅在当前页面有效。'

  if (before.mode !== currentMode() || before.model !== currentModel()) {
    clearReviewResult()
  }
  el.settingsDialog.close()
  renderUI()
}

el.settingsBtn.addEventListener('click', () => openSettings(el.settingsBtn))
el.engineFixBtn.addEventListener('click', () => openSettings(el.engineFixBtn))
el.settingsCloseBtn.addEventListener('click', () => el.settingsDialog.close())
el.settingsCancelBtn.addEventListener('click', () => el.settingsDialog.close())

el.settingsDialog.addEventListener('click', event => {
  if (event.target === el.settingsDialog) el.settingsDialog.close()
})

el.settingsDialog.addEventListener('close', () => {
  state.draft = null
  const trigger = state.settingsTrigger
  state.settingsTrigger = null
  const target = trigger && trigger.isConnected && trigger.offsetParent !== null && !trigger.disabled ? trigger : el.settingsBtn
  target.focus()
})

for (const mode of MODES) {
  engineEls[mode].radio.addEventListener('change', () => {
    if (!state.draft || !engineEls[mode].radio.checked) return
    state.draft.mode = mode
    state.draft.cleared = false
    state.draft.notice = null
    syncModelInput()
    renderSettingsDialog()
  })
}

el.modelInput.addEventListener('input', () => {
  if (!state.draft) return
  state.draft.models[state.draft.mode] = el.modelInput.value
  state.draft.cleared = false
  state.draft.notice = null
  renderSettingsDialog()
})

el.settingsResetBtn.addEventListener('click', () => {
  if (!state.draft) return
  state.draft.mode = state.config?.defaultMode ?? 'codex'
  state.draft.models = { codex: '', auto: '' }
  state.draft.cleared = true
  state.draft.notice = { text: '已恢复为服务端默认，保存后生效。', tone: 'info' }
  syncModelInput()
  renderSettingsDialog()
})

el.settingsForm.addEventListener('submit', event => {
  event.preventDefault()
  saveSettings()
})

el.openReportBtn.addEventListener('click', () => {
  if (!state.reviewing) el.reportFile.click()
})

el.reportFile.addEventListener('change', () => {
  const file = el.reportFile.files?.[0]
  el.reportFile.value = ''
  openReportFile(file)
})

el.form.addEventListener('submit', event => {
  event.preventDefault()
  triggerReview()
})

function syncRepoPlaceholder() {
  const narrow = window.matchMedia('(max-width: 680px)').matches
  el.repoInput.placeholder = narrow
    ? 'owner/repo 或 PR 链接'
    : '输入 GitHub 仓库或 PR 链接，如 owner/repo 或 https://github.com/owner/repo/pull/123'
}

async function init() {
  applyTheme(readStoredTheme(), false)
  const loadedPref = loadPreference()
  state.pref = loadedPref.pref
  state.prefNotice = loadedPref.notice
  syncRepoPlaceholder()
  window.matchMedia('(max-width: 680px)').addEventListener('change', syncRepoPlaceholder)
  try {
    const cfg = await fetchJson('/api/config')
    state.config = cfg
  } catch {
    el.envLedDot.className = 'led-dot is-warn'
    el.envStatusLabel.textContent = '配置读取失败'
  }
  renderUI()
  if (consumeReturnMarker(sessionStore)) showHosting({ returned: true })
}

init()
