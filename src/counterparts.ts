/**
 * Reading this app's own copy on another machine. Two ways, chosen per machine by name:
 *
 * - counterpart (an installed package, spec 2): the Space lists this app on the machines of its connections
 *   (`GET /api/app/counterparts`) and hands out a short-lived service token for one of them
 *   (`POST /api/service-tokens`); the read is `GET ${url}<path>` with `X-Space-Service`. Only the paths in
 *   space.release.yaml's `counterparts.paths` get through (`/api/snapshot`, `/api/evidence`).
 * - proxy (a spec-1 source app): the Space's GET-only app proxy, `/api/peers/<peer>/apps/space-ops/proxy<path>`.
 *
 * Shipped beside the bundle with src/inspect.ts (the skill's command line), so it imports nothing of this app.
 */
import { gunzipSync } from "node:zlib";

/** The counterpart protocol this app speaks (`counterparts.protocol` in space.release.yaml). */
export const PROTOCOL = 1;
/** The paths another machine's copy reads, as space.release.yaml declares them. */
export const COUNTERPART_PATHS = ["/api/snapshot", "/api/evidence"] as const;
export type PeerPath = (typeof COUNTERPART_PATHS)[number];

/** Asks the answer to come back packed; set on the counterpart path only, where the link may be slow. */
export const GZIP_QUERY = "gzip=1";
/**
 * A packed answer's marker. A header of its own, not `Content-Encoding`: the hops between the machines may
 * or may not decode that, and the bytes must arrive as they were sent.
 */
export const GZIP_MARK = "x-space-ops-gzip";
/** Below this an answer goes plain: packing would gain nothing. */
export const GZIP_MIN_BYTES = 1024;
/** What an answer may be, packed or unpacked (the same bound as every other JSON read of this app). */
export const MAX_ANSWER_BYTES = 2_000_000;

/** A service token is used until this long before its `expiresAt`, so it does not run out on the way. */
const TOKEN_MARGIN_MS = 60_000;

export type Counterpart = { space: string; name: string; online: boolean };

/** The Space's own answer as an error text: its `error` when it gives one, else the status. */
async function spaceError(res: Response): Promise<string> {
  const d = await res.json().catch(() => ({})) as { error?: unknown };
  return typeof d.error === "string" && d.error ? `HTTP ${res.status}: ${d.error.slice(0, 200)}` : `HTTP ${res.status}`;
}

/**
 * This app on the machines of the Space's connections, by the name the Space gives each machine (the name
 * `/api/peers` uses too). A Space that does not know the route answers 404: no counterparts. A copy speaking
 * another protocol, or this machine itself, is left out.
 */
export async function listCounterparts(o: { api: string; appToken?: string; fetcher?: typeof fetch; local?: string; timeoutMs?: number }): Promise<Counterpart[]> {
  const res = await (o.fetcher ?? fetch)(`${o.api}/api/app/counterparts`, { headers: o.appToken ? { authorization: `Bearer ${o.appToken}` } : {}, redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 8000) });
  if (res.status === 404) { await res.body?.cancel().catch(() => {}); return []; }
  if (!res.ok) throw new Error(`counterparts list failed (${await spaceError(res)})`);
  const d = await res.json() as { ok?: boolean; counterparts?: unknown };
  if (d.ok === false) throw new Error("counterparts list failed");
  const out: Counterpart[] = [];
  for (const c of (Array.isArray(d.counterparts) ? d.counterparts : []) as { space?: unknown; name?: unknown; protocol?: unknown; online?: unknown }[]) {
    if (typeof c?.name !== "string" || !c.name || typeof c.space !== "string" || !c.space || c.name === o.local) continue;
    if (typeof c.protocol === "number" && c.protocol !== PROTOCOL) continue;
    if (!out.some(x => x.name === c.name)) out.push({ space: c.space, name: c.name, online: c.online !== false });
  }
  return out;
}

export type ServiceToken = { url: string; token: string; until: number };

/**
 * Service tokens, one per counterpart Space: kept until shortly before `expiresAt`, one request in flight per
 * Space however many reads wait for it. `get(space, true)` drops the kept one (after a 401).
 */
export function serviceTokens(o: { api: string; appToken?: string; fetcher?: typeof fetch; now?: () => number }) {
  const f = o.fetcher ?? fetch, now = o.now ?? Date.now;
  const kept = new Map<string, ServiceToken>(), asking = new Map<string, Promise<ServiceToken>>();
  const get = (space: string, fresh = false): Promise<ServiceToken> => {
    if (fresh) kept.delete(space);
    const have = kept.get(space);
    if (have && now() < have.until) return Promise.resolve(have);
    const inFlight = asking.get(space);
    if (inFlight) return inFlight;
    const p = (async () => {
      let res: Response;
      try {
        res = await f(`${o.api}/api/service-tokens`, { method: "POST", headers: { "content-type": "application/json", ...(o.appToken ? { authorization: `Bearer ${o.appToken}` } : {}) }, body: JSON.stringify({ space }), redirect: "error", signal: AbortSignal.timeout(10_000) });
      } catch (e) { throw new Error(`no service token (${(e as Error)?.name === "TimeoutError" ? "the Space did not answer within 10 s" : String((e as Error)?.message ?? e).slice(0, 200)})`); }
      const d = await res.clone().json().catch(() => ({})) as { ok?: boolean; url?: unknown; token?: unknown; expiresAt?: unknown };
      if (!res.ok || d.ok === false || typeof d.url !== "string" || !/^https?:\/\//.test(d.url) || typeof d.token !== "string" || !d.token) throw new Error(`no service token (${res.ok ? "invalid answer" : await spaceError(res)})`);
      const expires = typeof d.expiresAt === "string" ? Date.parse(d.expiresAt) : NaN;
      // Without a readable expiry the token is used for a minute; a 401 replaces it sooner anyway.
      const token = { url: d.url.replace(/\/+$/, ""), token: d.token, until: Number.isFinite(expires) ? expires - TOKEN_MARGIN_MS : now() + 60_000 };
      kept.set(space, token);
      return token;
    })().finally(() => asking.delete(space));
    asking.set(space, p);
    return p;
  };
  return { get };
}
export type ServiceTokens = ReturnType<typeof serviceTokens>;

/** A body read whole, at most `limit` bytes. */
async function limitedBytes(res: Response, limit = MAX_ANSWER_BYTES): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader(); let size = 0; const chunks: Uint8Array[] = [];
  try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > limit) throw new Error(`answer exceeds ${limit / 1_000_000} MB`); chunks.push(value); } }
  finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}

/** A packed answer unpacked, at most MAX_ANSWER_BYTES (node:zlib stops inflating there: no decompression bomb). */
export function unpack(bytes: Uint8Array): Uint8Array {
  try { return gunzipSync(bytes, { maxOutputLength: MAX_ANSWER_BYTES }); }
  catch (e) { throw new Error((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? `packed answer exceeds ${MAX_ANSWER_BYTES / 1_000_000} MB unpacked` : "packed answer does not unpack"); }
}

/**
 * GET one of this app's paths on a counterpart and parse its JSON. Asks for a packed answer; an older copy
 * ignores the ask and answers plain. A 401 means the token expired or was revoked: one new token, one retry.
 * Every failure (no token, a refusal, a second 401) throws `counterpart read failed (...)` or
 * `no service token (...)`, worded for the peer check.
 */
export async function counterpartJson(tokens: ServiceTokens, space: string, path: PeerPath, o: { fetcher?: typeof fetch; timeoutMs: number }): Promise<any> {
  const f = o.fetcher ?? fetch, signal = AbortSignal.timeout(o.timeoutMs);
  const send = async (t: ServiceToken) => f(`${t.url}${path}?${GZIP_QUERY}`, { headers: { "x-space-service": t.token }, redirect: "error", signal });
  let res = await send(await tokens.get(space));
  if (res.status === 401) { await res.body?.cancel().catch(() => {}); res = await send(await tokens.get(space, true)); }
  if (!res.ok) throw new Error(`counterpart read failed (${await spaceError(res)})`);
  const bytes = await limitedBytes(res);
  const text = new TextDecoder().decode(res.headers.get(GZIP_MARK) === "1" ? unpack(bytes) : bytes);
  return JSON.parse(text);
}

/** The Space's GET-only app proxy url of one of this app's paths on a peer (spec-1 source apps). */
export function proxyUrl(api: string, peer: string, path: PeerPath): string {
  return `${api.replace(/\/+$/, "")}/api/peers/${encodeURIComponent(peer)}/apps/space-ops/proxy${path}`;
}

/**
 * The receiving side: a JSON answer, packed when the caller asked (`?gzip=1`, the counterpart path) and it is
 * worth it. Everyone else gets it plain, exactly as before.
 */
export function packedJson(data: unknown, req: Request, headers: Record<string, string>): Response {
  const text = JSON.stringify(data);
  if (new URL(req.url).searchParams.get("gzip") !== "1" || text.length < GZIP_MIN_BYTES) return new Response(text, { headers: { "content-type": "application/json;charset=utf-8", ...headers } });
  return new Response(Bun.gzipSync(new TextEncoder().encode(text)), { headers: { "content-type": "application/json;charset=utf-8", ...headers, [GZIP_MARK]: "1" } });
}
