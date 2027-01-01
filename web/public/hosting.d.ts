import type { LocalReport } from './pr.d.ts'

export const API: string
export const RETURN_KEY: string
export type Subscription = { id: number; installation: number; name: string; paused: boolean }
export type HostingStatus = {
  configured: boolean
  authenticated: boolean
  mailEnabled: boolean
  mode: 'codex' | 'api' | ''
  dailyLimit: number | null
  used: number | null
  queued: number | null
  login: string
  subscriptions: Subscription[]
  steps: string[]
}
export type ReportEntry = {
  key: string
  name: string
  pr: number
  time: number
  status: string
  mail: string
  tries: number
  next: number | null
  reviewed: number | null
  expected: number | null
  findings: number | null
}
export type OpenedReport = { report: LocalReport; exitCode: number; entry: ReportEntry }
export function reportState(status: string): { label: string; tone: string; hasReport?: boolean; retry?: boolean; hint?: string }
export function mailState(mail: string): { label: string; tone: string }
export function normalizeSubscriptions(raw: unknown): Subscription[]
export function normalizeStatus(raw: unknown): HostingStatus | null
export function normalizeReports(raw: unknown): ReportEntry[]
export function normalizeRepositories(raw: unknown): Array<{ id: number; installation: number; name: string }>
export function safeLoginUrl(raw: unknown): string | null
export function checkHostedReport(
  entry: ReportEntry,
  detail: unknown
): { ok: true; report: LocalReport; exitCode: number } | { ok: false; message: string }
export function consumeReturnMarker(storage: { getItem(key: string): string | null; removeItem(key: string): void } | null | undefined): boolean
export function createHosting(options: {
  root: HTMLElement
  onBack: () => void
  onOpenReport: (opened: OpenedReport) => void
  onManualPull: (url: string) => void
  storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void } | null
  fetchFn?: typeof fetch
  navigate?: (url: string) => void
}): {
  readonly visible: boolean
  open(options?: { returned?: boolean }): void
  close(): void
  returnTo(key: string): void
  refresh(options?: { keepNotice?: boolean }): Promise<void>
  state: unknown
}
