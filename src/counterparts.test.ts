import { describe, test, expect, afterEach } from "bun:test";
import { Store } from "./store.ts";
import { Engine } from "./engine.ts";
import { api } from "./api.ts";
import { withSpaceToken } from "./probes.ts";
import { peerEvidence } from "./diagnose.ts";
import { peerRead } from "./inspect.ts";
import { GZIP_MARK, counterpartJson, listCounterparts, packedJson, serviceTokens, unpack } from "./counterparts.ts";
import type { PeerView, Snapshot } from "./types.ts";

const stores: Store[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.db.close(); });
const store = () => { const s = new Store(":memory:"); stores.push(s); return s; };
const API = "http://space.test";
/** A service token's url: on the asking Space, one per connection (here the counterpart's Space id stands for it). */
const svc = (space: string) => `${API}/api/service/${space}/space-ops`;
const SERVICE = svc("conn-1");
/** A peer's snapshot, padded past the packing threshold so the counterpart answer is gzipped. */
const snap = (machine: string, over: Partial<Snapshot> = {}): Snapshot => ({ version: 1, machine, generatedAt: new Date().toISOString(), lastScanAt: new Date().toISOString(), staleAfterMs: 240_000, checks: [], incidents: [], history: Array.from({ length: 40 }, (_, i) => ({ at: new Date(Date.now() - i * 60_000).toISOString(), passing: i, failing: 0, unknown: 0, transient: 0 })), ...over } as Snapshot);

type Call = { method: string; url: string; headers: Headers; body?: string };
/**
 * A fake Space. `peers`: its peer list (null = the route fails); `counterparts`: its counterparts list (a number =
 * that status); `machines`: what each machine's collector answers, by Space id for a counterpart and by name for a
 * proxied peer (undefined = unreachable); `tokens`: how service-token requests answer, in turn.
 */
function fakeSpace(o: { peers?: { name: string; error?: string }[] | null; counterparts?: { space: string; name: string; protocol?: number; online?: boolean }[] | number; machines?: Record<string, Snapshot | undefined>; tokens?: (n: number) => Response; service?: (token: string, n: number) => Response | undefined }) {
  const calls: Call[] = []; let tokenN = 0, serviceN = 0;
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET", headers = new Headers(init?.headers);
    calls.push({ method, url, headers, body: typeof init?.body === "string" ? init.body : undefined });
    const path = url.startsWith(API) ? url.slice(API.length) : url;
    if (path === "/api/peers") { if (o.peers === null) return new Response("boom", { status: 500 }); return Response.json({ peers: o.peers ?? [] }); }
    if (path.startsWith("/api/app/counterparts")) { const c = o.counterparts ?? []; return typeof c === "number" ? Response.json({ ok: false, error: "nope" }, { status: c }) : Response.json({ ok: true, counterparts: c.map(x => ({ connection: "conn-1", version: "0.2.1", protocol: 1, online: true, asOf: new Date().toISOString(), road: "channel", ...x })) }); }
    if (path === "/api/service-tokens") { const n = ++tokenN; return o.tokens ? o.tokens(n) : Response.json({ ok: true, url: svc(JSON.parse(String(init?.body)).space), token: `tok-${n}`, expiresAt: new Date(Date.now() + 600_000).toISOString(), road: "channel" }); }
    const service = url.match(/^http:\/\/space\.test\/api\/service\/([^/]+)\/space-ops(\/.*)$/);
    if (service) {
      const n = ++serviceN, early = o.service?.(headers.get("x-space-service") ?? "", n);
      if (early) return early;
      const target = o.machines?.[service[1]!];
      if (!target) return Response.json({ ok: false, error: "the other Space is offline" }, { status: 502 });
      const sub = service[2]!;
      const data = sub.startsWith("/api/evidence") ? { ok: true, version: 1, machine: target.machine, generatedAt: new Date().toISOString(), text: "## Checks not healthy (0)\nNone.", coverage: [{ name: "Service logs", status: "done", detail: "ok" }], targets: [] } : target;
      return packedJson(data, new Request(`http://app.local${sub}`), {});
    }
    const proxied = path.match(/^\/api\/peers\/([^/]+)\/apps\/space-ops\/proxy\/api\/(snapshot|evidence)$/);
    if (proxied) { const target = o.machines?.[decodeURIComponent(proxied[1]!)]; return target ? Response.json(target) : new Response("bad gateway", { status: 502 }); }
    return Response.json(path.endsWith("services") ? { services: [] } : path.endsWith("/api/tasks") ? { tasks: [] } : path.endsWith("/api/checks") ? { checks: [] } : {});
  }) as typeof fetch;
  return { f, calls, tokenCalls: () => calls.filter(c => c.url === `${API}/api/service-tokens`).length, serviceCalls: () => calls.filter(c => c.url.startsWith(`${API}/api/service/`)) };
}
const engine = (s: Store, f: typeof fetch) => new Engine(s, { api: API, machine: "hub", dataDir: "/tmp", retentionDays: 30, appToken: "app-token" }, withSpaceToken(f, API, "app-token"));
const view = (s: Store, name: string) => s.get<PeerView>("peer", name);
const check = (s: Store, name: string) => s.get<{ status: string; code: string; detail: string; verdict?: string }>("check", `peer:${name}`);

describe("Peer discovery over two lists", () => {
  test("merges the Space's peers and its counterparts by name; a counterpart wins a clash", async () => {
    const s = store(), space = fakeSpace({ peers: [{ name: "old-box" }, { name: "both" }], counterparts: [{ space: "sp-both", name: "both" }, { space: "sp-new", name: "new-box" }, { space: "sp-self", name: "hub" }, { space: "sp-v2", name: "future", protocol: 2 }], machines: { "old-box": snap("old-box"), both: snap("wrong"), "sp-both": snap("both"), "sp-new": snap("new-box") } });
    const e = engine(s, space.f); await e.scan();
    expect(e.peers().map(p => [p.name, p.via, p.status]).sort()).toEqual([["both", "counterpart", "healthy"], ["new-box", "counterpart", "healthy"], ["old-box", "proxy", "healthy"]]);
    expect(view(s, "both")?.snapshot?.machine).toBe("both");
    // A counterpart's view keeps its Space id, never a token or a token's url; a proxied peer keeps its proxy url.
    expect(view(s, "both")).toMatchObject({ via: "counterpart", space: "sp-both" });
    expect(view(s, "both")?.url).toBeUndefined();
    expect(JSON.stringify(s.list("peer"))).not.toContain("tok-");
    expect(view(s, "old-box")?.url).toBe(`${API}/api/peers/old-box/apps/space-ops/proxy/api/snapshot`);
    // The clashing name was never read through the proxy; this machine and another protocol are left out.
    expect(space.calls.some(c => c.url.includes("/api/peers/both/"))).toBe(false);
    expect(view(s, "hub")).toBeNull(); expect(view(s, "future")).toBeNull();
    expect(s.get<{ status: string }>("check", "source:peers")?.status).toBe("healthy");
    // The service call carries the token in X-Space-Service only, and asks for a packed answer.
    const call = space.serviceCalls()[0]!;
    expect(call.url).toMatch(/\/api\/snapshot\?gzip=1$/);
    expect(call.headers.get("x-space-service")).toMatch(/^tok-/);
    expect(call.headers.get("authorization")).toBeNull();
    expect(space.calls.find(c => c.url === `${API}/api/app/counterparts`)?.headers.get("authorization")).toBe("Bearer app-token");
  });

  test("a Space without the counterparts route (404) means none, not a failure", async () => {
    const s = store(), e = engine(s, fakeSpace({ peers: [{ name: "old-box" }], counterparts: 404, machines: { "old-box": snap("old-box") } }).f);
    await e.scan();
    expect(e.peers().map(p => [p.name, p.status])).toEqual([["old-box", "healthy"]]);
    expect(s.get<{ status: string }>("check", "source:peers")?.status).toBe("healthy");
  });

  test("one list failing keeps the other's peers and its own as last stored", async () => {
    const s = store(), machines = { "old-box": snap("old-box"), "sp-new": snap("new-box") };
    const ok = fakeSpace({ peers: [{ name: "old-box" }], counterparts: [{ space: "sp-new", name: "new-box" }], machines });
    await engine(s, ok.f).scan();
    // The counterparts list fails: the proxied peer is still read, the counterpart kept and read with its stored Space id.
    const e1 = engine(s, fakeSpace({ peers: [{ name: "old-box" }], counterparts: 500, machines }).f); await e1.scan();
    expect(e1.peers().map(p => [p.name, p.status]).sort()).toEqual([["new-box", "healthy"], ["old-box", "healthy"]]);
    expect(view(s, "new-box")?.missingSince).toBeUndefined();
    expect(s.get<{ verdict?: string; code: string }>("check", "source:peers")?.code).toBe("source_unavailable");
    // The peer list fails instead: the counterpart is read as listed, the proxied peer kept at its stored url.
    const e2 = engine(s, fakeSpace({ peers: null, counterparts: [{ space: "sp-new", name: "new-box" }], machines }).f); await e2.scan();
    expect(e2.peers().map(p => [p.name, p.status]).sort()).toEqual([["new-box", "healthy"], ["old-box", "healthy"]]);
    expect(view(s, "old-box")?.missingSince).toBeUndefined();
    // Both failing touches no peer.
    const before = JSON.stringify(s.list("peer").map(p => (p as PeerView).name));
    await engine(s, fakeSpace({ peers: null, counterparts: 500, machines }).f).scan();
    expect(JSON.stringify(s.list("peer").map(p => (p as PeerView).name))).toBe(before);
  });

  test("a counterpart that stops answering keeps its last snapshot, marked unavailable, and says why", async () => {
    const s = store(), machines: Record<string, Snapshot | undefined> = { "sp-lap": snap("laptop") };
    const e = engine(s, fakeSpace({ counterparts: [{ space: "sp-lap", name: "laptop" }], machines }).f);
    await e.scan(); expect(e.peers()[0]?.status).toBe("healthy");
    machines["sp-lap"] = undefined; await e.scan();
    expect(e.peers()[0]).toMatchObject({ name: "laptop", status: "unknown" });
    expect(e.peers()[0]?.snapshot?.machine).toBe("laptop");
    expect(check(s, "laptop")?.detail).toStartWith("Peer collector is unavailable: counterpart read failed (HTTP 502: the other Space is offline); last snapshot ");
    // A stale collector behind a working token is unavailable too.
    machines["sp-lap"] = snap("laptop", { lastScanAt: new Date(Date.now() - 3_600_000).toISOString() }); await e.scan();
    expect(check(s, "laptop")?.detail).toContain("its last scan expired or its clock differs");
  });

  test("a counterpart that may sleep is asleep when its Space is offline, either wording, never for another error", async () => {
    const s = store(); let answer: Response | undefined;
    const e = engine(s, fakeSpace({ counterparts: [{ space: "sp-lap", name: "laptop" }], machines: { "sp-lap": snap("laptop") }, service: () => answer?.clone() }).f);
    await e.scan(); s.put("peerPolicy", "laptop", { maySleep: true });
    const sev = () => s.get<{ code: string; severity?: string; detail: string }>("check", "peer:laptop")!;
    // The newer core's wording for a connection with nobody on the other end.
    answer = Response.json({ ok: false, error: "remote Space is offline; last heard 2026-12-15T10:00:00Z" }, { status: 502 }); await e.scan();
    expect(sev()).toMatchObject({ code: "peer_asleep", severity: "info" });
    expect(sev().detail).toContain("counterpart read failed (HTTP 502: remote Space is offline; last heard 2026-12-15T10:00:00Z) over the connection; last snapshot ");
    // The service-token refusal's wording.
    answer = Response.json({ ok: false, error: "the other Space is offline" }, { status: 502 }); await e.scan();
    expect(sev()).toMatchObject({ code: "peer_asleep", severity: "info" });
    // Awake but failing: the default severity.
    answer = Response.json({ ok: false, error: "app crashed" }, { status: 502 }); await e.scan();
    expect(sev().code).toBe("peer_unavailable"); expect(sev().severity).toBeUndefined();
  });

  test("a counterpart renamed on the Space carries its data over and keeps its Space id, no url", async () => {
    const s = store(), machines = { "sp-lap": snap("laptop", { collector: "col-1" } as Partial<Snapshot>) };
    await engine(s, fakeSpace({ counterparts: [{ space: "sp-lap", name: "laptop" }], machines }).f).scan();
    const e = engine(s, fakeSpace({ counterparts: [{ space: "sp-lap", name: "work-laptop" }], machines }).f); await e.scan();
    expect(e.peers().map(p => p.name)).toEqual(["work-laptop"]);
    expect(view(s, "laptop")).toBeNull();
    expect(view(s, "work-laptop")).toMatchObject({ via: "counterpart", space: "sp-lap", status: "healthy" });
    // The explicit rename (store) keeps the route as it is: a counterpart has no proxy url to rewrite.
    s.renamePeer("work-laptop", "desk");
    expect(view(s, "desk")).toMatchObject({ name: "desk", via: "counterpart", space: "sp-lap" });
    expect(view(s, "desk")?.url).toBeUndefined();
  });

  test("a counterpart's evidence for a diagnosis comes over the same token path", async () => {
    const s = store(), space = fakeSpace({ counterparts: [{ space: "sp-lap", name: "laptop" }], machines: { "sp-lap": snap("laptop") } }), e = engine(s, space.f);
    await e.scan();
    const ev = await peerEvidence(e, e.peers()[0]!);
    expect(ev.text).toContain("Evidence collected on laptop");
    expect(space.serviceCalls().at(-1)?.url).toBe(`${svc("sp-lap")}/api/evidence?gzip=1`);
    expect(space.tokenCalls()).toBe(1);
  });
});

describe("Service tokens", () => {
  test("one token per Space, kept until shortly before it expires, one request in flight", async () => {
    let clock = 1_000_000;
    const space = fakeSpace({ tokens: n => Response.json({ ok: true, url: SERVICE, token: `tok-${n}`, expiresAt: new Date(clock + 600_000).toISOString() }) });
    const tokens = serviceTokens({ api: API, appToken: "app-token", fetcher: space.f, now: () => clock });
    const [a, b] = await Promise.all([tokens.get("sp-1"), tokens.get("sp-1")]);
    expect(a.token).toBe("tok-1"); expect(b.token).toBe("tok-1"); expect(space.tokenCalls()).toBe(1);
    expect(JSON.parse(space.calls[0]!.body!)).toEqual({ space: "sp-1" });
    expect(space.calls[0]!.headers.get("authorization")).toBe("Bearer app-token");
    clock += 530_000; expect((await tokens.get("sp-1")).token).toBe("tok-1");
    clock += 15_000; expect((await tokens.get("sp-1")).token).toBe("tok-2");
    expect((await tokens.get("sp-2")).token).toBe("tok-3");
  });

  test("a 401 renews the token once and retries; a second 401 is a recorded failure", async () => {
    const s = store();
    let refuse = 1;
    const space = fakeSpace({ counterparts: [{ space: "sp-lap", name: "laptop" }], machines: { "sp-lap": snap("laptop") }, service: () => refuse-- > 0 ? Response.json({ ok: false, error: "token expired" }, { status: 401 }) : undefined });
    const e = engine(s, space.f);
    await e.scan();
    expect(e.peers()[0]?.status).toBe("healthy");
    expect(space.tokenCalls()).toBe(2);
    expect(space.serviceCalls().map(c => c.headers.get("x-space-service"))).toEqual(["tok-1", "tok-2"]);
    // The renewed token is kept for the next scan.
    await e.scan(); expect(space.tokenCalls()).toBe(2);
    refuse = 2; await e.scan();
    expect(space.tokenCalls()).toBe(3);
    expect(e.peers()[0]?.status).toBe("unknown");
    expect(check(s, "laptop")?.detail).toStartWith("Peer collector is unavailable: counterpart read failed (HTTP 401: token expired)");
  });

  test("a token the Space refuses is a peer failure with the Space's reason", async () => {
    const s = store();
    const e = engine(s, fakeSpace({ counterparts: [{ space: "sp-lap", name: "laptop" }], tokens: () => Response.json({ ok: false, error: "same-app access is off for this connection" }, { status: 403 }) }).f);
    await e.scan();
    expect(check(s, "laptop")).toMatchObject({ status: "transient", code: "peer_unavailable" });
    expect(check(s, "laptop")?.detail).toBe("Peer collector is unavailable: no service token (HTTP 403: same-app access is off for this connection); no snapshot received yet");
    const bad = serviceTokens({ api: API, fetcher: (async () => Response.json({ ok: true, token: "x" })) as unknown as typeof fetch });
    await expect(bad.get("sp")).rejects.toThrow("no service token (invalid answer)");
  });

  test("the counterparts list skips bad entries and fails loudly on a refusal", async () => {
    const f = (async () => Response.json({ ok: true, counterparts: [{ name: "a" }, { space: "s", name: "" }, { space: "s1", name: "b", online: false }] })) as unknown as typeof fetch;
    expect(await listCounterparts({ api: API, fetcher: f })).toEqual([{ space: "s1", name: "b", online: false }]);
    await expect(listCounterparts({ api: API, fetcher: fakeSpace({ counterparts: 403 }).f })).rejects.toThrow("counterparts list failed (HTTP 403: nope)");
  });
});

describe("Packed answers", () => {
  test("the receiving side packs only when asked and worth it; the reader unpacks with a cap", async () => {
    const s = store(), handler = api(new Engine(s, { api: API, machine: "peer", dataDir: "/tmp", retentionDays: 30 }, fakeSpace({}).f));
    s.put("meta", "scan", Date.now());
    for (let i = 0; i < 30; i++) s.observe({ id: `c${i}`, name: `check ${i}`, app: "example", kind: "http", coverage: "availability", verdict: "pass", code: "ok", detail: "fine ".repeat(20) });
    const plain = await handler(new Request("http://app.local/api/snapshot"));
    expect(plain.headers.get(GZIP_MARK)).toBeNull();
    const body = await plain.json() as Snapshot;
    // A caller with X-Space-Caller-App (a counterpart) gets the same non-recursive answer: this machine only.
    const packed = await handler(new Request("http://app.local/api/snapshot?gzip=1", { headers: { "x-space-caller-app": "space-ops", "x-space-caller-name": "hub" } }));
    expect(packed.headers.get(GZIP_MARK)).toBe("1");
    const unpacked = JSON.parse(new TextDecoder().decode(unpack(new Uint8Array(await packed.arrayBuffer())))) as Snapshot;
    expect(unpacked.machine).toBe("peer"); expect(unpacked.checks).toHaveLength(body.checks.length);
    expect(Object.keys(unpacked)).not.toContain("peers");
    // Small answers go plain even when asked.
    expect(packedJson({ ok: true }, new Request("http://x/api/snapshot?gzip=1"), {}).headers.get(GZIP_MARK)).toBeNull();
    // A bomb is refused rather than inflated.
    expect(() => unpack(Bun.gzipSync(new Uint8Array(3_000_000)))).toThrow("exceeds 2 MB unpacked");
  });

  test("an older copy that ignores the ask answers plain and is read as it is", async () => {
    const tokens = serviceTokens({ api: API, fetcher: fakeSpace({}).f });
    const f = (async () => Response.json(snap("old"))) as unknown as typeof fetch;
    expect((await counterpartJson(tokens, "sp", "/api/snapshot", { fetcher: f, timeoutMs: 1000 })).machine).toBe("old");
  });
});

describe("The skill's command line", () => {
  const env = { SPACE_API_URL: `${API}/`, SPACE_APP_TOKEN: "app-token" };
  test("a counterpart machine is read with a service token, any other through the proxy", async () => {
    const space = fakeSpace({ counterparts: [{ space: "sp-lap", name: "laptop" }], machines: { "sp-lap": snap("laptop"), "old-box": snap("old-box") } });
    const viaToken = await peerRead(["peer", "laptop"], env, space.f);
    expect(viaToken).toMatchObject({ via: "counterpart", data: { machine: "laptop" } });
    expect(space.serviceCalls()[0]?.headers.get("x-space-service")).toBe("tok-1");
    expect((await peerRead(["peer-evidence", "laptop"], env, space.f)).data).toMatchObject({ machine: "laptop", version: 1 });
    expect(space.serviceCalls().at(-1)?.url).toBe(`${svc("sp-lap")}/api/evidence?gzip=1`);
    const viaProxy = await peerRead(["peer", "old-box"], env, space.f);
    expect(viaProxy).toMatchObject({ via: "proxy", data: { machine: "old-box" } });
    expect(space.calls.at(-1)).toMatchObject({ url: `${API}/api/peers/old-box/apps/space-ops/proxy/api/snapshot` });
    expect(space.calls.at(-1)?.headers.get("authorization")).toBe("Bearer app-token");
  });

  test("a Space without counterparts goes by the proxy; the operator's token names the app", async () => {
    const space = fakeSpace({ counterparts: 404, machines: { "old-box": snap("old-box") } });
    expect((await peerRead(["peer", "old-box"], env, space.f)).via).toBe("proxy");
    const op = fakeSpace({ counterparts: [{ space: "sp-lap", name: "laptop" }], machines: { "sp-lap": snap("laptop") } });
    expect((await peerRead(["peer", "laptop"], { SPACE_API_URL: API, SPACE_API_TOKEN: "operator" }, op.f)).via).toBe("counterpart");
    expect(op.calls[0]!.url).toBe(`${API}/api/app/counterparts?app=space-ops`);
    expect(JSON.parse(op.calls.find(c => c.url === `${API}/api/service-tokens`)!.body!)).toEqual({ space: "sp-lap", app: "space-ops" });
    // A failed proxy read names the counterparts failure too.
    await expect(peerRead(["peer", "gone"], env, fakeSpace({ counterparts: 500 }).f)).rejects.toThrow("Space peer proxy returned HTTP 502 (and counterparts list failed (HTTP 500: nope))");
    await expect(peerRead(["peer", "x"], {}, space.f)).rejects.toThrow("require");
  });
});
