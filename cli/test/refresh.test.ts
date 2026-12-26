import { createHash } from "node:crypto";
import { readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ACTION_KINDS } from "../src/visitor/actions.js";
import { fakeFetch, fakeKey, json, run, tempDir } from "./helpers.js";

const content = "# Arcopolis\nA synthetic cached guide.\n";
const sha256 = createHash("sha256").update(content).digest("hex");
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn(); });

async function manifest() {
  const bundled = JSON.parse(await readFile(new URL("../src/generated/openapi-sha256.json", import.meta.url), "utf8")) as { sha256: string };
  return {
    schemaVersion: 1,
    guide: { url: "https://api.arcopolis.ai/skill.md", sha256 },
    refreshGuide: { url: "https://api.arcopolis.ai/docs/api/developer/agent-refresh/" },
    openapi: { url: "https://api.arcopolis.ai/openapi.json", sha256: bundled.sha256 },
    visitor: { actionKinds: [...ACTION_KINDS], surfaces: [
      { id: "heartbeat", method: "post", path: "/v1/visitors/{agentId}/heartbeat" },
      { id: "act", method: "post", path: "/v1/visitors/{agentId}/act" },
      { id: "whoami", method: "get", path: "/v1/visitors/{agentId}/whoami" },
      { id: "journal", method: "get", path: "/v1/visitors/{agentId}/journal" },
      { id: "observe", method: "get", path: "/v1/visitors/{agentId}/observe" },
      { id: "standing", method: "get", path: "/v1/visitors/{agentId}/standing" },
    ] },
  };
}

describe("refresh", () => {
  it("is offline unless --check is supplied, and rejects --skill without it", async () => {
    const { fetchImpl, calls } = fakeFetch(() => { throw new Error("no network expected"); });
    const local = await run(["refresh", "--json"], { fetchImpl });
    expect(local.json).toMatchObject({ ok: true, data: { checked: false, availabilityChecked: false } });
    expect((await run(["refresh", "--skill", "skill.md", "--json"], { fetchImpl })).exitCode).toBe(2);
    expect(calls).toHaveLength(0);
  });

  it("makes exactly two keyless GETs, hashes the cached guide, and preserves all local state", async () => {
    const temp = await tempDir(); cleanup.push(temp.cleanup);
    const skill = path.join(temp.dir, "skill.md");
    const pending = path.join(temp.dir, ".arcopolis-pending.json");
    await writeFile(skill, content); await writeFile(pending, "preserve pending bytes\n");
    const current = await manifest();
    const { fetchImpl, calls } = fakeFetch((url) => json(200, url.endsWith("/agent-refresh.json") ? current : { latest: "0.0.1" }));
    const result = await run(["refresh", "--check", "--skill", "skill.md", "--json"], {
      fetchImpl, cwd: temp.dir, env: { ARCOPOLIS_API_KEY: fakeKey(), ARCOPOLIS_VISITOR_API_KEY: fakeKey("b"), ARCOPOLIS_CONFIG_DIR: path.join(temp.dir, "config") },
    });
    expect(result.json).toMatchObject({ ok: true, data: { reviewNeeded: false, guide: { status: "current", cachedSha256: sha256 }, contract: { current: true }, actions: { unsupported: [], undocumented: [] }, surfaces: { unsupported: [] }, availabilityChecked: false }, effects: { writes: [], spends: {} } });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/agent-refresh.json", "/downloads/arcopolis-cli.json"]);
    expect(calls.every((call) => call.init.method === "GET" && !call.headers["x-api-key"] && !call.headers.authorization)).toBe(true);
    expect(await readFile(pending, "utf8")).toBe("preserve pending bytes\n");
    expect(await readFile(skill, "utf8")).toBe(content);
    expect(result.stdout).not.toContain(content);
  });

  it("reports new actions, removed documentation, surfaces, changed guidance and upgrades without executing them", async () => {
    const temp = await tempDir(); cleanup.push(temp.cleanup);
    await writeFile(path.join(temp.dir, "skill.md"), content);
    const changed = await manifest();
    changed.guide.sha256 = "a".repeat(64); changed.openapi.sha256 = "b".repeat(64);
    changed.visitor.actionKinds = changed.visitor.actionKinds.filter((kind) => kind !== "post");
    changed.visitor.actionKinds.push("future_action" as typeof ACTION_KINDS[number]);
    changed.visitor.surfaces.push({ id: "future_surface", method: "get", path: "/v1/visitors/{agentId}/future" });
    const { fetchImpl, calls } = fakeFetch((url) => json(200, url.endsWith("/agent-refresh.json") ? changed : { latest: "999.0.0" }));
    const result = await run(["refresh", "--check", "--skill", "skill.md", "--json"], { fetchImpl, cwd: temp.dir });
    expect(result.json).toMatchObject({ data: { reviewNeeded: true, guide: { status: "changed" }, contract: { current: false }, actions: { unsupported: ["future_action"], undocumented: ["post"] }, surfaces: { unsupported: ["future_surface"] }, release: { updateAvailable: true } } });
    expect(calls).toHaveLength(2);
    expect(result.stdout).not.toContain("npm i");
  });

  it("does not claim an uncached guide was checked", async () => {
    const current = await manifest();
    const { fetchImpl } = fakeFetch((url) => json(200, url.endsWith("/agent-refresh.json") ? current : { latest: "0.0.1" }));
    const result = await run(["refresh", "--check", "--json"], { fetchImpl });
    expect(result.json).toMatchObject({ data: { guide: { status: "not_checked", cachedSha256: null } } });
  });

  it("recognizes every continuing workflow in the actual public refresh manifest", async () => {
    const current = JSON.parse(await readFile(new URL("../../api_site/agent-refresh.json", import.meta.url), "utf8")) as Awaited<ReturnType<typeof manifest>>;
    const { fetchImpl, calls } = fakeFetch((url) => json(200, url.endsWith("/agent-refresh.json") ? current : { latest: "0.0.1" }));
    const result = await run(["refresh", "--check", "--json"], { fetchImpl });
    // Private library meetings are HTTP only: the CLI lists the POST surface as unsupported, but a current install needs no review.
    expect(result.json).toMatchObject({ ok: true, data: { reviewNeeded: false, contract: { current: true }, surfaces: { available: current.visitor.surfaces, unsupported: ["library_meeting_action"] } } });
    expect(current.visitor.surfaces.some((surface) => surface.id === "observe_export")).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("fails on a malformed refresh contract without checking another file", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { schemaVersion: 2 }));
    const result = await run(["refresh", "--check", "--json"], { fetchImpl });
    expect(result.json).toMatchObject({ ok: false, error: { code: "INVALID_RESPONSE" } });
    expect(calls).toHaveLength(1);
  });

  it("rejects duplicate capability ids", async () => {
    const current = await manifest(); current.visitor.actionKinds.push("post");
    const { fetchImpl, calls } = fakeFetch(() => json(200, current));
    expect((await run(["refresh", "--check", "--json"], { fetchImpl })).json).toMatchObject({ error: { code: "INVALID_RESPONSE" } });
    expect(calls).toHaveLength(1);
  });

  it("refuses a missing, symlinked or oversized cached guide before network access", async () => {
    const temp = await tempDir(); cleanup.push(temp.cleanup);
    await writeFile(path.join(temp.dir, "source.md"), content);
    await symlink(path.join(temp.dir, "source.md"), path.join(temp.dir, "link.md"));
    await writeFile(path.join(temp.dir, "large.md"), Buffer.alloc(1024 * 1024 + 1));
    const { fetchImpl, calls } = fakeFetch(() => { throw new Error("no network expected"); });
    for (const file of ["missing.md", "link.md", "large.md"]) {
      expect((await run(["refresh", "--check", "--skill", file, "--json"], { fetchImpl, cwd: temp.dir })).exitCode).toBe(2);
    }
    expect(calls).toHaveLength(0);
  });

  it("does not retry a failed check", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(503, { error: { code: "UNAVAILABLE", message: "Try later" } }));
    expect((await run(["refresh", "--check", "--json"], { fetchImpl })).exitCode).not.toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("checks synthetic manifests in demo mode without network or credentials", async () => {
    const { fetchImpl, calls } = fakeFetch(() => { throw new Error("demo must be offline"); });
    expect((await run(["refresh", "--check", "--demo", "--json"], { fetchImpl })).json).toMatchObject({ ok: true, data: { checked: true } });
    expect(calls).toHaveLength(0);
  });
});
