// PR 地址解析、GitHub 固定链接与本地报告校验。浏览器与服务端共用，无副作用、不访问网络与 DOM。

export const MAX_REPORT_BYTES = 2_000_000

const NAME = /^[A-Za-z0-9._-]+$/
const SHA = /^[0-9a-f]{40}$/
const HASH = /^[0-9a-f]{64}$/
// 孤立代理项无法做 URL 编码（encodeURIComponent 会抛 URIError），引擎也同样拒绝。
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const UNSAFE_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g
const MODES = ['automatic', 'bridge', 'codex', 'claude']
const SEVERITIES = ['high', 'medium', 'low']
const REPORT_KEYS = ['status', 'taskId', 'mode', 'model', 'source', 'focus', 'stats', 'reviewed', 'warnings', 'findings']
const SOURCE_KEYS = ['repo', 'base', 'head', 'mergeBase', 'commits', 'pr', 'expectedFiles']
const STATS_KEYS = ['files', 'additions', 'deletions', 'included', 'patchBytes']
const FINDING_KEYS = ['file', 'side', 'line', 'severity', 'reason', 'impact', 'suggestion']

export function validRepo(value) {
  if (typeof value !== 'string') return false
  const parts = value.split('/')
  return (
    parts.length === 2 &&
    parts.every(p => NAME.test(p) && p !== '.' && p !== '..') &&
    parts[0].length <= 39 &&
    parts[1].length <= 100
  )
}

// https://github.com/owner/repo/pull/123 （可带 /files、/commits、/checks、查询串与锚点）。不是 PR 地址时返回 null。
export function parsePullUrl(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text || text.length > 500 || !/^https:\/\//i.test(text)) return null
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.port || url.username || url.password) {
    return null
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d{0,9})(?:\/(?:files|commits|checks))?\/?$/.exec(url.pathname)
  if (!match) return null
  const repo = `${match[1]}/${match[2]}`
  const number = Number(match[3])
  return validRepo(repo) && Number.isSafeInteger(number) ? { repo, number } : null
}

export function validPath(path) {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 500 &&
    path.replace(UNSAFE_TEXT, '') === path &&
    !LONE_SURROGATE.test(path) &&
    !path.includes('\\') &&
    path.split('/').every(part => part && part !== '.' && part !== '..')
  )
}

export function pullUrl(repo, number) {
  return validRepo(repo) && Number.isSafeInteger(number) && number > 0 ? `https://github.com/${repo}/pull/${number}` : null
}

// 仅为新增行/文件生成固定 SHA 的 blob 地址。无法确认路径的旧侧（可能重命名或已删除）不生成链接。
export function blobUrl(repo, sha, path, line) {
  if (!validRepo(repo) || !SHA.test(sha) || !validPath(path)) return null
  if (line !== undefined && !(Number.isSafeInteger(line) && line > 0)) return null
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  return `https://github.com/${repo}/blob/${sha}/${encoded}${line === undefined ? '' : `#L${line}`}`
}

export function findingUrl(source, finding, withLine = true) {
  if (!source || !finding || finding.side !== 'new') return null
  return blobUrl(source.repo, source.head, finding.file, withLine ? finding.line : undefined)
}

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function int(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

function text(value, max, required = true) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) return null
  return value.replace(UNSAFE_TEXT, '')
}

function onlyKeys(obj, keys) {
  return Object.keys(obj).every(key => keys.includes(key))
}

// 校验并复制一份本地 openCR JSON 报告。只接受 CLI 产出的精确形状，并核对状态、文件数与行号一致性；
// 返回的新对象仅含白名单字段，调用方必须用 textContent 渲染。
export function validateReport(raw) {
  const fail = message => ({ ok: false, message })
  if (!plain(raw) || !onlyKeys(raw, REPORT_KEYS)) return fail('不是 openCR 报告：顶层字段缺失或含未知字段')
  const { status, taskId, mode, source, stats } = raw
  if (!['findings', 'no_findings', 'incomplete'].includes(status)) return fail('报告状态无效')
  if (typeof taskId !== 'string' || !HASH.test(taskId)) return fail('报告 taskId 无效')
  if (!MODES.includes(mode)) return fail('报告模式无效')
  if (raw.model !== undefined && !(typeof raw.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(raw.model))) {
    return fail('报告模型名无效')
  }

  if (!plain(source) || !onlyKeys(source, SOURCE_KEYS)) return fail('报告来源无效')
  if (!validRepo(source.repo)) return fail('报告仓库不是有效的 GitHub owner/repo')
  for (const key of ['base', 'head', 'mergeBase']) {
    if (typeof source[key] !== 'string' || !SHA.test(source[key])) return fail('报告中的提交 SHA 必须是 40 位小写十六进制')
  }
  if (!int(source.commits, 0, 1_000_000)) return fail('报告提交数无效')
  const isPr = source.pr !== undefined || source.expectedFiles !== undefined
  if (isPr && !(int(source.pr, 1, 2_000_000_000) && int(source.expectedFiles, 0, 1_000_000))) return fail('报告 PR 编号或文件总数无效')

  if (!plain(stats) || !onlyKeys(stats, STATS_KEYS) || !STATS_KEYS.every(key => int(stats[key], 0, 1_000_000_000))) {
    return fail('报告统计无效')
  }
  if (stats.included > stats.files || stats.patchBytes > 1_000_000) return fail('报告统计互相矛盾')
  // 与 engine.prepare 一致：每个含补丁的文件至少占 1 字节，没有含补丁文件则字节数必为 0。
  if ((stats.included === 0) !== (stats.patchBytes === 0) || stats.patchBytes < stats.included) return fail('报告补丁字节数与含补丁文件数矛盾')
  const focus = text(raw.focus, 500)
  if (focus === null) return fail('报告审查重点无效')

  const { reviewed, warnings, findings } = raw
  if (!Array.isArray(reviewed) || reviewed.length > 300 || !reviewed.every(validPath) || new Set(reviewed).size !== reviewed.length) {
    return fail('已审查文件清单无效或含重复')
  }
  if (reviewed.length > stats.included) return fail('已审查文件数超过含补丁文件数')
  if (!Array.isArray(warnings) || warnings.length > 600) return fail('报告警告无效')
  const cleanWarnings = warnings.map(w => text(w, 1000))
  if (cleanWarnings.includes(null)) return fail('报告警告无效')
  if (!Array.isArray(findings) || findings.length > 1000) return fail('报告问题列表无效')

  const known = new Set(reviewed)
  const cleanFindings = []
  for (const [i, item] of findings.entries()) {
    const label = `第 ${i + 1} 条问题`
    if (!plain(item) || !onlyKeys(item, FINDING_KEYS) || !FINDING_KEYS.every(key => key in item)) return fail(`${label}字段无效`)
    if (!known.has(item.file)) return fail(`${label}不在已审查文件内`)
    if (item.side !== 'new' && item.side !== 'old') return fail(`${label}的位置侧无效`)
    if (!int(item.line, 1, 100_000_000)) return fail(`${label}的行号无效`)
    if (!SEVERITIES.includes(item.severity)) return fail(`${label}的严重程度无效`)
    const [reason, impact, suggestion] = [item.reason, item.impact, item.suggestion].map(v => text(v, 8000))
    if (reason === null || impact === null || suggestion === null) return fail(`${label}的说明为空或过长`)
    cleanFindings.push({ file: item.file, side: item.side, line: item.line, severity: item.severity, reason, impact, suggestion })
  }

  const expected = warnings.length ? 'incomplete' : findings.length ? 'findings' : 'no_findings'
  if (status !== expected) return fail('报告状态与警告/问题数量不一致')
  if (!warnings.length && (stats.included !== stats.files || reviewed.length !== stats.included)) {
    return fail('报告声称完整，但已审查文件数与文件总数不符')
  }
  // engine.prepare 对 0 文件与达到 300 文件边界的对比一定带警告，无警告的此类报告只能是伪造或被截断的。
  if (!warnings.length && (stats.files === 0 || stats.files >= 300)) return fail('报告声称完整，但文件数为 0 或已达 300 文件边界')
  if (isPr && source.expectedFiles !== stats.files && !warnings.length) return fail('PR 文件总数与统计不符，却未标记为不完整')

  const report = {
    status,
    taskId,
    mode,
    ...(raw.model === undefined ? {} : { model: raw.model }),
    source: {
      repo: source.repo,
      base: source.base,
      head: source.head,
      mergeBase: source.mergeBase,
      commits: source.commits,
      ...(isPr ? { pr: source.pr, expectedFiles: source.expectedFiles } : {})
    },
    focus,
    stats: { files: stats.files, additions: stats.additions, deletions: stats.deletions, included: stats.included, patchBytes: stats.patchBytes },
    reviewed: [...reviewed],
    warnings: cleanWarnings,
    findings: cleanFindings
  }
  return { ok: true, report }
}
