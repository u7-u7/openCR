import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, prepare, report, type Result, type Task } from '../src/engine.ts'
import { complete } from '../src/model.ts'
import { validateReport } from './public/pr.js'
import { UserInputError } from './github.ts'
import { Denied, Stale, publicRepo, validId, type Repo, type Config, type GithubApp } from './github-app.ts'

type Subscription = Repo & { paused: boolean }
type Job = Repo & {
  key: string; pr: number; base: string; head: string; created: number
  attempts: number; next: number; running: boolean
}
type Entry = Pick<Job, 'id' | 'name' | 'installation' | 'pr' | 'base' | 'head' | 'key'> & {
  url: string; time: number; status: string; report?: ReturnType<typeof report>
  mail: 'disabled' | 'pending' | 'sent' | 'failed' | 'cancelled'
  tries: number; next: number
}
type State = {
  day: string; used: number
  owner: number; app: number; subscriptions: Subscription[]; jobs: Job[]; history: Entry[]
  deliveries: string[]; versions: string[]
}
const sha = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s)
const lifetime = 3600_000
class Limited extends Error {}

function runCodex(task: Task, model: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const worker = fileURLToPath(new URL('./codex-worker.ts', import.meta.url))
  return new Promise<Result>((resolve, reject) => {
    const child = execFile(process.execPath, [worker, model], {
      env, signal, timeout: 190_000, killSignal: 'SIGKILL', maxBuffer: 2_000_000
    }, (error, stdout) => {
      if (error) return reject(error)
      try { resolve(JSON.parse(stdout)) } catch (err) { reject(err) }
    })
    child.stdin?.on('error', reject)
    child.stdin?.end(JSON.stringify(task))
  })
}

export function reviewQueue(config: Config, github: GithubApp, fetchFn: typeof fetch) {
  mkdirSync(config.dir, { recursive: true, mode: 0o700 })
  const dir = lstatSync(config.dir)
  check(dir.isDirectory() && !(dir.mode & 0o077) && dir.uid === process.getuid?.(), '状态目录权限不安全')
  const path = join(config.dir, 'queue.json')
  const state: State = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {
    day: '', used: 0, owner: config.owner, app: config.app, subscriptions: [], jobs: [], history: [], deliveries: [], versions: []
  }
  check(state.owner === config.owner && state.app === config.app &&
    [state.subscriptions, state.jobs, state.history, state.deliveries, state.versions].every(Array.isArray), '状态不匹配')
  function rememberVersion(key: string) {
    if (!state.versions.includes(key)) state.versions = [key, ...state.versions].slice(0, 2048)
  }
  // 旧版运行中的任务可能尚未记录版本，恢复后即使先暂停也不能再次付费。
  for (const job of state.jobs) if (job.running) rememberVersion(job.key)
  const shutdown = new AbortController()
  let stopped = false
  let busy = false
  function save() {
    try {
      const temp = path + '.tmp'
      writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flush: true })
      renameSync(temp, path)
    } catch (err) {
      stopped = true
      throw err
    }
  }
  function active(id: number, installation: number) {
    return state.subscriptions.find(s => s.id === id && s.installation === installation && !s.paused)
  }
  // 单管理员共用一个标记，首次启用尚无订阅时也能作废在途查权。
  let generation = Symbol()
  function pause(s: Subscription) {
    generation = Symbol()
    s.paused = true
    state.jobs = state.jobs.filter(j => j.id !== s.id)
    for (const h of state.history) if (h.id === s.id && h.mail === 'pending') h.mail = 'cancelled'
  }
  function manage(id: number, repo?: Repo, remove = false) {
    const current = state.subscriptions.find(s => s.id === id)
    if (!repo && !current) {
      generation = Symbol()
      throw new UserInputError('未托管该仓库', 404)
    }
    if (current && repo && !current.paused && current.name === repo.name && current.installation === repo.installation) return
    if (current) pause(current)
    if (repo || remove) state.subscriptions = state.subscriptions.filter(s => s.id !== id)
    if (repo) state.subscriptions.push({ ...repo, paused: false })
    save()
  }

  function remember(delivery: string, digest: string) {
    state.deliveries = [delivery, digest, ...state.deliveries].slice(0, 4096)
    save()
    return true
  }

  function receive(event: string, delivery: string, digest: string, data: any) {
    // 旧存储按 [投递 ID, HMAC] 成对排列。签名只覆盖正文，不能把请求头当作摘要。
    if (state.deliveries.some((id, i) => i % 2 === 0 && id === delivery)) return false
    if (event === 'github_app_authorization' && data?.action === 'revoked' && data.sender?.id === config.owner) {
      generation = Symbol()
      github.revoke()
      for (const sub of state.subscriptions) pause(sub)
      return remember(delivery, digest)
    }
    const installation = data?.installation?.id
    if (!validId(installation)) return false
    const { action, repository: r, pull_request: p } = data
    if ((event === 'installation' && ['deleted', 'suspend'].includes(action)) ||
        (event === 'installation_repositories' && action === 'removed')) {
      generation = Symbol()
      for (const s of state.subscriptions) {
        if (s.installation === installation && (event === 'installation' ||
          data.repositories_removed?.some((item: Repo) => item.id === s.id))) pause(s)
      }
    } else {
      if (state.deliveries.some((mac, i) => i % 2 === 1 && mac === digest)) return false
      const sub = active(r?.id, installation)
      if (event !== 'pull_request' || !sub || !publicRepo(r, sub) ||
        !['opened', 'ready_for_review', 'synchronize', 'reopened'].includes(action) ||
        p?.draft !== false || p.state !== 'open' || !validId(p.number) || p.number !== data.number ||
        p.base?.repo?.id !== sub.id || !sha(p.base.sha) || !sha(p.head?.sha)) return false
      const key = [installation, sub.id, p.number, p.base.sha, p.head.sha].join('-')
      if (state.jobs.some(j => j.key === key) || state.versions.includes(key)) return false
      if (state.jobs.length >= 32) throw new UserInputError('队列已满', 503)
      state.jobs.push({ id: sub.id, installation, name: sub.name, key, pr: p.number, base: p.base.sha,
        head: p.head.sha, created: Date.now(), attempts: 0, running: false, next: 0 })
    }
    return remember(delivery, digest)
  }

  async function review(job: Job) {
    const get = await github.reader(job)
    async function verify() {
      const p = await get('/pulls/' + job.pr)
      if (!publicRepo(p.base?.repo, job)) throw new Denied()
      if (p.number !== job.pr || p.state !== 'open' || p.draft !== false || p.base.sha !== job.base ||
        p.head?.sha !== job.head || !validId(p.changed_files) || !validId(p.commits) ||
        !state.jobs.includes(job) || stopped || Date.now() - job.created > lifetime) throw new Stale()
      return p.changed_files as number
    }
    const expectedFiles = await verify()
    const diff = await get('/compare/' + job.base + '...' + job.head)
    check(diff.base_commit?.sha === job.base && sha(diff.merge_base_commit?.sha) && validId(diff.total_commits) &&
      Array.isArray(diff.files) && !diff.too_large, '无效的比较结果')
    const task = prepare({ repo: job.name, pr: job.pr, base: job.base, head: job.head, expectedFiles,
      mergeBase: diff.merge_base_commit.sha, commits: diff.total_commits }, diff.files)
    if (await verify() !== expectedFiles || !state.jobs.includes(job) || stopped) throw new Stale()
    // 持久化付费边界。进程意外退出时无法断定供应商是否已扣费，不自动重发。
    const day = new Date().toISOString().slice(0, 10)
    if (day !== state.day) {
      state.day = day
      state.used = 0
    }
    let result: Result = { taskId: task.taskId, reviewed: [], findings: [] }
    if (task.stats.included) {
      if (state.used >= config.daily) throw new Limited()
      state.used++
      job.running = true
      rememberVersion(job.key)
      save()
      result = config.codexEnv ? await runCodex(task, config.model, config.codexEnv, shutdown.signal)
        : await complete(task, config.base!, config.model, config.modelKey, config.provider)
    }
    const output = report(task, result, config.codexEnv ? 'codex' : 'automatic', config.model)
    check(Buffer.byteLength(JSON.stringify(output)) <= 256_000, '报告过大')
    check(validateReport(output).ok, '报告未通过页面校验')
    if (await verify() !== expectedFiles) throw new Stale()
    return output
  }

  async function processJob(job: Job) {
    let result: Entry['report']
    let status = 'failed'
    if (!job.running && Date.now() - job.created < lifetime) {
      try {
        result = await review(job)
        status = result.status
      } catch (error) {
        if (stopped || !state.jobs.includes(job)) return
        if (error instanceof Denied) {
          const sub = active(job.id, job.installation)
          if (sub) pause(sub)
          status = 'revoked'
        } else if (error instanceof Stale) status = 'stale'
        else if (error instanceof Limited) status = 'limited'
        else if (!job.running && ++job.attempts < 3) {
          job.next = Date.now() + job.attempts * 15_000
          save()
          return
        }
      }
    } else status = job.running ? 'interrupted' : 'expired'
    if (stopped || (status !== 'revoked' && !state.jobs.includes(job))) return
    const { id, name, installation, pr, base, head, key } = job
    state.jobs = state.jobs.filter(j => j !== job)
    // 付费后的版本已记录。预检时仍为草稿或已关闭的 PR 可由新事件重新触发。
    if (status !== 'stale') rememberVersion(key)
    state.history = state.history.filter(h => h.key !== key)
    state.history.unshift({ id, name, installation, pr, base, head, key, status, report: result,
      time: Date.now(), url: 'https://github.com/' + name + '/pull/' + pr,
      mail: config.mail && !['revoked', 'stale', 'expired', 'limited'].includes(status) ? 'pending' : 'disabled', tries: 0, next: 0 })
    state.history = state.history.slice(0, 50)
    save()
  }

  async function notify(entry: Entry) {
    const mail = config.mail
    if (!active(entry.id, entry.installation)) {
      entry.mail = 'cancelled'
      save()
      return
    }
    if (!mail || Date.now() - entry.time > lifetime || entry.tries >= 3) {
      entry.mail = 'failed'
      save()
      return
    }
    entry.tries++
    entry.next = Date.now() + 30_000 * entry.tries
    save()
    const summary = entry.report ? '已审查 ' + entry.report.reviewed.length + '/' + entry.report.source.expectedFiles +
      ' 个文件，发现 ' + entry.report.findings.length + ' 项问题，' + entry.report.warnings.length + ' 条警告。' : '审查未完成。'
    try {
      await github.reader(entry)
      if (stopped || entry.mail !== 'pending' || !active(entry.id, entry.installation)) return
      const response = await fetchFn('https://api.resend.com/emails', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Authorization: 'Bearer ' + mail.key, 'Content-Type': 'application/json', 'Idempotency-Key': entry.key },
        body: JSON.stringify({ from: mail.from, to: [mail.to], subject: 'openCR ' + entry.name + ' #' + entry.pr + ' ' + entry.status,
          text: entry.url + '\n' + entry.head + '\n' + summary + '请在本机查看详情。' })
      })
      await response.body?.cancel()
      if (response.ok) entry.mail = 'sent'
    } catch (error) {
      if (error instanceof Denied && !stopped && entry.mail === 'pending') {
        const sub = active(entry.id, entry.installation)
        if (sub) pause(sub)
      }
    }
    if (entry.mail === 'pending' && entry.tries >= 3) entry.mail = 'failed'
    if (!stopped) save()
  }

  async function tick() {
    if (busy || stopped) return
    busy = true
    try {
      const mail = state.history.find(h => h.mail === 'pending' && h.next <= Date.now())
      const job = state.jobs.find(j => j.next <= Date.now())
      if (mail) await notify(mail)
      else if (job) await processJob(job)
    } catch {
      stopped = true
      console.error('openCR 自动审查已停止，请检查状态目录')
    } finally {
      busy = false
    }
  }
  const timer = setInterval(tick, 250).unref()
  return { state, manage, receive, generation: () => generation, available: () => !stopped, close() {
    stopped = true
    shutdown.abort()
    clearInterval(timer)
  } }
}
