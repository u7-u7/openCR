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
  repoInputRaw: '',
  repo: null, // { repo, defaultBranch, isPrivate, description, branches, pagination }
  repoLoading: false,
  repoError: null,
  repoRequestSeq: 0,
  repoAbort: null,
  loadingMoreBranches: false,
  lookupBusy: false,

  baseBranch: '',
  headBranch: '',
  mode: 'codex',

  reviewing: false,
  reviewRequestSeq: 0,
  reviewTimerId: null,
  reviewStartedAt: 0,
  reviewResult: null, // { kind: 'loading' | 'no_diff' | 'error' | 'report', ... }
  severityFilter: 'all'
}

// DOM references
const el = {
  githubAuthBadge: document.getElementById('github-auth-badge'),
  form: document.getElementById('review-form'),
  repoInput: document.getElementById('repo-input'),
  loadRepoBtn: document.getElementById('load-repo-btn'),
  repoStatus: document.getElementById('repo-status'),
  branchCountHint: document.getElementById('branch-count-hint'),

  comparePanel: document.getElementById('compare-panel'),
  changeBaseBtn: document.getElementById('change-base-btn'),
  compareBaseName: document.getElementById('compare-base-name'),
  compareBaseSha: document.getElementById('compare-base-sha'),
  compareBaseDefault: document.getElementById('compare-base-default'),
  compareHeadName: document.getElementById('compare-head-name'),
  compareHeadSha: document.getElementById('compare-head-sha'),
  preflightBanner: document.getElementById('preflight-banner'),

  advancedDetails: document.getElementById('advanced-details'),
  advancedSummaryMeta: document.getElementById('advanced-summary-meta'),
  resetBaseBtn: document.getElementById('reset-base-btn'),
  focusInput: document.getElementById('focus-input'),
  budgetInput: document.getElementById('budget-input'),

  modeCodexCard: document.getElementById('mode-codex-card'),
  modeCodexRadio: document.getElementById('mode-codex-radio'),
  modeCodexDot: document.getElementById('mode-codex-dot'),
  modeCodexDesc: document.getElementById('mode-codex-desc'),

  modeAutoCard: document.getElementById('mode-auto-card'),
  modeAutoRadio: document.getElementById('mode-auto-radio'),
  modeAutoDot: document.getElementById('mode-auto-dot'),
  modeAutoDesc: document.getElementById('mode-auto-desc'),

  startReviewBtn: document.getElementById('start-review-btn'),
  submitNote: document.getElementById('submit-note'),
  resultSection: document.getElementById('result-section')
}

function clearElement(node) {
  while (node.firstChild) node.removeChild(node.firstChild)
}

function createNode(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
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

function getBranchByName(name) {
  if (!state.repo || !name) return null
  return state.repo.branches.find(b => b.name === name) ?? null
}

function getClientPreflightIssue() {
  if (!state.repo || !state.baseBranch || !state.headBranch) return null
  if (state.baseBranch === state.headBranch) {
    return '基准分支与待审分支相同，无需审查（不会调用模型）'
  }
  const baseObj = getBranchByName(state.baseBranch)
  const headObj = getBranchByName(state.headBranch)
  if (baseObj && headObj && baseObj.sha === headObj.sha) {
    return `两个分支指向同一提交（${shortSha(baseObj.sha)}），无代码差异，不会调用模型`
  }
  return null
}

// Accessible searchable branch combobox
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
    const selected = getSelectedName()
    input.value = selected
    query = ''
  }

  function computeFiltered() {
    const branches = state.repo?.branches ?? []
    const needle = query.trim().toLowerCase()
    if (!needle) {
      filtered = branches.slice()
    } else {
      filtered = branches.filter(b => b.name.toLowerCase().includes(needle))
    }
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
      const empty = createNode('li', 'combobox-empty', state.repo ? '当前已加载分支中无匹配项' : '请先加载仓库')
      listbox.appendChild(empty)
      input.removeAttribute('aria-activedescendant')
    } else {
      filtered.forEach((branch, idx) => {
        const li = document.createElement('li')
        li.id = `${config.listboxId}-opt-${idx}`
        li.className = 'combobox-option' + (idx === activeIndex ? ' is-active' : '')
        li.setAttribute('role', 'option')
        li.setAttribute('aria-selected', branch.name === selectedName ? 'true' : 'false')

        const nameSpan = createNode('span', 'option-name', branch.name)
        const right = createNode('span', 'option-right')

        if (state.repo && branch.name === state.repo.defaultBranch) {
          right.appendChild(createNode('span', 'option-tag', '默认'))
        }
        if (config.role === 'head' && baseObj && branch.name !== baseObj.name && branch.sha === baseObj.sha) {
          right.appendChild(createNode('span', 'option-tag is-same', '同基准提交'))
        }
        right.appendChild(createNode('span', 'option-sha', shortSha(branch.sha)))

        li.appendChild(nameSpan)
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
        state.lookupBusy ? '正在向 GitHub 查询分支…' : `向 GitHub 精确查找分支“${trimmedQuery}”`
      )
      lookupBtn.type = 'button'
      lookupBtn.disabled = state.lookupBusy
      lookupBtn.addEventListener('mousedown', event => {
        event.preventDefault()
        lookupExactBranch(trimmedQuery, config.onSelect)
      })
      actions.push(lookupBtn)
    }

    if (state.repo.pagination?.hasMore) {
      const moreBtn = createNode(
        'button',
        'dropdown-action-btn',
        state.loadingMoreBranches
          ? '正在加载更多分支…'
          : `加载更多分支（当前已加载 ${state.repo.branches.length} 个）`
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
    if (resetQuery) query = ''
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
    if (restoreSelected) syncInputToSelected()
  }

  function selectBranch(name) {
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
        lookupExactBranch(query.trim(), config.onSelect)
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
    state.headBranch = name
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
    state.baseBranch = name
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
    throw new Error(message)
  }
  return payload
}

function stopReviewTimer() {
  if (state.reviewTimerId !== null) {
    clearInterval(state.reviewTimerId)
    state.reviewTimerId = null
  }
}

function resetRepoState() {
  state.repo = null
  state.repoError = null
  state.baseBranch = ''
  state.headBranch = ''
  state.loadingMoreBranches = false
  state.lookupBusy = false
  state.reviewing = false
  state.reviewRequestSeq += 1
  stopReviewTimer()
  state.reviewResult = null
  state.severityFilter = 'all'
  headCombobox.syncInputToSelected()
  baseCombobox.syncInputToSelected()
}

async function loadRepository(rawInput, force = false) {
  const trimmed = rawInput.trim()
  const candidate = normalizeRepoCandidate(trimmed)
  if (!candidate) {
    if (force) {
      if (state.repoAbort) state.repoAbort.abort()
      state.repoRequestSeq += 1
      resetRepoState()
      state.repoLoading = false
      state.repoError = '请输入有效的 GitHub 仓库地址（https://github.com/owner/repo 或 owner/repo）'
      renderUI()
    }
    return
  }

  if (!force && state.repo && state.repo.repo.toLowerCase() === candidate.toLowerCase() && !state.repoError) {
    return
  }

  if (state.repoAbort) state.repoAbort.abort()
  const controller = new AbortController()
  state.repoAbort = controller
  const reqSeq = ++state.repoRequestSeq

  // Switching repository immediately clears previous branches, selections and review results.
  resetRepoState()
  state.repoLoading = true
  renderUI()

  try {
    const data = await fetchJson(`/api/repo?repo=${encodeURIComponent(candidate)}`, {
      signal: controller.signal
    })
    if (reqSeq !== state.repoRequestSeq) return

    state.repo = data
    state.repoLoading = false
    state.repoError = null
    state.baseBranch = data.defaultBranch ?? ''
    state.headBranch = ''
    headCombobox.syncInputToSelected()
    baseCombobox.syncInputToSelected()
    renderUI()
  } catch (error) {
    if (error?.name === 'AbortError' || reqSeq !== state.repoRequestSeq) return
    state.repoLoading = false
    state.repoError = error instanceof Error ? error.message : '读取仓库失败，请稍后重试'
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

async function lookupExactBranch(refName, onFound) {
  if (!state.repo || state.lookupBusy) return
  const targetRepo = state.repo.repo
  const reqSeq = state.repoRequestSeq
  state.lookupBusy = true
  headCombobox.refreshIfOpen()
  baseCombobox.refreshIfOpen()

  try {
    const item = await fetchJson(
      `/api/branch?repo=${encodeURIComponent(targetRepo)}&ref=${encodeURIComponent(refName)}`
    )
    if (reqSeq !== state.repoRequestSeq || !state.repo || state.repo.repo !== targetRepo) return

    if (!state.repo.branches.some(b => b.name === item.name)) {
      state.repo.branches.push(item)
    }
    onFound(item.name)
    state.repoError = null
    headCombobox.syncInputToSelected()
    baseCombobox.syncInputToSelected()
  } catch (error) {
    if (reqSeq === state.repoRequestSeq) {
      state.repoError = error instanceof Error ? error.message : '未找到该分支'
    }
  } finally {
    if (reqSeq === state.repoRequestSeq) {
      state.lookupBusy = false
      renderUI()
      headCombobox.refreshIfOpen()
      baseCombobox.refreshIfOpen()
    }
  }
}

async function triggerReview() {
  if (!state.repo || !state.baseBranch || !state.headBranch || state.reviewing) return
  if (getClientPreflightIssue()) return

  const reqSeq = ++state.reviewRequestSeq
  const repoName = state.repo.repo
  const base = state.baseBranch
  const head = state.headBranch
  const mode = state.mode
  const focus = el.focusInput.value.trim()
  const budgetRaw = el.budgetInput.value.trim()

  const payload = { repo: repoName, base, head, mode }
  if (focus) payload.focus = focus
  if (budgetRaw) payload.budget = Number(budgetRaw)

  state.reviewing = true
  state.severityFilter = 'all'
  state.reviewStartedAt = Date.now()
  state.reviewResult = {
    kind: 'loading',
    repo: repoName,
    base,
    head,
    mode
  }
  stopReviewTimer()
  state.reviewTimerId = setInterval(() => {
    const elapsedEl = document.getElementById('review-elapsed')
    if (elapsedEl) {
      const secs = Math.max(0, Math.floor((Date.now() - state.reviewStartedAt) / 1000))
      elapsedEl.textContent = `已用时 ${secs} 秒`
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
        message: data.message ?? '无增量变更，未调用模型'
      }
    } else if (data.report) {
      state.reviewResult = {
        kind: 'report',
        exitCode: data.exitCode ?? 0,
        baseRef: data.baseRef ?? base,
        headRef: data.headRef ?? head,
        report: data.report
      }
    } else {
      state.reviewResult = {
        kind: 'error',
        message: '服务端返回了无法识别的审查结果'
      }
    }
  } catch (error) {
    if (reqSeq !== state.reviewRequestSeq) return
    state.reviewResult = {
      kind: 'error',
      message: error instanceof Error ? error.message : '代码审查失败，请重试'
    }
  } finally {
    if (reqSeq === state.reviewRequestSeq) {
      state.reviewing = false
      stopReviewTimer()
      renderUI()
    }
  }
}

function renderRepoStatus() {
  const container = el.repoStatus
  clearElement(container)
  container.className = 'repo-status'

  if (state.repoLoading) {
    container.classList.add('is-loading')
    container.appendChild(createNode('span', 'spinner'))
    container.appendChild(createNode('span', '', '正在从 GitHub 读取仓库信息与真实分支列表…'))
    return
  }

  if (state.repoError && !state.repo) {
    container.classList.add('is-error')
    container.appendChild(createNode('span', '', state.repoError))
    const retryBtn = createNode('button', 'inline-link-btn', '重试')
    retryBtn.type = 'button'
    retryBtn.addEventListener('click', () => loadRepository(el.repoInput.value, true))
    container.appendChild(retryBtn)
    return
  }

  if (!state.repo) {
    container.textContent = '输入仓库后将自动从 GitHub 读取仓库信息与真实分支列表'
    return
  }

  container.classList.add('is-loaded')
  const repoLink = document.createElement('a')
  repoLink.className = 'repo-link'
  repoLink.href = `https://github.com/${state.repo.repo}`
  repoLink.target = '_blank'
  repoLink.rel = 'noopener noreferrer'
  repoLink.textContent = state.repo.repo
  container.appendChild(repoLink)

  container.appendChild(createNode('span', 'meta-chip', state.repo.isPrivate ? '私有仓库' : '公开仓库'))
  container.appendChild(createNode('span', 'meta-chip', `默认基准 ${state.repo.defaultBranch}`))

  const moreNote = state.repo.pagination?.hasMore ? '（含更多分页）' : ''
  container.appendChild(createNode('span', 'meta-chip', `已加载 ${state.repo.branches.length} 个分支${moreNote}`))

  const refreshBtn = createNode('button', 'inline-link-btn', '刷新分支')
  refreshBtn.type = 'button'
  refreshBtn.disabled = state.reviewing
  refreshBtn.addEventListener('click', () => loadRepository(state.repo.repo, true))
  container.appendChild(refreshBtn)

  if (state.repoError) {
    const errText = createNode('span', '', ` · ${state.repoError}`)
    errText.style.color = 'var(--danger)'
    container.appendChild(errText)
  }
}

function renderCompareAndAdvanced() {
  if (!state.repo) {
    el.comparePanel.hidden = true
    el.branchCountHint.textContent = '请先加载仓库'
    el.resetBaseBtn.hidden = true
    el.advancedSummaryMeta.textContent = '默认基准分支 · 标准审查重点与预算'
    return
  }

  el.comparePanel.hidden = false
  const totalLoaded = state.repo.branches.length
  el.branchCountHint.textContent = state.repo.pagination?.hasMore
    ? `已加载 ${totalLoaded} 个分支，支持搜索、翻页或精确查找`
    : `共 ${totalLoaded} 个分支，支持按关键词和 / 搜索`

  const baseObj = getBranchByName(state.baseBranch)
  const headObj = getBranchByName(state.headBranch)

  el.compareBaseName.textContent = state.baseBranch || '—'
  el.compareBaseSha.textContent = baseObj ? shortSha(baseObj.sha) : ''
  el.compareBaseDefault.hidden = !state.baseBranch || state.baseBranch !== state.repo.defaultBranch

  el.compareHeadName.textContent = state.headBranch || '尚未选择'
  el.compareHeadSha.textContent = headObj ? shortSha(headObj.sha) : ''

  const preflightIssue = getClientPreflightIssue()
  if (preflightIssue) {
    el.preflightBanner.hidden = false
    el.preflightBanner.textContent = preflightIssue
  } else {
    el.preflightBanner.hidden = true
    el.preflightBanner.textContent = ''
  }

  el.resetBaseBtn.hidden = !state.baseBranch || state.baseBranch === state.repo.defaultBranch

  const parts = []
  parts.push(
    state.baseBranch === state.repo.defaultBranch
      ? `基准：${state.baseBranch}（默认）`
      : `基准：${state.baseBranch}（已自定义）`
  )
  if (el.focusInput.value.trim()) parts.push('自定义重点')
  if (el.budgetInput.value.trim()) parts.push(`预算 ${el.budgetInput.value.trim()} B`)
  el.advancedSummaryMeta.textContent = parts.join(' · ')
}

function renderModesAndSubmit() {
  const cfg = state.config
  if (cfg) {
    el.githubAuthBadge.textContent = cfg.github.tokenConfigured ? 'GitHub 已配置只读令牌' : 'GitHub 匿名模式'
    el.githubAuthBadge.className = 'env-pill' + (cfg.github.tokenConfigured ? ' is-ok' : '')

    const codex = cfg.modes.codex
    const auto = cfg.modes.auto

    el.modeCodexDot.className = 'status-dot ' + (codex.available ? 'is-ready' : 'is-off')
    el.modeCodexDesc.textContent = codex.detail
    el.modeCodexCard.classList.toggle('is-unavailable', !codex.available)
    el.modeCodexCard.classList.toggle('is-selected', state.mode === 'codex')
    el.modeCodexRadio.checked = state.mode === 'codex'

    el.modeAutoDot.className = 'status-dot ' + (auto.available ? 'is-ready' : 'is-off')
    el.modeAutoDesc.textContent = auto.detail
    el.modeAutoCard.classList.toggle('is-unavailable', !auto.available)
    el.modeAutoCard.classList.toggle('is-selected', state.mode === 'auto')
    el.modeAutoRadio.checked = state.mode === 'auto'
  }

  const modeAvailable = Boolean(cfg?.modes?.[state.mode]?.available)
  const preflightIssue = getClientPreflightIssue()
  const canSubmit =
    Boolean(state.repo) &&
    Boolean(state.baseBranch) &&
    Boolean(state.headBranch) &&
    !state.repoLoading &&
    !state.reviewing &&
    !preflightIssue &&
    modeAvailable

  el.startReviewBtn.disabled = !canSubmit
  el.startReviewBtn.textContent = state.reviewing ? '正在审查…' : '开始 CR'

  if (cfg && !modeAvailable) {
    el.submitNote.textContent = `当前所选「${cfg.modes[state.mode].label}」尚未在服务端就绪：${cfg.modes[state.mode].detail}`
  } else if (preflightIssue) {
    el.submitNote.textContent = preflightIssue
  } else {
    el.submitNote.textContent = '仅点击“开始 CR”后触发审查；凭据由服务端环境变量读取，不在浏览器填写或保存'
  }
}

function renderResults() {
  const sec = el.resultSection
  const res = state.reviewResult
  clearElement(sec)

  if (!res) {
    sec.hidden = true
    return
  }
  sec.hidden = false

  if (res.kind === 'loading') {
    const banner = createNode('div', 'result-banner is-loading')
    const left = createNode('div')
    const title = createNode('h3', 'banner-title')
    title.appendChild(createNode('span', 'spinner'))
    title.appendChild(createNode('span', '', `正在审查 ${res.repo}`))
    left.appendChild(title)

    const modeLabel = state.config?.modes?.[res.mode]?.label ?? res.mode
    left.appendChild(
      createNode('p', 'banner-sub', `比较 ${res.base} → ${res.head} · 引擎：${modeLabel} · 只读审查，不执行目标代码`)
    )
    banner.appendChild(left)

    const elapsed = createNode('span', 'meta-chip mono-text', '已用时 0 秒')
    elapsed.id = 'review-elapsed'
    banner.appendChild(elapsed)
    sec.appendChild(banner)

    const track = createNode('div', 'progress-track')
    track.appendChild(createNode('div', 'progress-bar'))
    sec.appendChild(track)
    return
  }

  if (res.kind === 'no_diff') {
    const banner = createNode('div', 'result-banner is-neutral')
    const left = createNode('div')
    left.appendChild(createNode('h3', 'banner-title', '无需审查 · 未消耗模型'))
    left.appendChild(createNode('p', 'banner-sub', res.message))
    banner.appendChild(left)
    sec.appendChild(banner)

    const meta = createNode('div', 'meta-line mono-text')
    meta.appendChild(createNode('span', '', `仓库：${res.repo}`))
    meta.appendChild(createNode('span', '', `方向：${res.base} → ${res.head}`))
    if (res.baseSha && res.headSha) {
      meta.appendChild(createNode('span', '', `SHA：${shortSha(res.baseSha)} → ${shortSha(res.headSha)}`))
    }
    sec.appendChild(meta)
    return
  }

  if (res.kind === 'error') {
    const banner = createNode('div', 'result-banner is-error')
    const left = createNode('div')
    left.appendChild(createNode('h3', 'banner-title', '审查未能完成'))
    left.appendChild(createNode('p', 'banner-sub', res.message))
    banner.appendChild(left)

    const retryBtn = createNode('button', 'secondary-btn', '重试审查')
    retryBtn.type = 'button'
    retryBtn.addEventListener('click', () => triggerReview())
    banner.appendChild(retryBtn)
    sec.appendChild(banner)
    return
  }

  // Report (findings | no_findings | incomplete)
  const report = res.report
  const findings = Array.isArray(report.findings) ? report.findings : []
  const warnings = Array.isArray(report.warnings) ? report.warnings : []
  const reviewed = Array.isArray(report.reviewed) ? report.reviewed : []

  let bannerClass = 'is-ok'
  let bannerHeading = '未发现问题'
  let bannerSub = `已完成 ${reviewed.length}/${report.stats.files} 个文件的补丁审查，未发现明确引入的问题。`

  if (report.status === 'incomplete' || res.exitCode === 2) {
    bannerClass = 'is-incomplete'
    bannerHeading =
      findings.length > 0
        ? `覆盖不完整 · 已发现 ${findings.length} 条问题`
        : '审查覆盖不完整（退出码 2）'
    bannerSub = '部分文件缺少文本补丁、超出预算或未被完整审查，结论仅供参考，请留意下方警告。'
  } else if (report.status === 'findings' || findings.length > 0) {
    bannerClass = 'is-findings'
    bannerHeading = `发现 ${findings.length} 条问题`
    bannerSub = '以下问题已校验改动行号，请结合上下文复核后修复。'
  }

  const banner = createNode('div', `result-banner ${bannerClass}`)
  const left = createNode('div')
  left.appendChild(createNode('h3', 'banner-title', bannerHeading))
  left.appendChild(createNode('p', 'banner-sub', bannerSub))
  banner.appendChild(left)

  const rerunBtn = createNode('button', 'secondary-btn', '重新审查')
  rerunBtn.type = 'button'
  rerunBtn.addEventListener('click', () => triggerReview())
  banner.appendChild(rerunBtn)
  sec.appendChild(banner)

  // Warnings
  if (warnings.length > 0) {
    const warnBox = createNode('div', 'warnings-box')
    warnBox.appendChild(createNode('h4', 'warnings-title', `覆盖警告（${warnings.length}）`))
    const ul = createNode('ul', 'warnings-list')
    for (const w of warnings) {
      ul.appendChild(createNode('li', '', w))
    }
    warnBox.appendChild(ul)
    sec.appendChild(warnBox)
  }

  // Stats
  const statsGrid = createNode('div', 'stats-grid')
  const statItems = [
    ['发现问题', `${findings.length} 条`],
    ['已审文件', `${reviewed.length} / ${report.stats.files}`],
    ['代码变更', `+${report.stats.additions} / -${report.stats.deletions}`],
    ['补丁体积', formatBytes(report.stats.patchBytes)]
  ]
  for (const [label, value] of statItems) {
    const card = createNode('div', 'stat-card')
    card.appendChild(createNode('div', 'stat-label', label))
    card.appendChild(createNode('div', 'stat-value', value))
    statsGrid.appendChild(card)
  }
  sec.appendChild(statsGrid)

  // Meta details
  const metaLine = createNode('div', 'meta-line')
  metaLine.appendChild(createNode('span', 'mono-text', `${report.source.repo}`))
  metaLine.appendChild(
    createNode(
      'span',
      'mono-text',
      `${res.baseRef} (${shortSha(report.source.base)}) → ${res.headRef} (${shortSha(report.source.head)})`
    )
  )
  metaLine.appendChild(createNode('span', 'mono-text', `共同祖先 ${shortSha(report.source.mergeBase)} · ${report.source.commits} 提交`))
  const modeText =
    report.mode === 'codex'
      ? `Codex CLI${report.model ? ` (${report.model})` : ''}`
      : report.mode === 'automatic'
        ? `API Key 模式${report.model ? ` (${report.model})` : ''}`
        : report.mode
  metaLine.appendChild(createNode('span', '', `引擎：${modeText}`))
  sec.appendChild(metaLine)

  // Findings list with severity filter
  if (findings.length > 0) {
    const counts = { high: 0, medium: 0, low: 0 }
    for (const f of findings) {
      if (f.severity in counts) counts[f.severity] += 1
    }

    const filterRow = createNode('div', 'filter-row')
    const filterGroup = createNode('div', 'filter-group')
    filterGroup.setAttribute('role', 'group')
    filterGroup.setAttribute('aria-label', '按严重程度筛选问题')

    const filters = [
      ['all', `全部 (${findings.length})`],
      ['high', `高 (${counts.high})`],
      ['medium', `中 (${counts.medium})`],
      ['low', `低 (${counts.low})`]
    ]
    for (const [key, label] of filters) {
      const btn = createNode('button', 'filter-chip' + (state.severityFilter === key ? ' is-active' : ''), label)
      btn.type = 'button'
      btn.setAttribute('aria-pressed', state.severityFilter === key ? 'true' : 'false')
      btn.addEventListener('click', () => {
        state.severityFilter = key
        renderResults()
      })
      filterGroup.appendChild(btn)
    }
    filterRow.appendChild(filterGroup)
    sec.appendChild(filterRow)

    const sorted = findings
      .filter(f => state.severityFilter === 'all' || f.severity === state.severityFilter)
      .slice()
      .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))

    const list = createNode('div', 'findings-list')
    if (sorted.length === 0) {
      list.appendChild(createNode('div', 'combobox-empty', '当前严重程度筛选下无问题'))
    } else {
      for (const f of sorted) {
        const card = createNode('article', `finding-card sev-${f.severity}`)
        const head = createNode('div', 'finding-head')
        head.appendChild(createNode('span', `sev-badge sev-${f.severity}`, SEVERITY_LABEL[f.severity] ?? f.severity))
        head.appendChild(createNode('span', 'finding-loc', `${f.file}:${f.line}`))
        head.appendChild(createNode('span', 'side-badge', f.side === 'old' ? '删除行 (old)' : '新增行 (new)'))
        card.appendChild(head)

        const details = createNode('div', 'finding-details')
        const rows = [
          ['依据与原因', f.reason],
          ['潜在影响', f.impact],
          ['修复建议', f.suggestion]
        ]
        for (const [k, v] of rows) {
          const row = createNode('div', 'finding-row')
          row.appendChild(createNode('div', 'finding-key', k))
          row.appendChild(createNode('div', 'finding-val', v))
          details.appendChild(row)
        }
        card.appendChild(details)
        list.appendChild(card)
      }
    }
    sec.appendChild(list)
  }

  // Reviewed files disclosure
  if (reviewed.length > 0) {
    const details = document.createElement('details')
    details.className = 'reviewed-details'
    const summary = createNode('summary', '', `查看已审查文件清单（${reviewed.length} 个文件）`)
    details.appendChild(summary)
    const ul = createNode('ul', 'reviewed-file-list')
    for (const file of reviewed) {
      ul.appendChild(createNode('li', '', file))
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
  el.focusInput.disabled = state.reviewing
  el.budgetInput.disabled = state.reviewing
  el.modeCodexRadio.disabled = state.reviewing
  el.modeAutoRadio.disabled = state.reviewing
  el.changeBaseBtn.disabled = state.reviewing
  el.resetBaseBtn.disabled = state.reviewing

  renderRepoStatus()
  renderCompareAndAdvanced()
  renderModesAndSubmit()
  renderResults()
}

// Event wiring
let repoDebounceTimer = null

el.repoInput.addEventListener('input', () => {
  const val = el.repoInput.value
  state.repoInputRaw = val
  clearTimeout(repoDebounceTimer)

  const candidate = normalizeRepoCandidate(val)
  if (state.repo && (!candidate || candidate.toLowerCase() !== state.repo.repo.toLowerCase())) {
    if (state.repoAbort) state.repoAbort.abort()
    state.repoRequestSeq += 1
    state.repoLoading = false
    resetRepoState()
    renderUI()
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
    if (normalizeRepoCandidate(val)) {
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

el.loadRepoBtn.addEventListener('click', () => {
  clearTimeout(repoDebounceTimer)
  loadRepository(el.repoInput.value, true)
})

el.changeBaseBtn.addEventListener('click', () => {
  el.advancedDetails.open = true
  baseCombobox.focus()
})

el.resetBaseBtn.addEventListener('click', () => {
  if (!state.repo) return
  state.baseBranch = state.repo.defaultBranch
  baseCombobox.syncInputToSelected()
  renderUI()
})

el.focusInput.addEventListener('input', () => renderCompareAndAdvanced())
el.budgetInput.addEventListener('input', () => renderCompareAndAdvanced())

el.modeCodexRadio.addEventListener('change', () => {
  if (el.modeCodexRadio.checked) {
    state.mode = 'codex'
    renderModesAndSubmit()
  }
})

el.modeAutoRadio.addEventListener('change', () => {
  if (el.modeAutoRadio.checked) {
    state.mode = 'auto'
    renderModesAndSubmit()
  }
})

el.form.addEventListener('submit', event => {
  event.preventDefault()
  triggerReview()
})

async function init() {
  try {
    const cfg = await fetchJson('/api/config')
    state.config = cfg
    state.mode = cfg.defaultMode ?? 'codex'
    if (cfg.limits?.defaultFocus) {
      el.focusInput.placeholder = cfg.limits.defaultFocus
    }
    if (cfg.limits?.defaultBudget) {
      el.budgetInput.placeholder = String(cfg.limits.defaultBudget)
    }
  } catch {
    el.githubAuthBadge.textContent = '配置读取失败'
  }
  renderUI()
}

init()
