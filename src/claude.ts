import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, instruction, type Result, type Task } from './engine.ts'

export function claudeArgs(model: string) {
  return [
    '--print', '--bare', '--safe-mode', '--restricted', '--tools', '', '--strict-mcp-config',
    '--disable-slash-commands', '--no-session-persistence', '--max-turns', '1',
    '--model', model, '--system-prompt', instruction, '--output-format', 'json'
  ]
}

export function claude(task: Task, model: string): Result {
  const { PATH, ANTHROPIC_API_KEY } = process.env
  check(ANTHROPIC_API_KEY, 'Claude Code 隔离模式需要 ANTHROPIC_API_KEY')
  check(!process.env.ANTHROPIC_BASE_URL, 'Claude Code 仅使用官方端点，自定义地址请使用 auto --provider anthropic')
  const cwd = mkdtempSync(join(tmpdir(), 'opencr-'))
  try {
    const run = spawnSync('claude', claudeArgs(model), {
      cwd, env: { PATH, HOME: cwd, ANTHROPIC_API_KEY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      input: JSON.stringify(task), stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 180_000, killSignal: 'SIGKILL', maxBuffer: 2_000_000
    })
    check(!run.error && run.status === 0, 'Claude Code 执行失败，请检查安装、版本、密钥、超时或输出大小')
    try {
      const event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(run.stdout))
      check(event?.type === 'result' && event.subtype === 'success' && event.is_error === false &&
        event.stop_reason === 'end_turn' && event.num_turns === 1 && typeof event.result === 'string' &&
        !event.permission_denials?.length, '审查未完成')
      return JSON.parse(event.result)
    } catch {
      throw new Error('Claude Code 未正常完成单轮审查或未返回有效 JSON')
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
}
