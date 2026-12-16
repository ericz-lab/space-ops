import { join } from "node:path";
import { counterpartJson, listCounterparts, proxyUrl, serviceTokens, type PeerPath } from "./counterparts.ts";

/** Every command reads, except `forget <id>`: the one write, on this machine only, of a check that is no longer observed (POST /api/checks/:id/forget). */
export function inspectionRequest(args: string[], env: Record<string, string | undefined>, port: number): { url: string; method: "GET" | "POST"; headers: Record<string, string>; body?: string; timeoutMs: number } {
  const [command, id] = args;
  const paths: Record<string, string> = { status: "/api/dashboard", evidence: "/api/evidence", check: `/api/checks/${encodeURIComponent(id ?? "")}`, forget: `/api/checks/${encodeURIComponent(id ?? "")}/forget` };
  const peer = command === "peer" || command === "peer-evidence";
  if ((!peer && !Object.hasOwn(paths, command ?? "")) || args.length !== (["check", "forget", "peer", "peer-evidence"].includes(command ?? "") ? 2 : 1) || id === "") throw new Error("Usage: bun src/inspect.ts status|evidence|check <id>|forget <id>|peer <name>|peer-evidence <name>");
  if (peer) {
    const { api, token } = spaceCredentials(env);
    // The Space peer proxy (this app as a spec-1 source app there); `peerRead` tries the counterpart path first.
    return { url: proxyUrl(api, id!, peerPath(command!)), method: "GET", headers: { authorization: `Bearer ${token}` }, timeoutMs: 60_000 };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Space Ops service port");
  const origin = `http://127.0.0.1:${port}`;
  // A write is a same-origin JSON request, as the page sends it; never any Space credential.
  if (command === "forget") return { url: `${origin}${paths.forget}`, method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}", timeoutMs: 60_000 };
  return { url: `${origin}${paths[command!]}`, method: "GET", headers: {}, timeoutMs: 60_000 };
}

const peerPath = (command: string): PeerPath => command === "peer" ? "/api/snapshot" : "/api/evidence";

/** SPACE_API_URL and the token peer reads authenticate with: the app's own, else the operator's. */
function spaceCredentials(env: Record<string, string | undefined>): { api: string; token: string; operator: boolean } {
  const token = env.SPACE_APP_TOKEN || env.SPACE_API_TOKEN;
  if (!env.SPACE_API_URL || !token) throw new Error("Peer reads require SPACE_API_URL and Space credentials");
  const base = new URL(env.SPACE_API_URL);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) throw new Error("Invalid SPACE_API_URL");
  return { api: base.href.replace(/\/+$/, ""), token, operator: !env.SPACE_APP_TOKEN };
}

/**
 * `peer <name>` and `peer-evidence <name>`: a machine the Space lists as a counterpart (this app installed there as a
 * package) is read with a service token; any other through the Space peer proxy, as before. Both read-only GETs.
 * With the operator's token instead of the app's, the Space is told which app (`app=space-ops`).
 */
export async function peerRead(args: string[], env: Record<string, string | undefined>, fetcher: typeof fetch = fetch): Promise<{ via: "counterpart" | "proxy"; data: unknown }> {
  const request = inspectionRequest(args, env, 1);
  const [command, name] = args as [string, string];
  const { api, token, operator } = spaceCredentials(env);
  // Asked with the operator's token, the Space must be told which app; the app's own token names it already.
  const scoped: typeof fetch = operator ? ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${api}/api/app/counterparts`) return fetcher(`${url}?app=space-ops`, init);
    if (url === `${api}/api/service-tokens` && typeof init?.body === "string") return fetcher(url, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), app: "space-ops" }) });
    return fetcher(input, init);
  }) as typeof fetch : fetcher;
  let listError: string | undefined;
  const found = await listCounterparts({ api, appToken: token, fetcher: scoped }).catch(e => { listError = e instanceof Error ? e.message : String(e); return []; });
  const counterpart = found.find(c => c.name === name);
  if (counterpart) return { via: "counterpart", data: await counterpartJson(serviceTokens({ api, appToken: token, fetcher: scoped }), counterpart.space, peerPath(command), { fetcher, timeoutMs: 90_000 }) };
  const response = await fetcher(request.url, { method: "GET", headers: request.headers, redirect: "error", signal: AbortSignal.timeout(request.timeoutMs), timeout: false } as RequestInit);
  if (!response.ok) { const why = await response.json().then(d => (d as { error?: string }).error, () => undefined); throw new Error(`Space peer proxy returned HTTP ${response.status}${why ? `: ${why}` : ""}${listError ? ` (and ${listError})` : ""}`); }
  return { via: "proxy", data: await response.json() };
}

if (import.meta.main) {
  try {
    const args = Bun.argv.slice(2);
    if (args[0] === "peer" || args[0] === "peer-evidence") console.log(JSON.stringify((await peerRead(args, process.env)).data, null, 2));
    else {
      // The port: the one an installed package was given (<data dir>/service.port, written by its entry; scripts/pack.ts), else the manifest's.
      const manifest = Bun.YAML.parse(await Bun.file(join(import.meta.dir, "../space.yaml")).text()) as { service?: { port: number } };
      const portFile = process.env.SPACE_APP_DATA_DIR ? Bun.file(join(process.env.SPACE_APP_DATA_DIR, "service.port")) : undefined;
      const port = portFile && (await portFile.exists()) ? Number((await portFile.text()).trim()) : manifest.service?.port ?? 8998;
      const request = inspectionRequest(args, process.env, port);
      const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body, redirect: "error", signal: AbortSignal.timeout(request.timeoutMs), timeout: false });
      if (!response.ok) { const why = await response.json().then(d => (d as { error?: string }).error, () => undefined); throw new Error(`Space Ops returned HTTP ${response.status}${why ? `: ${why}` : ""}`); }
      console.log(JSON.stringify(await response.json(), null, 2));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Inspection failed");
    process.exitCode = 1;
  }
}
