// 仅由后台以隔离环境启动。同步 Codex 适配器在独立进程中执行。
import { readFileSync } from 'node:fs'
import { codex } from '../src/codex.ts'

try {
  const task = JSON.parse(readFileSync(0, 'utf8'))
  process.stdout.write(JSON.stringify(codex(task, 180_000, process.argv[2])))
} catch {
  process.exitCode = 1
}
