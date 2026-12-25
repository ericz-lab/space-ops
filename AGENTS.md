# Space Ops — agent guide

Read README.md before changing behavior. Motivation and scope: GitHub issue #1.

## Rules

- Bun 1.3+, strict TypeScript, ESM with `.ts` imports. No runtime dependencies.
- English code and documentation; all UI strings have English and Chinese translations.
- General-purpose probes only. Never hardcode an application's business policy or machine name in detection code.
- Unknown, stale, disabled and absent data must never be reported as healthy. Execution success does not establish business success.
- Preserve incident history. Acknowledgement, mute and pause never resolve a fault. Recovery requires new passing evidence.
- Observations and incidents are local to their collector. Peer snapshots are read-only, nonrecursive and marked stale on loss.
- HTTP probes are GET-only, bounded, do not follow redirects, and never forward Space credentials to their targets.
- Bind loopback. Browser writes require same-origin JSON. Public deployment requires an access policy before registration.
- Follow ai-space docs/time.md: UTC instants in API, explicit units, browser timezone for display.
- The diagnosis agent gets evidence in its prompt, never a shell: the model runtime may be on another host. A source it did not read is listed as not checked. It never repairs. Each collector gathers only its own machine's evidence (`/api/evidence`, nonrecursive like snapshots); the diagnosing machine reads its peers' the way it reads their snapshots (60 s limit on the Space peer proxy, so evidence collection stays bounded).
- Run `bun run check` before every push. Commit messages follow Conventional Commits.

## Repository map

- `src/`: schema, reusable rules/probes, collector, API and colocated tests. `diagnose.ts` is the one-click AI diagnosis: evidence collection, the model call (tag `diagnose`), report parsing.
- `web/`: responsive UI on the Space Tiles kit (ai-space docs/ui-kit.md): `kit.css` is the app's copy of the kit (refresh it from `/_space/ui.css`, never edit it), imported into layer `kit`; the page adds the space's `/_space/ui.css` in layer `space`; `style.css` holds only this app's rules in layer `app`, written with the kit's tokens and `sp-` classes. English/Chinese dictionaries, HTML bundled by Bun. Page rules (ai-space docs/app-spec.md#app-pages): the head script applies `?theme=` and `?lang=` over the stored `ops-theme` and `ops-language` before first paint; the manifest's `url: /?lang={lang}&accent={accent}` brings the panel's accent, which the next head script keeps under `space.accent` and sets as an unlayered `--accent` (ai-space docs/ui-kit.md#accent). `room.ts` draws the Machine room (CSS 3D cabinets); `rack.ts` holds its tested state rules.
- **System bar.** Inside ai-space the page's header folds away and the panel's one bar stands over it.
  Every control in the header the person needs carries `data-space-item` (`="main"` for the main
  action, `="back"` for the way out of what is open), or it cannot be reached there; the logo, the name,
  中 / EN and the theme button do not. Keep the `bar.js` line in `<head>` and the `space-bar` listener in
  `web/app.ts` (docs/app-spec.md#the-system-bar in ai-space).
- `agents/`: system prompts of the panel's agents: `operator.md` (read-only operations assistant) and `engineer.md` (Platform Engineer, who holds the `space` and `bun` write tools the operator lacks).
- `skills/space-ops/`: portable read-only system status and troubleshooting workflow; `src/inspect.ts` queries local evidence and peers (counterpart or Space peer proxy). `src/counterparts.ts` is the one place peers are reached: counterparts list, service tokens, packed answers; it imports nothing of the app because it ships beside `src/inspect.ts` in the package.
- `deploy/`: repeatable Git deployment bootstrap and post-receive hook.
- `space.release.yaml`, `scripts/pack.ts`, `.github/workflows/release.yml`: the installation package (below).
- `.githooks/`: pre-push validation hook (`git config core.hooksPath .githooks`).
- `data/`: ignored local development database.
- `artifacts/`: ignored screenshots and validation output.

## Deployment

Source: `~/.ai-space/app-src/space-ops`. Each machine that runs it is a git remote of this checkout, named after the machine. The service listens on port 8998. The deployed checkout is `${SPACE_HOME:-$HOME/.ai-space}/apps/space-ops`; a bare repository at `~/space-ops.git` receives pushes. Space manages `space-space-ops.service`. Use `git push <machine> main` for every machine after validation; never edit the deployed source. Machine identities and peer URLs are environment configuration, never embedded in probes.

Only the hub has a public route, and it must sit behind operator-only access (unauthenticated requests redirect to login). A peer has no route of its own: the hub reads its snapshot as a counterpart (Space Ops installed there as a package: a service token over the connection, on the paths `space.release.yaml`'s `counterparts` opens) or, for a git-deployed peer, through the authenticated Space peer proxy; both lists are merged by machine name, the counterpart preferred (README, Peers). Every peer must set `SPACE_APP_URL_SPACE_OPS` to the hub's Space Ops url in its workspace `.env` (and restart Space so it is read); with the same url the hub panel shows one tile and one widget card (Space's same-url rule), otherwise a second Space Ops tile appears. No hostname, ssh alias, bucket or machine-specific url belongs in this repository: keep them in the workspace environment.

## Usage measurement

App pages load `/_space/usage.js` at runtime through the Space router. It records visible, recently active time without page content or credentials. Refresh existing tabs after deployment; earlier unmeasured time cannot be recovered. Direct-port access has no Space heartbeat endpoint. `usage.test.ts` checks every application page loader; run it with `bun test usage.test.ts`.

## Installation package

The app ships through the ai-space app catalog as a signed package (ai-space docs/app-catalog.md). `space.release.yaml` is its spec-2 declaration: `space.yaml` stays spec 1 for the git deployment, and the components of the two must be the same (`src/release.test.ts`). Its `build:` section says how a checkout becomes the package: `bun install --frozen-lockfile`, then `bun run build` bundles `src/index.ts` and the page into `dist/` (`dist/index.js` is the launch entry, run in background mode so the collector keeps scanning; the bundle chdirs to its own directory and serves its hashed pictures itself), and the package carries `dist`, `icon.png`, `agents`, `skills` and `src/inspect.ts` (the agents' shell command); the source package adds the source. The service writes the port it was given to `<data dir>/service.port`, which `src/inspect.ts` reads: nothing may assume the manifest's port.

`bun run pack [-- --out DIR] [--sign-key FILE]` runs ai-space's `space app release` on this tree and writes `space-ops-<version>.spaceapp` and `space-ops-<version>-source.spaceapp`; the tree itself is never changed. To release: raise `version` in `space.release.yaml` and `package.json` together, commit, and push the tag `v<version>`: `.github/workflows/release.yml` builds, signs with the `SPACE_SIGN_KEY` secret, attaches both packages to the GitHub release and, with `CATALOG_TOKEN`, proposes the catalog entry. Machine settings of a package install go in `<workspace>/data/space-ops/.env`. Install with `space app install space-ops` (`--source` to build it from this repository), upgrade with `space app upgrade space-ops`. A machine is served by the git deployment or by a package, never both. `counterparts` (spec 2 only, not in `space.yaml`) opens `/api/snapshot` and `/api/evidence` to Space Ops on the other machines of a connection; on each machine the operator runs `space connection same-app <connection id> on` for the connections whose copies may read each other (with every peer connected to the hub, the hub's copy sees them all). Keep `counterparts.paths` equal to `COUNTERPART_PATHS` in `src/counterparts.ts` (`src/release.test.ts`), and `build.include` carrying every module `src/inspect.ts` imports.
