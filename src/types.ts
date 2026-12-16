import type { SpaceUptime } from "./uptime.ts";
/** `transient`: a failure below the incident threshold (one-off error); never healthy, never an incident. */
export type Status = "healthy" | "transient" | "failing" | "recovering" | "unknown" | "paused" | "off";
export type Verdict = "pass" | "fail" | "unknown";
/** `today` is for declared app checks: a timestamp whose local date is today in the check's timezone. */
export type Operator = "exists" | "eq" | "lt" | "gt" | "ageLessThan" | "dailyBy" | "today";
export type Assertion = { path: string; operator: Operator; value?: string | number | boolean };
export type Rule = {
  id: string; name: string; kind: "http"; url: string; app: string; enabled: boolean;
  intervalMs: number; timeoutMs: number; failAfter: number; recoverAfter: number;
  recoveryTaskId?: string; evidenceTimestampPath?: string;
  /** IANA zone of `dailyBy` deadlines. */
  timezone?: string;
  /** Active weekdays in timezone, 0 = Sunday. Omitted means every day. */
  weekdays?: number[];
  expectedStatus: number; assertions: Assertion[]; severity: "warning" | "critical";
};
/** `info`: recorded but asks nothing of anyone, so it is never notified (a peer that may sleep, asleep). */
export type Severity = "info" | "warning" | "critical";
export type Sample = { id: string; name: string; app: string; kind: string; verdict: Verdict; code: string; detail: string; value?: number | string; threshold?: number | string; latencyMs?: number; evidenceAt?: string; coverage: "availability" | "execution" | "assertion" | "host"; failAfter?: number; recoverAfter?: number; severity?: Severity; staleAfterMs?: number; transient?: boolean };
export type Check = Sample & { status: Status; failures: number; successes: number; observedAt: string; lastPassedAt: string | null; failedAt?: string | null; mutedUntil: string | null; enabled: boolean };
export type IncidentEvent = { at: string; type: string; detail: string; by?: string };
/**
 * `manual`: created by an operator; it stays open until an operator resolves it. `resolvedBy` names who closed it ("check" when the check recovered).
 * `severity` of an automatic incident rises with its check's (an `escalated` event) and never falls while it is open.
 */
export type Incident = { id: string; checkId: string; name: string; app: string; severity: Severity; status: "open" | "acknowledged" | "resolved"; openedAt: string; updatedAt: string; resolvedAt: string | null; detail: string; source?: "auto" | "manual"; resolvedBy?: string; events: IncidentEvent[] };
/** Non-passing observations of one scan: from just after the previous scan to this one. */
export type ScanRecord = { at: string; previousAt: string | null; checks: { id: string; name: string; app: string; kind: string; status: string; verdict: string; code: string; at: string }[] };
/**
 * Measured host resources of one scan: CPU busy share over the interval between two samples (absent
 * until a second sample exists), load averages, memory and the data disk. Bytes and percentages, UTC
 * sample time. `source` says where the number came from: /proc, the kernel's memory-pressure level
 * (macOS `kern.memorystatus_level`) or the OS free-memory estimate.
 */
export type HostResources = {
  sampledAt: string;
  /** Span of the two CPU samples the percentage covers. */
  cpu?: { percent: number; cores: number; intervalMs: number; source: "proc" | "os" };
  load?: { one: number; five: number; fifteen: number };
  memory?: { usedBytes: number; totalBytes: number; availableBytes: number; percent: number; source: "proc" | "kernel" | "os" };
  disk?: { usedBytes: number; totalBytes: number; percent: number; path: string };
};
/**
 * Whether this machine's Space has a backup destination, read from its task list: Space registers its own `backup` and
 * `backup-verify` tasks only when SPACE_BACKUP_URL (a path or an S3/R2 bucket) is set (ai-space docs/backup.md).
 * `tasks`: the backup tasks it runs. Absent when the task list has not answered within the scan lease.
 */
export type BackupState = { configured: boolean; tasks: number; observedAt: string };
/** A reminder: shown wherever status is, in the same words, but never a check, an incident or a count. */
export type Notice = { code: string; text: string; hint: string };
/** The one reminder for a machine without a backup destination: no backup runs there, so none can fail. */
export const BACKUP_UNCONFIGURED = {
  code: "backup_not_configured",
  en: "Backup destination not configured", zh: "未配置备份目的地",
  hint: { en: "Set SPACE_BACKUP_URL (a path or an R2 bucket) in the workspace .env and restart Space to back up this machine.", zh: "在工作空间 .env 中设置 SPACE_BACKUP_URL（本机路径或 R2 存储桶）并重启 Space，即可备份这台机器。" },
} as const;
/** A snapshot's reminders, in English: the API, the inspect CLI and the diagnosis evidence. The page and the panel card translate them. */
export function notices(s: Pick<Snapshot, "backup">): Notice[] {
  return s.backup?.configured === false ? [{ code: BACKUP_UNCONFIGURED.code, text: BACKUP_UNCONFIGURED.en, hint: BACKUP_UNCONFIGURED.hint.en }] : [];
}
/**
 * `collector`: the collector's own id (Store.collectorId), the same across renames; absent from older collectors.
 * `uptime`: how long this machine's Space has run (src/uptime.ts); absent when its Space does not say, or past the lease.
 */
export type Snapshot = { version: 1; machine: string; collector?: string; generatedAt: string; lastScanAt: string | null; staleAfterMs: number; checks: Check[]; incidents: Incident[]; history: { at: string; passing: number; failing: number; unknown: number; transient?: number }[]; inspections?: Inspection[]; resources?: HostResources; backup?: BackupState; uptime?: SpaceUptime };
/**
 * `url`: where the snapshot is read; the peer's diagnosis evidence sits next to it. `missingSince`: the
 * Space peer list stopped naming it while a newly named peer could not be read yet, so whether it was
 * renamed or removed is still open; it is not listed meanwhile.
 */
/**
 * One peer machine, keyed by the name the Space gives it. How it is read: `via: "counterpart"` (an installed
 * package) with a service token for its Space `space`, and then no `url` (a token's url is short-lived and the
 * token is never stored); otherwise `url` is its snapshot url, the Space peer proxy's or an OPS_PEERS entry's.
 */
export type PeerView = { name: string; url?: string; via?: "proxy" | "counterpart"; space?: string; status: "healthy" | "unknown"; error?: string; snapshot: Snapshot | null; receivedAt: string | null; missingSince?: string };
/** Operator policy for one local task: success due within `deadlineMinutes` of its start; `errorThreshold` overrides the global one. */
export type TaskPolicy = { deadlineMinutes?: number; errorThreshold?: number };
/**
 * Operator policy for one peer, keyed by its name: the machine may sleep (a laptop). While it looks asleep its check
 * is `info` and notifies nobody, for up to `sleepHours` (default SLEEP_HOURS) after its last good snapshot.
 */
export type PeerPolicy = { maySleep: true; sleepHours?: number };
/** How long a peer that may sleep may stay asleep before its check is a warning again. */
export const SLEEP_HOURS = 24;
export type Settings = { notifications: boolean; scanMinutes: number; failAfter: number; recoverAfter: number; taskErrorThreshold: number; diskPercent: number; memoryPercent: number; cpuPercent: number };
export const DEFAULT_SETTINGS: Settings = { notifications: false, scanMinutes: 5, failAfter: 3, recoverAfter: 2, taskErrorThreshold: 3, diskPercent: 90, memoryPercent: 95, cpuPercent: 90 };
/** A check an app declares in space.yaml (`checks:`), as Space's GET /api/checks lists it. */
export type DeclaredCheck = { id: string; app: string; appTitle: string; name: string; title?: string; description?: string; url: string; done: Assertion[]; when?: Assertion[]; due?: string; timezone?: string; i18n?: Record<string, { appTitle?: string; title?: string; description?: string }> };
/** Inspection (点检) state: today's work is done, not due yet, late, not expected today, or unreadable. Never a fault. */
export type InspectionState = "done" | "pending" | "late" | "off" | "unknown";
export type Inspection = Omit<DeclaredCheck, "url" | "done" | "when"> & { state: InspectionState; detail: string; observedAt: string; doneAt: string | null; latencyMs?: number };
/** One AI diagnosis run (一键排查): the evidence it was given, what it checked and the agent's report. */
export type ReportStatus = "running" | "done" | "failed";
/** `ok`: no fault found; `issues`: faults found; `incomplete`: the evidence was not enough to say. */
export type ReportVerdict = "ok" | "issues" | "incomplete";
/** One evidence source: read in full, read in part, not read (with why), or failed. */
export type Coverage = { name: string; status: "done" | "partial" | "skipped" | "failed"; detail: string; machine?: string };
/** `machine` ran it; `machines` were diagnosed (absent on reports from before peers were covered: the machine itself). */
export type Report = { id: string; machine: string; machines?: string[]; status: ReportStatus; lang: "en" | "zh"; startedAt: string; finishedAt: string | null; by?: string; targets: string[]; coverage: Coverage[]; verdict?: ReportVerdict; summary?: string; body?: string; error?: string; call?: { id?: number; model?: string; runtime?: string; durationMs?: number } };
/** A report in a list: everything but the body. */
export type ReportItem = Omit<Report, "body">;
