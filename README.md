# Space Ops

A general-purpose operations center for ai-space. Independent collectors discover services and scheduled tasks, run reusable HTTP/JSON checks, record evidence, and track incidents through recovery. One interface, on the Space Tiles kit shared by ai-space's built-in apps, shows the local machine and its peers.

> **Works best with [ai-space](https://github.com/ericz-lab/ai-space) · 配合 ai-space 使用效果更佳.** Space Ops is an ai-space app: it discovers services, scheduled tasks, declared checks and peers through the Space API, and the space gives it its database, panel widget, the model behind one-click diagnosis, and notifications. Without a space only the host resources and the HTTP/JSON rules you write yourself have something to watch.

## Run

```sh
bun install
bun run dev
# http://127.0.0.1:8998
bun run check
```

Space provisions the SQLite database, service environment and panel widget through `space.yaml`. No runtime dependencies or third-party fonts, analytics, or UI assets are required. `.env.example` lists configuration. `SPACE_NAME` identifies the collector; the hostname is its fallback. `SPACE_API_URL` selects the local Space API. The page follows browser language and appearance, with persistent overrides in Settings.

## Checks

- **Automatic discovery:** local active services, enabled tasks, source reachability, peer collectors, and the host itself: CPU busy share between two scans, memory (excluding reclaimable caches: `MemAvailable` on Linux, the kernel's `kern.memorystatus_level` on macOS; where neither is readable the OS free-memory estimate is shown but never alerts), load average and the disk at the data directory. The measured values are in the snapshot's `resources` section and on the Overview as a **Host resources** card per machine; CPU, memory and disk thresholds are in Settings.
- **Space uptime:** each scan reads how long the machine's Space has run (`GET /api/space/uptime` with the app token, ai-space docs/usage.md#uptime): since its last start, every run added up, and the restarts. It is in the snapshot's `uptime` section (so the hub shows its peers'), under each machine's name in **Host resources** ("已连续运行 3 天 4 小时 · 累计 412 小时 · 重启 5 次"), in the dashboard's `uptime` (and so in `bun src/inspect.ts status`) and on the panel card. Information only: never a check, an incident or a count. A Space that has no such route or refuses the app token (401, 404, 503), and an older snapshot without the field, show nothing.
- **Task policies:** configured runtime plus 60 seconds grace; next scheduled or pending-event execution more than three minutes overdue; configurable consecutive failures; three consecutive skipped runs with no successful run in the last 24 hours (a no-op run after a success means "up to date"). A skip that answers a `reason` and no `error` (for example `{ "status": "skipped", "reason": "market_closed" }` on a holiday) is a planned no-op: healthy, even under an error threshold of one, and never counted as a repeated skip. Historical failures retain their original source timestamp. A failure below the threshold is a one-off error (see below).
- **Per-task policy:** a task's detail sheet sets a success deadline ("must succeed within N minutes of its start") and its own failed-run threshold (`PUT /api/task-policies/:taskId`). A missed deadline, or a reached threshold of this policy, opens an incident on the first observation. Policies are local to the collector.
- **Per-peer policy (may sleep):** a peer check's detail sheet says whether the machine may sleep, as a laptop does, and for how long (`PUT /api/peer-policies/:peer` with `{"maySleep":true,"sleepHours":24}`; `sleepHours` 1–720, default 24; `{"maySleep":false}` clears it). See [Peers](#peers).
- **Backups:** Space's own backup tasks (`backup` per app, `space / backup-verify`; ai-space docs/backup.md) are task checks with a stricter policy. A backup whose latest run failed is failing on the first observation (`backup_failed`), unless the task's own policy sets an error threshold; one with no successful run within twice its schedule interval (next run minus last run) plus its timeout, 48.5 h for a daily backup, is failing too (`backup_stale`, policy or not). The detail names the last successful run. A machine whose Space has no backup destination (`SPACE_BACKUP_URL` unset, so Space registers no backup task) has no fault and no incident: it shows one reminder, **Backup destination not configured** (未配置备份目的地), on the Overview, the panel card, the dashboard's `notices`, the snapshot's `backup` section and the diagnosis evidence. A reminder is never a check and never counted as failing or unknown. Space Ops reads this from the task list, which its app token may read; Space's `/api/backups` (snapshot index, verification, target) is the owner's only.
- **Forgetting a check:** a check whose resource is gone for good (an app moved to another machine) stays `not_observed` (unknown, or paused) forever, since an absent resource and an unreadable source look alike. `POST /api/checks/:id/forget` (or `bun src/inspect.ts forget <id>`) removes it and resolves its open incident, automatic or an operator's, with the operator named; incidents and observations stay as history. A check still being observed is refused (409). Tasks and peers are retired automatically when their list answers without them.
- **HTTP:** explicit expected status, GET-only, configurable timeout and interval, no redirects, at most 2 MB for JSON assertions. Targets may be loopback/private addresses, so protect the UI with operator-only access. Do not put credentials in URLs.
- **Assertions:** paths such as `$.output.verified` or `$.items[0].count`; operators `exists`, `eq`, `lt`, `gt`, `ageLessThan`, `dailyBy`. Age thresholds are milliseconds; timestamps require an explicit zone. `dailyBy` takes a local time (`"15:00"`) and needs the rule's IANA `timezone`: once that time has passed, the timestamp must fall on today's local date; before it, the whole rule waits without probing or asserting success.
- **Active weekdays:** optional `weekdays` (0 = Sunday through 6 = Saturday, nonempty and unique) requires an explicit `timezone`. Omitted means every day. Off days skip the HTTP request and show **not scheduled**, without passing or resolving an existing incident. Before a `dailyBy` deadline, the rule shows **not scheduled** with the deadline in its evidence and does not resolve existing incidents. For example, `[2,3,4,5,6]` in `Asia/Shanghai` skips Sunday and Monday, waits until Tuesday at 15:00, then requires Tuesday’s result. Rule edits preserve this calendar in the UI.
- **Result timestamp:** `evidenceTimestampPath` (for example `$.latest.finishedAt`) marks each distinct value as one execution. Re-reading the same failed result does not count as another failure, so one failed run stays a one-off error until another run fails. Missing data and invalid types produce unknown, except an explicit existence assertion fails.
- **Coverage:** service reachability and task execution do not verify business output. Add data assertions against the app's existing JSON API to verify freshness, counts or completion. This release does not infer business calendars, content correctness or causal dependencies.

### Inspection (点检)

Apps declare the day's work in their `space.yaml` under `checks:` (ai-space docs/app-spec.md#checks); Space lists them at `GET /api/checks` with the loopback URL to read. Each scan reads every declared check (GET, 8 s, no redirects, 2 MB, this machine's loopback only) and shows it on the Inspection page as **done**, **pending** (not done before its `due` time), **late** (not done after `due`, or with no `due`), **off** (its `when` assertions fail: nothing is due today) or **unknown** (unreachable, missing field, or a reading older than the scan lease). The page also shows when each item was last done.

An inspection item is not a check of the fault model: it never opens an incident, never notifies and is not counted in the overview. Being not done yet is usually only "not time yet"; business calendars belong to the app, which answers `open`/`done` for the session it expects. Snapshots carry `inspections`, so the hub shows its peers' items read-only. A failing `GET /api/checks` is the `Space checks` source check, like the other discovery sources.

### One-off errors

A failure below its incident threshold is a **one-off error** (`transient`): a single failed or skipped task run, or a probe failing fewer than `failAfter` times. It is never healthy, never an incident and never notified; the overview lists it apart from what needs attention, together with checks that failed in the last 24 hours and pass again ("cleared"). A repeat failure that reaches the threshold opens an incident. A running task within its deadline shows as running, not as missing evidence.

### Incidents

Each rule has opening/recovery thresholds. Incidents are persisted separately from observations. Severity is `info`, `warning` (the default) or `critical`. An `info` incident is recorded and shown, but it asks nothing of anyone: neither it nor its recovery is notified, and the panel card does not turn red for it. An automatic incident's severity rises with its check's (an `escalated` event; the first notification of an info incident is sent then) and never falls while it is open; an operator's incident keeps the severity it was given. Unknown does not resolve an incident; acknowledgement, notification mute and pause also leave it open. Consecutive passing observations close it with evidence. Paused custom probes do not run. Automatic checks can be paused without changing the underlying service or task.

Incidents are also the operator's fault record (故障事件):

- **Open one by hand** from any check (one open incident per check) or for something no check covers. An operator's incident stays open until someone marks it resolved; the check recovering is recorded on it, not acted on.
- **Repair records** (notes) can be added to any incident, open or resolved. The opening event, notes, acknowledgement and resolution are never trimmed from the timeline.
- **Mark resolved** closes any incident with an optional resolution note. A check still failing then counts from zero: it opens a new incident only after failing `failAfter` times again (a re-read of the same failed result does not count).
- Records name the operator from the Space ingress identity (`cf-access-authenticated-user-email`) when present.
- **Scan records:** each bar of the overview's scan history opens what was wrong at that time: the incidents open then and, for the local machine, every check that was failing, one-off or recovering in that scan.

The collector runs independently of Space tasks. It scans every 5 minutes by default; Settings changes the interval (1–60 minutes) without a restart. It never overlaps its own scans, caps probe concurrency and preserves its state across restarts. Expired observations become unknown on read, including when the collector itself stops. Custom intervals are minimum intervals; actual start includes collector cadence and scan duration.

## Diagnosis (一键排查)

**Diagnose** in the toolbar (or on the Reports page) starts one AI diagnosis of the machine selected in the sidebar, or of every machine (this one and its peers) when none is. For each machine Space Ops gathers the evidence it can read there, bounded: the latest scan (every check that is not healthy, with code, value and timestamps), open incidents and those resolved in the last day, the last runs of failing tasks with their errors, failed model calls in the last day from the Space ledger, and the recent log of each application with a problem. A peer's evidence is collected by the peer's own Space Ops (`GET /api/evidence`, this machine only, reused for a minute) and read the way its snapshot is: with a service token for a counterpart, else through the authenticated Space peer proxy. When that fails (an older release, the peer unreachable), the report uses the peer's last snapshot and marks its task runs, model calls and logs as not read. An agent on the Space model service (tag `diagnose`, default `codex/advanced` from `space.yaml`, resolved to the model of that tier; Settings → App models can override it) writes a report: conclusion, scope, findings with evidence, likely cause and suggested action, and the checks it could not complete. It analyses the evidence it is given and has no shell: the runtime may run on another host. Nothing is repaired.

- One run at a time: the button is disabled while a run is in flight and a second request answers `409` with the running report. The run continues if the page is closed; the page follows it every few seconds.
- Every run is a report on the **Reports** page, kept on the machine that ran it, kept in SQLite (the latest 200), with status (running, completed, failed), time, the machines and applications covered, the evidence sources and whether each was read, the model that answered, and the report. A run that fails or times out (15 minutes) keeps its reason and offers **Retry**; one cut by a restart is marked failed on boot.
- Service logs are read through `OPS_LOGS_COMMAND` (`{app}`, `{lines}`), set per machine in the workspace `.env` and passed in by `space.yaml`. Without it the report lists the logs as not checked.

## Operations assistant and skill

The manifest registers `space-ops/operator` (Space Ops Assistant / 运维助手) in the ai-space agent library and bundles the `space-ops` skill for system status and troubleshooting. Ask it “查看系统状态” or “排查失败的任务”. It reads current collector evidence and reports the affected machines, timestamps, likely causes and coverage gaps; status queries never repair or modify anything.

The manifest also registers `space-ops/engineer` (Platform Engineer / 平台工程师): the same skill and evidence, plus the write tools the operator deliberately lacks (`space *`, `bun *`), for ai-space upgrades, backups and restores, the router and peers, and reviewing platform changes. It states what it changes and asks before a restore.

The command `bun src/inspect.ts status|evidence|check <id>|forget <id>|peer <name>|peer-evidence <name>` is also available from the app directory. Every command reads, except `forget`, the one write (see Forgetting a check above), which acts on this machine's collector only. Local reads use the manifest's service port; peer reads use `SPACE_API_URL` and `SPACE_APP_TOKEN` (or the operator token). It does not start a paid model diagnosis. Deploying and syncing the app registers the agent and links the skill into the workspace.

## Machine room (机房)

The **Machine room** page draws every machine, this one and its peers, as a server cabinet in a 3D room (CSS 3D, no library). Drag to turn the room; click a cabinet to open that machine on the Overview. Everything it shows comes from the machine's latest snapshot:

- **Roof lamp:** green when healthy, amber with one-off errors or checks awaiting evidence, flashing red with failing or recovering checks or an open incident, dark with no fresh snapshot.
- **Server units:** the machine's checks spread over six units, worst first, so the share of red LEDs follows the share of failing checks. Paused checks have no light. LEDs blink faster as CPU use rises.
- **Screen, memory sticks and drive bays:** CPU, memory and disk use, amber near their Settings threshold and red at it.

A machine whose snapshot is stale goes dark and shows no signal: it is never drawn as healthy.

## Peers

Deploy the same app on each Space. A collector finds the other machines in two lists and merges them by the name its Space gives each machine:

- **Counterparts** (Space Ops installed as a package there): `GET /api/app/counterparts`. Such a machine is read with a service token (`POST /api/service-tokens`, kept until a minute before it expires, renewed once on a 401): `GET <token url>/api/snapshot?gzip=1` with `X-Space-Service`, 30 s wait. `space.release.yaml` opens exactly `/api/snapshot` and `/api/evidence` to the copies (`counterparts`). Each machine's operator turns on same-app access for the connection: `space connection same-app <connection id> on`. A Space without the route (404) has no counterparts.
- **Space peers** (Space Ops as a spec-1 source app there): `GET /api/peers`, read through the GET-only proxy `/api/peers/:peer/apps/space-ops/proxy/api/snapshot`, 10 s wait.

A name in both lists is the counterpart. When one list does not answer, its machines are kept as last stored and still read, so it never empties the other (the `Space peers` source check fails until it answers again). A counterpart's peer view keeps its Space id, never a token or a token's url. `?gzip=1` (counterpart path only) packs an answer over 1 KB (`x-space-ops-gzip: 1`; unpacked with a 2 MB cap): a snapshot carries every check and up to 100 resolved incidents with their events, often a few hundred KB, over a channel of 60–650 KB/s. Snapshots contain local observations only, whoever asks, preventing recursive fan-out. Failed refreshes retain the last snapshot as unknown. The peer check then says why and since when: Space's own reason when its peer list gives one (for example `tunnel not connected (Cloudflare 1033)`, a tunnel with no connector, or `request aborted` over a package connection, as when the machine sleeps), otherwise what the snapshot read got, and the UTC time of the last good snapshot. A Cloudflare tunnel with no connector reads `tunnel not connected (Cloudflare 1033)` whether Space's peer list says it or the proxied snapshot read gets Cloudflare's own 530 answer.

A peer that **may sleep** (its per-peer policy, set on the collector that reads it) is expected to drop off several times a day. While it looks asleep its check is `info` with code `peer_asleep`, so an incident is recorded but nothing is notified, until its last good snapshot is older than its sleep hours (default 24, counted from when the failure began if it was never read); then it is a `warning` (`peer_unavailable`, "down longer than the 24 h this peer may sleep") and notified as before. Asleep is decided by Space's reason and the channel Space reaches the peer over (`via` in its peer list): a tunnel with no connector, or a counterpart's Space refusing its service token because `the other Space is offline`, on any channel; over a package `connection` (a counterpart is always one), also the channel's own words for a remote that is not there (`request aborted`, `remote Space is offline`, `remote response timed out`, `connection is down`), shown as for example `request aborted over the connection`; or, right after one of those, its collector has not scanned since the machine woke (`its last scan expired`). The list is one table in `src/engine.ts` (`ASLEEP`). Every other reason keeps the default severity, for example an error status (`HTTP 502`: the machine is awake but its Space does not answer; `HTTP 403`), a rejected token, this collector's own read timing out (`no answer within 10 s`), or a connection error text from a peer reached by URL. A collector that stops scanning while its machine is awake reads like a machine just woken only when it follows a closed tunnel. The policy follows a renamed peer and is forgotten with a removed one.

When the answered peer list no longer names a peer, Space Ops tells a rename from a removal. Every collector keeps an id of its own in its database and puts it in its snapshot (`collector`); a newly named peer whose snapshot carries the id of a peer that is gone is the same machine renamed, and everything kept under the old name moves to the new one: the peer view, the peer check with its pause and mute, its observation history, its incidents (an open one stays open, with a "renamed" event) and the machine names of past diagnosis reports (their text stays as written). A collector too old to report an id is matched by the name the machine calls itself (`SPACE_NAME`), only when exactly one gone and one new peer share it. A gone peer that matches no new peer was removed: it is forgotten and its peer check retired (an automatic incident resolved, an operator's left open). While a newly named peer cannot be read yet, a gone peer waits, unlisted, for up to a day before it is retired. An unreadable list changes nothing.

A rename the collector cannot tell by itself (for example an old collector whose machine also changed its own name) is moved by hand on the hub: `POST /api/peers/:old/rename` with `{"to":"<new name>"}` (same-origin JSON, like every write). The new name must be a configured peer and the old one must not be; it also moves what an earlier retirement left behind (history, incidents, reports). Peer data and controls are read-only in the hub UI.

`OPS_PEERS` optionally supplies a JSON array of `{name,url}` for additional independently reachable snapshot endpoints (for example, a loopback SSH tunnel). It does not invent reverse peers or transport credentials. A third-party monitor is required to detect simultaneous loss of all collectors.

## Notifications

Off by default. Enable in Settings to send future opening/recovery transitions through the Space default channel, at a Space notify level: `alert` for a critical incident, `warn` for a warning, `success` for a recovery; info incidents are not sent. The host must have a working notification channel and `SPACE_APP_TOKEN`. Events enqueue transactionally and retry with backoff up to ten attempts; exhausted entries are visible in Settings. Mute suppresses newly enqueued transitions. Disabling notifications clears queued messages. Space delivery acceptance is not confirmation of arrival in the chat app.

## Storage and time

SQLite in `DATABASE_URL`, otherwise `${SPACE_APP_DATA_DIR}/main.db`, otherwise local `data/main.db`. Observation timestamps are integer Unix milliseconds; new JSON APIs use UTC ISO instants. Structured documents persist their explicitly zoned API timestamps. Display uses the browser's IANA timezone, independently of language. Observation retention defaults to 30 days (`OPS_RETENTION_DAYS`); incident history is retained.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/healthz` | Collector progress health; 503 before first scan or after expiry |
| GET | `/api/snapshot` | Versioned local-only observations, incidents, scan history, measured host resources (`resources`: cpu, load, memory, disk with the sample time), `uptime` (`startedAt`, `currentMs`, `totalMs`, `firstStartedAt`, `restarts`, `observedAt`; absent when the Space does not say or past the lease) and `backup` (`configured`, `tasks`, `observedAt`; absent when the task list is not current) |
| GET | `/api/dashboard` | Local snapshot, peers, custom rules, settings, notification state `notices` (each machine's reminders, such as a backup destination not configured) and `uptime` (each machine's Space uptime, with an English `text`) |
| GET | `/api/checks/:id` | Check evidence and recent probe history |
| POST | `/api/scan` | Start a coalesced scan; 202 |
| POST / PUT | `/api/rules` / `/api/rules/:id` | Create / update a validated custom rule |
| PATCH | `/api/checks/:id` | `{enabled}` or `{muteMinutes}` |
| POST | `/api/checks/:id/forget` | Forget a check that is no longer observed (`not_observed`) and resolve its open incident; 404 unknown, 409 still observed |
| POST | `/api/peers/:old/rename` | Move what is kept under a renamed peer's old name to `{to}`, a configured peer; 404 when nothing is kept |
| POST | `/api/incidents` | Open an incident: `{checkId}` or `{name, app?}`, plus `{detail, severity?}`; 201 |
| POST | `/api/incidents/:id/ack` | Acknowledge (also `POST /api/incidents/:id`) |
| POST | `/api/incidents/:id/notes` | Add a repair record `{text}` |
| POST | `/api/incidents/:id/resolve` | Mark resolved, optional `{text}` |
| GET | `/api/scans/:at` | Non-passing checks of the scan finished at that instant |
| PUT | `/api/settings` | Local scan interval, detection and notification settings |
| PUT | `/api/task-policies/:taskId` | `{deadlineMinutes, errorThreshold}`; empty clears |
| PUT | `/api/peer-policies/:peer` | `{maySleep, sleepHours?}` for a configured peer; `maySleep: false` clears |
| GET | `/api/reports` | Diagnosis reports, newest first, without their body |
| GET | `/api/reports/:id` | One report with its body |
| POST | `/api/reports` | Start a diagnosis `{lang, machine?}` (`machine` omitted or `all` = every machine); 202, or 409 with the running report |
| GET | `/api/evidence` | This machine's diagnosis evidence, for a peer that diagnoses it; never fans out |
| GET | `/api/widget` | Space panel summary |

Mutation endpoints require JSON and an HTTP(S) Origin matching the request host and port (TLS terminates at Space ingress); cross-site browser requests are rejected. This is CSRF protection, not identity authentication. Loopback and the configured private access layer establish identity. Peer snapshot reads must travel through the authenticated Space peer connection or a private tunnel.

## Install

On an ai-space Space, from the panel's app catalog, or:

```sh
space app install space-ops            # the signed package
space app install space-ops --source   # cloned to <workspace>/app-src/space-ops and built on your machine
```

The package runs as a background child of the Space on a port the Space assigns. Machine settings such as `OPS_LOGS_COMMAND` or `OPS_PEERS` go in `<workspace>/data/space-ops/.env`. The Platform Engineer agent's `space` commands use the operator credential the `space` CLI finds on the machine (`<workspace>/run/operator-token` under `SPACE_AUTH=builtin`).

## Deployment

Set up the public Access policy before registering the app (the wildcard router exposes new apps automatically). Run `bash deploy/bootstrap.sh <ssh-host>` from this checkout after `bun run check`; it installs a bare Git receiver and the repeatable hook, pushes main, and lets Space provision and supervise the service. Subsequent deployments are `git push <remote> main`. The hook installs locked dependencies before restarting and validates `/healthz` afterwards. See AGENTS.md for host-specific operator notes.

### Recovery after completion outside the scheduler

An HTTP rule can explicitly map to a local task using `recoveryTaskId` and `evidenceTimestampPath` (for example `$.latest.finishedAt`). It must contain success assertions. A fresh, enabled, passing rule with a valid completion timestamp **newer than** the task's failed/skipped execution supplies recovery evidence. Normal consecutive-pass thresholds then close the incident and keep the evidence in its history. A newer task failure invalidates older completion evidence. Unreachable, paused, failed, expired or invalid evidence cannot recover a task; overdue and stalled checks cannot be overridden. Running alone is unknown, not recovery. This mapping is configuration, with no app-specific logic in the collector.

## License

[MIT](LICENSE)
