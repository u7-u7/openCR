export const MAX_REPORT_BYTES: number
export type LocalReport = {
  status: 'findings' | 'no_findings' | 'incomplete'
  taskId: string
  mode: string
  model?: string
  source: { repo: string; base: string; head: string; mergeBase: string; commits: number; pr?: number; expectedFiles?: number }
  focus: string
  stats: { files: number; additions: number; deletions: number; included: number; patchBytes: number }
  reviewed: string[]
  warnings: string[]
  findings: Array<{
    file: string
    side: 'new' | 'old'
    line: number
    severity: 'high' | 'medium' | 'low'
    reason: string
    impact: string
    suggestion: string
  }>
}
export function validRepo(value: unknown): boolean
export function validPath(path: unknown): boolean
export function parsePullUrl(raw: unknown): { repo: string; number: number } | null
export function pullUrl(repo: string, number: number): string | null
export function blobUrl(repo: string, sha: string, path: string, line?: number): string | null
export function findingUrl(
  source: { repo: string; head: string },
  finding: { side: string; file: string; line: number },
  withLine?: boolean
): string | null
export function validateReport(raw: unknown): { ok: true; report: LocalReport } | { ok: false; message: string }
