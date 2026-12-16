import { ruleActive, pendingDeadline } from "./rules.ts";
import { Store } from "./store.ts";
import { declared, inspect } from "./inspections.ts";
import { parseUptime } from "./uptime.ts";
import { counterpartJson, listCounterparts, proxyUrl, serviceTokens, type PeerPath } from "./counterparts.ts";
import { backupConfigured, backupSample, declaredNoop, hostSamples, httpProbe, isBackupTask, lastSuccess, readHostResources, readJson, repeatedSkip, taskSample, withRecoveryEvidence, type CpuTicks, type Task } from "./probes.ts";
import { SLEEP_HOURS, type BackupState, type Check, type PeerPolicy, type PeerView, type Sample, type Snapshot, type TaskPolicy } from "./types.ts";

export class Engine {
  private running: Promise<void> | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private tickAt = 0;
  /** CPU counters of the previous scan: the next scan's CPU percentage covers the interval between them. */
  private cpuTicks: CpuTicks | null = null;
  /** Service tokens for the counterparts (this app installed as a package on another machine), one per Space. */
  readonly tokens: ReturnType<typeof serviceTokens>;
  /**
   * `cpuSettleMs`: on the first scan, wait this long between two CPU samples so the number exists at once (0 = wait for the next scan).
   * `readHost`: how this machine is measured (default: the real CPU, memory and data disk); tests pass a fixed reading.
   */
  constructor(readonly store: Store, readonly config: { api: string; machine: string; dataDir: string; retentionDays: number; appToken?: string; peers?: { name: string; url: string }[]; cpuSettleMs?: number; readHost?: typeof readHostResources }, readonly fetcher: typeof fetch = fetch) { this.tokens = serviceTokens({ api: config.api, appToken: config.appToken, fetcher }); }
  /**
   * One of a peer's own paths (`/api/snapshot`, `/api/evidence`): over a service token for a counterpart, else
   * at its snapshot url (the Space peer proxy, or an OPS_PEERS entry), the path swapped in.
   */
  readPeer(peer: PeerRoute, path: PeerPath, timeoutMs: number): Promise<any> {
    if (peer.via === "counterpart" && peer.space) return counterpartJson(this.tokens, peer.space, path, { fetcher: this.fetcher, timeoutMs });
    if (!peer.url || !/\/api\/snapshot$/.test(peer.url)) return Promise.reject(new Error("no peer URL is known yet"));
    return readJson(peer.url.replace(/\/api\/snapshot$/, path), timeoutMs, this.fetcher);
  }
  /** Scan cadence from Settings, so the operator changes it without a restart. */
  intervalMs() { return this.store.settings().scanMinutes * 60_000; }
  /** How long a scan stays current: four cadences, never under four minutes. */
  leaseMs() { return Math.max(240_000, this.intervalMs() * 4); }
  nextScanAt() { return this.stopped || !this.tickAt ? null : new Date(this.tickAt + this.intervalMs()).toISOString(); }
  start() { this.stopped = false; void this.tick(); }
  stop() { this.stopped = true; clearTimeout(this.timer); }
  /** Re-arm the timer after a cadence change; the next scan is due one new interval after the last one started. */
  reschedule() { if (this.stopped) return; clearTimeout(this.timer); this.timer = setTimeout(() => void this.tick(), Math.max(1000, this.tickAt + this.intervalMs() - Date.now())); }
  private async tick() { this.tickAt = Date.now(); try { await this.scan(); } catch (e) { console.error("[ops] scan failed", e instanceof Error ? e.message : "unknown"); } this.reschedule(); }
  scan(): Promise<void> { if (this.running) return this.running; this.running = this.collect().finally(()=>{this.running=null;}); return this.running; }
  busy() { return !!this.running; }
  snapshot() { return this.store.snapshot(this.config.machine,Date.now(),this.leaseMs()); }
  private async collect() {
    const settings = this.store.settings(), now = Date.now(), cadence = settings.scanMinutes * 60_000;
    const seen = new Set<string>();
    const taskSamples: Sample[] = [];
    const observe = (s: Sample) => { seen.add(s.id); this.store.observe({ staleAfterMs: cadence*3+60_000, ...s }); };
    const get = (path: string) => readJson(this.config.api + path, 8000, this.fetcher);
    const source = async (name: string, work: ()=>Promise<void>) => {
      try { await work(); observe({ id:`source:${name}`, name:`Space ${name}`, app:"space",kind:"space",coverage:"availability",verdict:"pass",code:"source_ok",detail:"Source responded with valid data" }); }
      catch { observe({ id:`source:${name}`, name:`Space ${name}`,app:"space",kind:"space",coverage:"availability",verdict:"fail",code:"source_unavailable",detail:"Source is unavailable or returned an invalid response" }); }
    };
    await Promise.all([
      source("services", async () => {
        const d = await get("/api/services"); if (!Array.isArray(d.services)) throw new Error("Invalid services response");
        for (const s of d.services) { if (s.peer || s.app === "space-ops" || s.status !== "active") continue;
          observe({ id:`service:${s.app}`, name:s.title || s.app, app:s.app,kind:"service",coverage:"availability",verdict:s.health === "ok" ? "pass" : s.health === "down" ? "fail" : "unknown", code:`service_${s.health}`,detail:"Space service health probe; business output is not verified" });
        }
      }),
      source("tasks", async () => {
        const d = await get("/api/tasks"); if (!Array.isArray(d.tasks)) throw new Error("Invalid tasks response");
        const tasks = (d.tasks as Task[]).filter(t=>t.enabled && !t.orphaned);
        // Without a backup destination Space registers no backup task: a reminder, not a fault (BACKUP_UNCONFIGURED).
        this.store.put("meta","backup",{configured:backupConfigured(d.tasks as Task[]),tasks:tasks.filter(isBackupTask).length,observedAt:new Date(now).toISOString()} satisfies BackupState);
        // The list answered: a task check whose task is gone, orphaned or disabled is retired, not left unknown forever.
        const live = new Set(tasks.map(t=>`task:${t.id}`));
        for (const c of this.store.list<Check>("check")) if (c.kind === "task" && !live.has(c.id)) this.store.retire(c.id,"Task is no longer declared or is disabled; check retired",now);
        await pool(tasks, 4, async t => {
          const policy = this.store.get<TaskPolicy>("taskPolicy",t.id) ?? {};
          let s = taskSample(t,settings,now,policy), runs: Promise<any> | undefined;
          const history = () => runs ??= get(`/api/tasks/${encodeURIComponent(t.id)}/runs?limit=50`);
          if (t.state.lastStatus === "skipped") {
            try { const r = await history(); const noop = Array.isArray(r.runs) && r.runs[0] ? declaredNoop(r.runs[0]) : undefined;
              if (noop) s = { ...s,verdict:"pass",transient:undefined,failAfter:undefined,code:"task_noop",detail:`Latest execution was skipped by design (${noop})` };
              else if (Array.isArray(r.runs) && repeatedSkip(r.runs,now)) s = { ...s,verdict:"fail",transient:false,code:"task_repeated_skip",detail:"Three consecutive executions were skipped and none succeeded in 24 hours" }; } catch { /* Keep the unknown result when history is unavailable. */ }
          }
          if (isBackupTask(t)) {
            let lastOk: number | null | undefined = t.state.lastStatus === "ok" && t.state.lastRunAt ? Date.parse(t.state.lastRunAt) + (t.state.lastDurationMs ?? 0) : undefined;
            if (lastOk === undefined && t.state.lastRunAt) try { const r = await history(); if (Array.isArray(r.runs)) lastOk = lastSuccess(r.runs); } catch { /* Unknown: failure still counts, staleness waits for the history. */ }
            s = backupSample(s,t,lastOk,now,policy);
          }
          taskSamples.push(s);
        });
      }),
      source("peers", async () => {
        // Two lists, merged by the peer's name: the Space's peers (this app as a spec-1 source app there, read through
        // the GET-only proxy) and its counterparts (this app installed as a package there, read with a service token).
        // A name in both is the counterpart. One list failing keeps its peers as last stored, so it never empties the other.
        const [listed, found] = await Promise.allSettled([get("/api/peers"), listCounterparts({ api: this.config.api, appToken: this.config.appToken, fetcher: this.fetcher, local: this.config.machine })]);
        const fromSpace = listed.status === "fulfilled" && Array.isArray(listed.value?.peers) ? listed.value.peers as {name:string;error?:unknown}[] : null;
        const fromCounterparts = found.status === "fulfilled" ? found.value : null;
        if (!fromSpace && !fromCounterparts) throw new Error("No peer list answered");
        const known = this.store.list<PeerView>("peer");
        const byName = new Map<string, PeerRoute>();
        if (fromSpace) { for (const p of fromSpace) if (typeof p?.name === "string" && p.name) byName.set(p.name, { name: p.name, via: "proxy", url: proxyUrl(this.config.api, p.name, "/api/snapshot") }); }
        else { for (const k of known) if (k.via !== "counterpart" && k.url) byName.set(k.name, { name: k.name, via: "proxy", url: k.url }); }
        if (fromCounterparts) { for (const c of fromCounterparts) byName.set(c.name, { name: c.name, via: "counterpart", space: c.space }); }
        else { for (const k of known) if (k.via === "counterpart" && k.space && !byName.has(k.name)) byName.set(k.name, { name: k.name, via: "counterpart", space: k.space }); }
        const peers = [...byName.values()];
        // How Space reaches each peer it lists (`http` or a package `connection`; an older Space says nothing): it decides which errors mean asleep.
        const channel = new Map<string,PeerChannel>((fromSpace ?? []).flatMap(p=>{ const v=(p as {via?:unknown}).via; return v==="http"||v==="connection"?[[p.name,v] as [string,PeerChannel]]:[]; }));
        // Why Space itself cannot reach a peer (its last refresh's error, such as a tunnel with no connector): the likeliest cause when the snapshot read fails too.
        const spaceSays = new Map<string,string>((fromSpace ?? []).flatMap(p=>typeof p.error==="string"&&p.error?[[p.name,p.error.slice(0,200)] as [string,string]]:[]));
        for (const peer of this.config.peers ?? []) if (!peers.some(p=>p.name===peer.name)) peers.push(peer);
        // Read every listed peer first: a newly named peer's snapshot says whether it is a known machine renamed.
        const read = new Map<string, Snapshot>(), failed = new Map<string, string>();
        await pool(peers, 3, async p => {
          try {
            // A counterpart's link may be slow (the connection channel): it gets longer than the proxy's 10 s.
            const snap = await this.readPeer(p, "/api/snapshot", p.via === "counterpart" ? COUNTERPART_READ_MS : PROXY_READ_MS) as Snapshot;
            if (snap.version !== 1 || !Array.isArray(snap.checks) || !Array.isArray(snap.incidents) || typeof snap.machine !== "string" || !Number.isFinite(Date.parse(snap.generatedAt))) throw new Error("Invalid snapshot");
            const lease=Number.isFinite(snap.staleAfterMs)&&snap.staleAfterMs>=60_000&&snap.staleAfterMs<=14_400_000?snap.staleAfterMs:240_000;
            if (!snap.lastScanAt || !Number.isFinite(Date.parse(snap.lastScanAt)) || now-Date.parse(snap.lastScanAt)>lease || Date.parse(snap.lastScanAt)>now+60_000) throw new Error(SCAN_EXPIRED);
            read.set(p.name, snap);
          } catch (e) { failed.set(p.name, readFailure(e, p.via === "counterpart" ? COUNTERPART_READ_MS : PROXY_READ_MS)); /* Recorded below as unavailable. */ }
        });
        // The list answered, so a peer it no longer names was renamed or removed: a rename carries the machine's data over, a removal retires it.
        // A rename can only land on a peer never read before (`fresh`): one already read is a machine of its own.
        const live = new Set(peers.map(p=>p.name)), gone = known.filter(k=>!live.has(k.name)), fresh = peers.filter(p=>!known.some(k=>k.name===p.name&&k.snapshot));
        for (const [from, to] of renames(gone, fresh.flatMap(p=>{const snap=read.get(p.name);return snap?[{name:p.name,snapshot:snap}]:[];}))) this.store.renamePeer(from, to, now, `Peer renamed from ${from} to ${to} (same Space Ops collector)`);
        // A newly named peer not read yet may be one of them: wait for it, a day at most, before retiring.
        const unread = fresh.some(p=>!read.has(p.name));
        for (const old of gone) {
          if (!this.store.get<PeerView>("peer",old.name)) continue;
          const since = old.missingSince ?? new Date(now).toISOString();
          if (unread && now-Date.parse(since) < RENAME_WAIT_MS) { this.store.put("peer",old.name,{...old,missingSince:since} satisfies PeerView); seen.add(`peer:${old.name}`); continue; }
          this.store.drop("peer",old.name); this.store.drop("peerPolicy",old.name); this.store.retire(`peer:${old.name}`,"Peer is no longer configured; check retired",now);
        }
        for (const p of peers) {
          const prev = this.store.get<PeerView>("peer",p.name), snap = read.get(p.name);
          if (snap) {
            this.store.put("peer",p.name,{...route(p),status:"healthy",snapshot:snap,receivedAt:new Date().toISOString()} satisfies PeerView);
            observe({id:`peer:${p.name}`,name:p.name,app:"peers",kind:"peer",coverage:"availability",verdict:"pass",code:"peer_ok",detail:"Peer collector is reporting fresh observations"});
          } else {
            // The Space's peer error is about its proxy link: for a counterpart its own read's failure comes first.
            // A counterpart is always reached over a package connection, whatever the Space's peer list says.
            const down = peerDown(p.via === "counterpart" ? failed.get(p.name) ?? spaceSays.get(p.name) : spaceSays.get(p.name) ?? failed.get(p.name), prev?.receivedAt ?? null, this.store.get<PeerPolicy>("peerPolicy",p.name), this.store.get<Check>("check",`peer:${p.name}`), now, p.via === "counterpart" ? "connection" : channel.get(p.name));
            this.store.put("peer",p.name,{...route(p),status:"unknown",error:down.detail,snapshot:prev?.snapshot??null,receivedAt:prev?.receivedAt??null} satisfies PeerView);
            observe({id:`peer:${p.name}`,name:p.name,app:"peers",kind:"peer",coverage:"availability",verdict:"fail",...down});
          }
        }
        // Every peer known is updated; the source itself still fails when one of its lists did not answer.
        if (!fromSpace) throw new Error("Space peer list unavailable");
        if (!fromCounterparts) throw new Error("Space counterparts list unavailable");
      }),
      // Apps' declared checks (点检): read for the inspection page, never observed as faults.
      source("checks", async () => {
        const list = declared(await get("/api/checks"));
        await pool(list, 4, async c => this.store.putInspection(await inspect(c, this.fetcher, now)));
        this.store.retainInspections(list.map(c => c.id));
      }),
      // How long this Space has run (information, never a check): an older Space, or one that refuses the app token, answers nothing and nothing is shown.
      get("/api/space/uptime").then(d=>{const u=parseUptime(d,new Date().toISOString());if(u)this.store.put("meta","uptime",u);},()=>{}),
      (this.config.readHost??readHostResources)(this.config.dataDir,this.cpuTicks,this.config.cpuSettleMs??0,now).then(({resources,ticks})=>{ this.cpuTicks=ticks; this.store.put("meta","resources",resources); hostSamples(resources,settings).forEach(observe); }),
      pool(this.store.rules(),4,async rule=>{
        seen.add(rule.id);
        const control = this.store.get<{enabled?:boolean}>("control",rule.id);
        if (!rule.enabled || control?.enabled === false) return;
        const last = this.store.get<Check>("check",rule.id);
        const waiting = ruleActive(rule, now) ? (pendingDeadline(rule.assertions, now, rule.timezone) ? "rule_before_deadline" : undefined) : "rule_offday";
        if (last && now-Date.parse(last.observedAt)<rule.intervalMs && last.status !== "unknown" && (["rule_offday", "rule_before_deadline"].includes(last.code) ? last.code : undefined) === waiting) return;
        // A rule shorter than the scan cadence runs once per scan, so it expires on the cadence.
        observe({ ...await httpProbe(rule,this.fetcher,now), staleAfterMs: Math.max(rule.intervalMs,cadence)*3+rule.timeoutMs });
      })
    ]);
    for (const sample of taskSamples) observe(withRecoveryEvidence(sample, this.store.rules(), this.store.list<Check>("check"), now));
    for (const check of this.store.list<Check>("check")) {
      if (seen.has(check.id) || check.status === "paused") continue;
      observe({...check,verdict:"unknown",transient:false,code:"not_observed",detail:"Resource is absent, disabled, or its discovery source is unavailable"});
    }
    this.store.finishScan(); this.store.prune(this.config.retentionDays);
    await this.deliver();
  }
  peers(now=Date.now()): PeerView[] { return this.store.list<PeerView>("peer").filter(p=>!p.missingSince).map(p=>p.receivedAt && now-Date.parse(p.receivedAt)<=this.leaseMs() ? p : {...p,status:"unknown",error:"Peer snapshot expired"}); }
  async deliver() {
    if (!this.store.settings().notifications || !this.config.appToken) return;
    const rows = this.store.db.query("SELECT * FROM outbox WHERE next_at<=? AND attempts<10 ORDER BY next_at LIMIT 5").all(Date.now()) as {id:string;body:string;attempts:number}[];
    for (const r of rows) {
      try {
        const response = await this.fetcher(`${this.config.api}/api/notify`, { method:"POST",headers:{"content-type":"application/json",authorization:`Bearer ${this.config.appToken}`},body:r.body,signal:AbortSignal.timeout(5000) });
        const d = await response.json() as {ok?:boolean};
        if (!response.ok || !d.ok) throw new Error("Notification service rejected request");
        this.store.db.query("DELETE FROM outbox WHERE id=?").run(r.id);
      } catch {
        this.store.db.query("UPDATE outbox SET attempts=attempts+1,next_at=?,error=? WHERE id=?").run(Date.now()+Math.min(3600_000,60_000*2**r.attempts),"Notification delivery failed",r.id);
      }
    }
  }
}
/** How one peer is read: by the Space peer proxy (or an OPS_PEERS url), or as a counterpart with a service token. */
export type PeerRoute = { name: string; via?: "proxy" | "counterpart"; url?: string; space?: string };
/** What a peer view keeps of its route: never a token, nor a token's url. */
const route = (p: PeerRoute): Pick<PeerView, "name" | "url" | "via" | "space"> => p.via === "counterpart" ? { name: p.name, via: "counterpart", space: p.space } : { name: p.name, url: p.url, ...(p.via ? { via: p.via } : {}) };
const PROXY_READ_MS = 10_000, COUNTERPART_READ_MS = 30_000;
/** Why a peer's snapshot could not be read, in a few words; for a refused read the proxy's status is all there is. */
function readFailure(e: unknown, timeoutMs = PROXY_READ_MS): string {
  const err = e as Error;
  if (err?.name === "TimeoutError") return `no answer within ${timeoutMs / 1000} s`;
  const m = String(err?.message ?? e);
  // Cloudflare answered for a tunnel with no connector: worded as Space words it.
  if (m === "HTTP 530 (Cloudflare 1033)") return "tunnel not connected (Cloudflare 1033)";
  return /^HTTP \d+( \(Cloudflare \d+\))?$/.test(m) ? `snapshot read failed (${m})` : m === "Invalid snapshot" ? "invalid snapshot" : m.slice(0, 200);
}
/**
 * The peer check's failure text: the reason, Space's own first (it names a tunnel with no connector), and when the
 * last good snapshot arrived. An instant, not an age, so the text stays the same scan after scan and an open
 * incident gains an event only when the reason changes.
 */
export function peerFailure(reason: string | undefined, receivedAt: string | null): string {
  const last = receivedAt && Number.isFinite(Date.parse(receivedAt)) ? `last snapshot ${new Date(receivedAt).toISOString().slice(0, 16)}Z` : "no snapshot received yet";
  return `Peer collector is unavailable: ${reason || "its snapshot expired"}; ${last}`;
}
/** A peer whose snapshot answered but whose collector has not scanned within its lease, as right after the machine wakes. */
const SCAN_EXPIRED = "its last scan expired or its clock differs";
/**
 * How Space reaches a peer: `http` (a URL, often a Cloudflare tunnel) or a package `connection`, as its peer list says
 * (`via` there); a counterpart is always `connection`. Not the same as PeerRoute's `via`, which says how this app reads it.
 */
export type PeerChannel = "http" | "connection";
/**
 * Errors that mean a peer is out of reach the way a sleeping or offline machine is, by the channel they hold for.
 * `any`: Cloudflare has no connector for the peer's tunnel (Space says `tunnel not connected (Cloudflare 1033)`), or the
 * Space refuses a counterpart's service token because `the other Space is offline`, whatever the list says of the
 * channel (an older Space names none). `connection`: the package connection's own words for a peer that is not there:
 * the request was cut off with the link, the remote end is not connected (`remote Space is offline; last heard ...`),
 * or it never answered. Add a row when Space words a dead channel anew.
 */
const ASLEEP: { via: PeerChannel | "any"; pattern: RegExp }[] = [
  { via: "any", pattern: /\btunnel not connected\b|\bCloudflare 1033\b|\bthe other Space is offline\b/i },
  { via: "connection", pattern: /\brequest aborted\b|\bremote Space is offline\b|\bremote response timed out\b|\bconnection is down\b/i },
];
/** The reason, when it says the peer is unreachable as an asleep machine is over the channel `via`; otherwise undefined. */
export function asleepReason(reason: string | undefined, via?: PeerChannel): string | undefined {
  if (!reason) return undefined;
  const row = ASLEEP.find(r => (r.via === "any" || r.via === via) && r.pattern.test(reason));
  return !row ? undefined : row.via === "connection" ? `${reason} over the connection` : reason;
}
/** Cloudflare has no connector for the peer's tunnel, or a counterpart's Space is offline: the machine sleeps, is offline, or its connector stopped. */
export function tunnelClosed(reason: string | undefined): boolean {
  return asleepReason(reason) !== undefined;
}
/**
 * A failed peer check's code, detail and severity. A peer that may sleep (its PeerPolicy) and looks asleep is `info`
 * (code `peer_asleep`, never notified) until its last good snapshot is older than its sleep hours; after that it is a
 * warning again. Asleep: one of the ASLEEP errors for its channel (a tunnel with no connector; over a connection, an
 * aborted request, an offline remote or the channel's own timeout), or, right after that, its collector has not
 * scanned since the machine woke. Any other reason (an error status such as HTTP 502 or 403, a rejected token, this
 * collector's own read timing out) keeps the default severity, as does every peer without the policy.
 */
export function peerDown(reason: string | undefined, receivedAt: string | null, policy: PeerPolicy | null, prev: Pick<Check, "code" | "failedAt"> | null, now: number, via?: PeerChannel): Pick<Sample, "code" | "detail" | "severity"> {
  const seen = asleepReason(reason, via);
  const detail = peerFailure(seen ?? reason, receivedAt);
  if (!policy?.maySleep || !(seen || (reason === SCAN_EXPIRED && prev?.code === "peer_asleep"))) return { code: "peer_unavailable", detail };
  const hours = policy.sleepHours ?? SLEEP_HOURS;
  // Down since the last good snapshot; a peer never read yet, since this failure began.
  const since = Date.parse(receivedAt ?? prev?.failedAt ?? "");
  if (!Number.isFinite(since) || now - since <= hours * 3_600_000) return { code: "peer_asleep", severity: "info", detail: `${detail}; this peer may sleep, so it is info for up to ${hours} h` };
  return { code: "peer_unavailable", severity: "warning", detail: `${detail}; down longer than the ${hours} h this peer may sleep` };
}
/** How long a peer the Space list stopped naming waits for an unread new peer to say whether it is the same machine. */
export const RENAME_WAIT_MS = 86_400_000;
/**
 * Which gone peers reappear under a new name. The same machine is told by its Space Ops collector id; a
 * collector too old to report one is matched by the name the machine calls itself (SPACE_NAME), and only
 * when exactly one gone and one new peer share it. Anything else is not a rename.
 */
export function renames(gone: { name: string; snapshot: Snapshot | null }[], fresh: { name: string; snapshot: Snapshot }[]): [string, string][] {
  const out: [string, string][] = [], taken = new Set<string>();
  for (const n of fresh) {
    const byId = n.snapshot.collector ? gone.filter(g => g.snapshot?.collector === n.snapshot.collector) : [];
    const bySelf = gone.filter(g => g.snapshot && !(g.snapshot.collector && n.snapshot.collector) && g.snapshot.machine === n.snapshot.machine);
    const twins = fresh.filter(f => f.snapshot.machine === n.snapshot.machine && !(f.snapshot.collector && n.snapshot.collector && f.snapshot.collector !== n.snapshot.collector));
    const match = byId.length === 1 ? byId[0] : !byId.length && bySelf.length === 1 && twins.length === 1 ? bySelf[0] : undefined;
    if (match && !taken.has(match.name)) { taken.add(match.name); out.push([match.name, n.name]); }
  }
  return out;
}
async function pool<T>(items:T[], concurrency:number, fn:(item:T)=>Promise<void>) { let index=0; await Promise.all(Array.from({length:Math.min(items.length,concurrency)},async()=>{while(index<items.length){const item=items[index++]!;await fn(item);}})); }
