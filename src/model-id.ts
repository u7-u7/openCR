import { check } from './engine.ts'

export const MAX_MODEL_ID_LENGTH = 128

// codex/claude accept short names only; API models may look like `vendor/name:tag`.
const CODEX_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const API_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/

export type ModelKind = 'codex' | 'api'

// Credentials must never travel as a model name, so refuse anything shaped like a token or key.
export function looksLikeSecret(value: string): boolean {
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

// Returns why a trimmed, non-empty model name is refused, or undefined when it is fine. Never echoes the value.
export function modelIdProblem(model: string, kind: ModelKind): string | undefined {
  if (model.length > MAX_MODEL_ID_LENGTH) return `模型 ID 不能超过 ${MAX_MODEL_ID_LENGTH} 个字符`
  if (looksLikeSecret(model)) return '模型 ID 看起来像密钥，请只填写模型名称'
  if (!(kind === 'codex' ? CODEX_MODEL_RE : API_MODEL_RE).test(model) || model.includes('..') || model.includes('//')) {
    return kind === 'codex' ? '模型 ID 仅支持字母、数字、点、下划线和连字符' : '模型 ID 仅支持字母、数字及 . _ - : / @ + 字符'
  }
  return undefined
}

// CLI selection: a valid explicit --model wins and an unused environment default is never looked at;
// otherwise the environment default (blank means unset) must itself be valid. Throws before anything is sent or spawned.
export function pickModel(explicit: string | undefined, envDefault: string | undefined, kind: ModelKind): string | undefined {
  const raw = explicit ?? (envDefault?.trim() ? envDefault : undefined)
  if (raw === undefined) return undefined
  const model = raw.trim()
  check(model, '模型 ID 不能为空')
  const problem = modelIdProblem(model, kind)
  check(!problem, problem ?? '')
  return model
}
