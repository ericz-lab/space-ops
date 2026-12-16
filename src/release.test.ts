import { expect, test } from "bun:test";
import { join } from "node:path";
import { COUNTERPART_PATHS, PROTOCOL } from "./counterparts.ts";

// The package's declaration (space.release.yaml, spec 2) and the git deployment's (space.yaml,
// spec 1) describe the same app until the deployment moves to the package: they must not drift.

const root = join(import.meta.dir, "..");
const read = async (file: string) => Bun.YAML.parse(await Bun.file(join(root, file)).text()) as Record<string, unknown>;

test("space.release.yaml carries space.yaml's components", async () => {
  const source = await read("space.yaml");
  const release = await read("space.release.yaml");
  const { spec: _s, service: _sv, url: _u, deploy: _d, ...components } = source;
  const { spec, version, requires, offline, launch, build, counterparts: _c, ...releaseComponents } = release;
  expect(releaseComponents).toEqual(components);
  expect(spec).toBe(2);
  expect(version).toBe((await Bun.file(join(root, "package.json")).json()).version);
  expect(requires).toMatchObject({ spaceApi: 1 });
  expect(offline).toBeDefined();
  expect(launch).toMatchObject({ kind: "process", entry: "dist/index.js", health: (source.service as { health: string }).health });
  expect(build).toMatchObject({ run: "bun run build" });
  // Spec 2 only: the git deployment's manifest does not take the section.
  expect(source.counterparts).toBeUndefined();
});

test("counterparts open exactly the paths another machine's copy reads", async () => {
  const release = await read("space.release.yaml");
  expect(release.counterparts).toEqual({ protocol: PROTOCOL, paths: [...COUNTERPART_PATHS] });
  // The routes exist as plain GETs of this app, without sub-paths or a declared query.
  const api = await Bun.file(join(root, "src/api.ts")).text();
  for (const path of COUNTERPART_PATHS) expect(api).toContain(`req.method === "GET" && path === "${path}"`);
});

test("the package carries what the agents and the skill run", async () => {
  const release = await read("space.release.yaml");
  const include = (release.build as { include: string[] }).include;
  const agents = release.agents as { prompt: string; skills?: string[] }[];
  for (const a of agents) expect(include).toContain(a.prompt.split("/")[0]!);
  for (const s of release.skills as { path: string }[]) expect(include).toContain(s.path.split("/")[0]!);
  expect(include).toContain("src/inspect.ts");
  // inspect.ts runs from the package as it is: every module it imports ships beside it.
  const imports = [...(await Bun.file(join(root, "src/inspect.ts")).text()).matchAll(/from "\.\/([\w.-]+)"/g)].map(m => `src/${m[1]}`);
  expect(imports.length).toBeGreaterThan(0);
  for (const file of imports) {
    expect(include).toContain(file);
    expect(await Bun.file(join(root, file)).text()).not.toMatch(/from "\.\.?\//);
  }
});
