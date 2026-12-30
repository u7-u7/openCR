import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, instruction, type Result, type Task } from './engine.ts'

function object(properties: Record<string, unknown>) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

const string = { type: 'string' }
const schema = object({
  taskId: string,
  reviewed: { type: 'array', items: string },
  findings: { type: 'array', items: object({
    file: string, side: { enum: ['new', 'old'] }, line: { type: 'integer' },
    severity: { enum: ['high', 'medium', 'low'] }, reason: string, impact: string, suggestion: string
  }) }
})

// Codex 0.180.0 registers apply_patch from model metadata independently of shell_tool.
// Pin the only catalog entry so the CLI cannot select a tool-enabled default model.
export const reviewModel = 'gpt-6.3-astra'
const catalog = (model: string) => ({ models: [{
  slug: model, display_name: model, visibility: 'list', supported_in_api: true, priority: 1,
  base_instructions: instruction, supported_reasoning_levels: [], support_verbosity: true,
  context_window: 272000, truncation_policy: { mode: 'tokens', limit: 10000 },
  tool_mode: 'direct', shell_type: 'disabled', apply_patch_tool_type: null,
  experimental_supported_tools: [], node_repl_disabled: true, include_apps_usage_instructions: false
}] })

const disabled = [
  'apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'shell_snapshot', 'browser_use', 'computer_use',
  'image_generation', 'view_image', 'code_mode', 'js_repl', 'multi_agent', 'multi_agent_v2',
  'skill_mcp_dependency_install', 'workspace_dependencies', 'host_skills_read',
  'sleep_tool', 'request_permissions_tool', 'goals'
]

// Accept only a completed, tool-free turn. Never forward Codex diagnostics or intermediate messages.
function resultFromEvents(bytes: Buffer): Result {
  try {
    const log = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const events = log.trim().split('\n').map(line => JSON.parse(line))
    check(events[0].type === 'thread.started' && events[1].type === 'turn.started' &&
      events.at(-1).type === 'turn.completed', '审查未完成')
    let final: string | undefined
    for (const { type, item } of events.slice(2, -1)) {
      check(['item.started', 'item.completed'].includes(type) &&
        ['reasoning', 'agent_message'].includes(item.type), '出现非审查事件')
      if (type === 'item.completed' && item.type === 'agent_message' && item.phase === 'final_answer') {
        check(final === undefined && typeof item.text === 'string', '最终消息异常')
        final = item.text
      }
    }
    check(final, '缺少最终消息')
    return JSON.parse(final)
  } catch {
    throw new Error('Codex 未正常完成、调用了工具或未返回有效 JSON')
  }
}

export function codexArgs(cwd: string, model = reviewModel) {
  check(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model), 'Codex 模型名无效')
  const path = join(cwd, 'schema.json')
  const catalogPath = join(cwd, 'models.json')
  writeFileSync(path, JSON.stringify(schema))
  writeFileSync(catalogPath, JSON.stringify(catalog(model)))
  return [
    '--no-daemon', 'exec', '--strict-config', '--model', model, '--ephemeral', '--skip-git-repo-check',
    '--ignore-user-config', '--ignore-rules',
    '--sandbox', 'read-only', '--web-search', 'disabled', '--no-read-memories', '--no-subagents',
    ...disabled.flatMap(name => ['--disable', name]),
    '-c', 'approval_policy="never"', '-c', 'project_doc_max_bytes=0',
    '-c', 'model_catalog_json=' + JSON.stringify(catalogPath),
    '-c', 'tools.experimental_request_user_input.enabled=false', '-c', 'tools.update_plan.enabled=false',
    '--output-schema', path, '--json', '-'
  ]
}

export function codex(task: Task, timeout = 180_000, model = reviewModel): Result {
  const cwd = mkdtempSync(join(tmpdir(), 'opencr-'))
  try {
    const { HOME, PATH, CODEX_HOME } = process.env
    const run = spawnSync('codex', codexArgs(cwd, model), {
      cwd, env: { HOME, PATH, CODEX_HOME }, stdio: ['pipe', 'pipe', 'ignore'],
      input: JSON.stringify(task), timeout, killSignal: 'SIGKILL', maxBuffer: 2_000_000
    })
    const code = (run.error as NodeJS.ErrnoException | undefined)?.code
    check(code !== 'ETIMEDOUT', 'Codex 审查超时')
    check(code !== 'ENOBUFS', 'Codex 事件流超过 2 MB')
    check(!run.error, '无法运行 codex，请检查本机安装和 PATH')
    check(run.status === 0, 'Codex 执行失败，请检查登录状态、CLI 版本和网络')
    return resultFromEvents(run.stdout)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
