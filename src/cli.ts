#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { github, replayTask, target } from './github.ts'
import { check, instruction, prepare, render, report, type Task } from './engine.ts'
import { codex, reviewModel } from './codex.ts'
import { claude } from './claude.ts'
import { complete } from './model.ts'
import { pickModel } from './model-id.ts'

const usage = `opencr export|auto|codex|claude (--repo owner/name --base ref --head ref | --repo owner/name --pr 42 | --pr URL) [--focus 重点] [--budget 字节]
opencr codex --task task.json [--model 模型名] [--format text|json]
opencr import --task task.json --result result.json
除 export 外可加 --format text|json。自动审查可加 --model 模型名。
公开仓库可显式设置 OPENCR_GITHUB_CLIENT=gh，默认 api。
codex 复用本机登录，claude 需要 ANTHROPIC_API_KEY。
auto [--provider chat|responses|anthropic|gemini] [--base-url API根地址]
也可配置 OPENCR_PROVIDER、OPENCR_BASE_URL、OPENCR_MODEL、OPENCR_API_KEY。`

function read(path: string, limit?: number) {
  try {
    if (limit) {
      const stat = statSync(path)
      if (!stat.isFile() || stat.size > limit) throw new Error()
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)))
  } catch {
    throw new Error('无法读取任务或结果 JSON')
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!command || command === '--help') return console.log(usage)
  check(['export', 'auto', 'codex', 'claude', 'import'].includes(command), usage)
  const keys = command === 'import' ? ['task', 'result', 'format'] : ['repo', 'base', 'head', 'pr', 'focus', 'budget', 'expect-base', 'expect-head']
  if (['auto', 'codex', 'claude'].includes(command)) keys.push('format', 'model')
  if (command === 'codex') keys.push('task')
  if (command === 'auto') keys.push('provider', 'base-url')
  const options = Object.fromEntries(keys.map(key => [key, { type: 'string' as const }]))
  const { values, tokens } = parseArgs({ args, options, tokens: true })
  const format = values.format ?? 'text'
  check(format === 'text' || format === 'json', '格式仅支持 text 或 json')
  // 模型名（显式优先，否则环境默认）在任何网络请求或模型进程之前校验，拒绝密钥形状与非法名，且不回显。
  const envModel = ({ auto: 'OPENCR_MODEL', codex: 'OPENCR_CODEX_MODEL', claude: 'OPENCR_CLAUDE_MODEL' } as Record<string, string>)[command]
  const chosen = envModel && pickModel(values.model, process.env[envModel], command === 'auto' ? 'api' : 'codex')
  let task: Task
  let output: ReturnType<typeof report>
  if (command === 'import') {
    check(values.task && values.result, usage)
    task = read(values.task).task
    output = report(task, read(values.result), 'bridge')
  } else {
    if (values.task !== undefined) {
      check(values.task && tokens.filter(t => t.kind === 'option' && t.name === 'task').length === 1 &&
        Object.keys(values).every(k => ['task', 'model', 'format'].includes(k)), '--task 只能指定一次，且仅可搭配 --model 和 --format')
      task = replayTask(read(values.task, 16_000_000))
    } else {
      // Pinned PR guard (used by the web UI): only for --pr, always as a pair of full SHAs.
      const { 'expect-base': expectBase, 'expect-head': expectHead } = values
      if (expectBase !== undefined || expectHead !== undefined) {
        check(values.pr !== undefined && values.base === undefined && values.head === undefined &&
          expectBase !== undefined && expectHead !== undefined && /^[0-9a-f]{40}$/i.test(expectBase) && /^[0-9a-f]{40}$/i.test(expectHead),
          '--expect-base 与 --expect-head 只能成对用于 --pr，且必须是完整的 40 位 SHA')
      }
      const client = process.env.OPENCR_GITHUB_CLIENT
      const { source, files } = await github(target(values), client === 'gh' ? undefined : process.env.OPENCR_GITHUB_TOKEN, client,
        expectBase === undefined ? undefined : { base: expectBase, head: expectHead! })
      task = prepare(source, files, values.focus, values.budget === undefined ? undefined : Number(values.budget))
    }
    if (command === 'export') {
      console.log(JSON.stringify({ instruction, task }, null, 2))
      if (task.warnings.length) {
        console.error('任务不完整，请检查 task.warnings')
        process.exitCode = 2
      }
      return
    }
    check(task.stats.included, '无可审查的补丁，请用 export 检查警告')
    if (command === 'codex') {
      const model = chosen || reviewModel
      output = report(task, codex(task, undefined, model), 'codex', model)
    } else if (command === 'claude') {
      const model = chosen || 'sonnet'
      output = report(task, claude(task, model), 'claude', model)
    } else {
      const { OPENCR_BASE_URL: base, OPENCR_API_KEY: key } = process.env
      const url = values['base-url'] ?? base
      const model = chosen
      const provider = values.provider ?? process.env.OPENCR_PROVIDER
      check(!key || !base || base === url, '切换端点时请同步更新 OPENCR_BASE_URL 和 OPENCR_API_KEY')
      check(url && model && model.trim(), '请配置 OPENCR_BASE_URL 和 OPENCR_MODEL，或使用 export')
      output = report(task, await complete(task, url, model, key, provider), 'automatic', model)
    }
  }
  console.log(format === 'json' ? JSON.stringify(output, null, 2) : render(output, task.files))
  if (output.status === 'incomplete') process.exitCode = 2
}

main().catch(error => {
  const message = error instanceof Error && error.constructor === Error ? error.message : '参数、数据格式或接口地址异常，请检查输入'
  console.error(JSON.stringify({ status: 'error', message }))
  process.exitCode = 1
})
