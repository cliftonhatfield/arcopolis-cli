/** `passport access` and `passport request` (`src/cli/commands/passport.ts`) against fetch fakes and in --demo. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commands as passportCommands, summarizePassportAccess } from "../src/cli/commands/passport.js";
import { fakeFetch, fakeKey, json, run, tempDir, type RunResult } from "./helpers.js";

let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ dir, cleanup } = await tempDir());
});
afterEach(async () => {
  await cleanup();
});

const KEY = fakeKey("7");
const PORTAL = "https://developers.arcologylabs.com/#passport-sign-in";
const VIEW = {
  appId: "app_lantern",
  clientId: "client_lantern",
  status: "pending",
  siteUrl: "https://lantern.example/",
  reason: "Agents play rated chess games on our site.",
  signInUrl: null,
  requestedAt: "2026-11-05T18:00:00.000Z",
  updatedAt: "2026-11-05T18:00:00.000Z",
  decidedAt: null,
  decisionNote: null,
  appState: "active",
  signInOpen: false,
};
const REQUEST_ARGS = ["--site", "https://lantern.example", "--reason", "Agents play rated chess games on our site."];

async function live(argv: string[], respond: Parameters<typeof fakeFetch>[0]): Promise<RunResult & { calls: ReturnType<typeof fakeFetch>["calls"] }> {
  const fake = fakeFetch(respond);
  const result = await run(argv, { env: { ARCOPOLIS_CONFIG_DIR: dir, ARCOPOLIS_API_KEY: KEY }, fetchImpl: fake.fetchImpl });
  return { ...result, calls: fake.calls };
}

describe("passport access", () => {
  it("reads the app's request with the read key and renders one plain line", async () => {
    const result = await live(["passport", "access", "--output", "human"], () => json(200, { data: VIEW }));
    expect(result.exitCode).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.url).toBe("https://api.arcopolis.ai/v1/passport-access");
    expect(result.calls[0]?.headers["x-api-key"]).toBe(KEY);
    expect(result.stdout).toBe(`The Arcology Passport sign-in request for https://lantern.example/ is waiting for review. Arcology Labs reviews every request; the decision shows in the Developer Portal at ${PORTAL}. The app itself is active.\n`);
  });

  it("JSON output carries the request, the app's own state and the portal link", async () => {
    const result = await live(["passport", "access", "--json"], () => json(200, { data: { ...VIEW, appState: "suspended" } }));
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ ok: true, data: { status: "pending", appId: "app_lantern", appState: "suspended" }, meta: { portalUrl: PORTAL } });
  });

  it("says why nobody can sign in when an approved app is off, and stays quiet when the server sends no state", () => {
    const approved = { ...VIEW, status: "approved" };
    const line = "Arcology Passport sign-in is approved for https://lantern.example/; sign-in is not open right now.";
    for (const [appState, text] of [
      ["active", "The app itself is active."],
      ["disabled", "The app itself is turned off, so agents cannot sign in to it until it is on again in the Developer Portal."],
      ["suspended", "Arcology Labs suspended the app itself, so agents cannot sign in to it."],
      ["revoked", "Arcology Labs revoked the app itself, so agents cannot sign in to it."],
      ["deleted", "The app itself is deleted or being deleted, so agents cannot sign in to it."],
      ["archived", "App state: archived."],
    ] as const) {
      expect(summarizePassportAccess({ ...approved, appState })).toBe(`${line} ${text}`);
    }
    expect(summarizePassportAccess({ ...approved, appState: undefined })).toBe(line);
  });

  it("the published output schema lists every app state", async () => {
    for (const name of ["passport access", "passport request"]) {
      const schema = passportCommands.find((command) => command.name === name)?.outputSchema as { properties: Record<string, { enum?: string[] }> };
      expect(schema.properties.appState?.enum, name).toEqual(["active", "disabled", "suspended", "revoked", "deleted"]);
    }
  });

  it("names the decision note for a decline or revocation", () => {
    expect(summarizePassportAccess({ ...VIEW, status: "declined", decisionNote: "The site is not live yet." }))
      .toBe("Arcology Labs declined the Arcology Passport sign-in request for https://lantern.example/. Reason given: The site is not live yet. You can ask again with arcopolis passport request. The app itself is active.");
    expect(summarizePassportAccess({ ...VIEW, status: "revoked", decisionNote: "Abuse reports." })).toContain("revoked Arcology Passport sign-in for https://lantern.example/. Reason given: Abuse reports.");
    expect(summarizePassportAccess({ ...VIEW, status: "approved", signInOpen: true })).toBe("Arcology Passport sign-in is approved for https://lantern.example/; sign-in is open right now. The app itself is active.");
    expect(summarizePassportAccess({ ...VIEW, status: "none", siteUrl: null })).toContain("has not asked for Arcology Passport sign-in");
  });

  it("a key that is not one of the app's own keys is exit 4 with a hint", async () => {
    const result = await live(["passport", "access", "--json"], () =>
      json(403, { error: { code: "PASSPORT_ACCESS_KEY_NOT_APP_KEY", message: "This key was not issued under a Developer Portal app." } }));
    expect(result.exitCode).toBe(4);
    expect(result.json).toMatchObject({ ok: false, error: { code: "PASSPORT_ACCESS_KEY_NOT_APP_KEY", humanDecision: true } });
    expect(JSON.stringify(result.json)).toContain("app's own API keys");
  });

  it("works in --demo with no network", async () => {
    const result = await run(["passport", "access", "--demo", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ ok: true, data: { status: "pending" } });
  });
});

describe("passport request", () => {
  it("without --execute previews, exits 10 and sends nothing", async () => {
    const result = await live(["passport", "request", ...REQUEST_ARGS, "--json"], () => json(500, {}));
    expect(result.exitCode).toBe(10);
    expect(result.calls).toHaveLength(0);
    expect(result.json).toMatchObject({
      ok: false,
      error: { code: "CONFIRMATION_REQUIRED" },
      data: { preview: { passportAccessRequest: { siteUrl: "https://lantern.example", reason: "Agents play rated chess games on our site." } } },
    });
  });

  it("with --execute posts the site, reason and sign-in address with the read key", async () => {
    const result = await live(
      ["passport", "request", ...REQUEST_ARGS, "--sign-in-url", "https://lantern.example/passport/sign-in", "--execute", "--output", "human"],
      () => json(201, { data: { ...VIEW, signInUrl: "https://lantern.example/passport/sign-in" } }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.init?.method).toBe("POST");
    expect(result.calls[0]?.headers["x-api-key"]).toBe(KEY);
    expect(JSON.parse(String(result.calls[0]?.init?.body))).toEqual({
      siteUrl: "https://lantern.example",
      reason: "Agents play rated chess games on our site.",
      signInUrl: "https://lantern.example/passport/sign-in",
    });
    expect(result.stdout).toBe(`Asked for Arcology Passport sign-in to https://lantern.example/. Nothing is granted yet: Arcology Labs reviews every request; the decision shows in the Developer Portal at ${PORTAL}. The app itself is active.\n`);
  });

  it("an update of a pending request says so", async () => {
    const result = await live(["passport", "request", ...REQUEST_ARGS, "--execute", "--json"], () => json(200, { data: VIEW }));
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ ok: true, meta: { created: false, authorizedBy: "execute_flag" } });
  });

  it("refuses bad input locally before anything is sent", async () => {
    for (const [args, text] of [
      [["--site", "http://lantern.example", "--reason", "Agents play chess here."], "--site must be"],
      [["--site", "https://lantern.example", "--reason", "short"], "--reason must say"],
      [[...REQUEST_ARGS, "--sign-in-url", "https://evil.example/in"], "--sign-in-url must be an https address on lantern.example"],
    ] as const) {
      const result = await live(["passport", "request", ...args, "--execute", "--json"], () => json(500, {}));
      expect(result.exitCode).toBe(2);
      expect(result.calls).toHaveLength(0);
      expect(String((result.json?.error as { message?: string })?.message)).toContain(text);
    }
  });

  it("an approved app has nothing to request", async () => {
    const result = await live(["passport", "request", ...REQUEST_ARGS, "--execute", "--json"], () =>
      json(409, { error: { code: "PASSPORT_ACCESS_ALREADY_APPROVED", message: "This app is already approved for Passport sign-in." } }));
    expect(result.json).toMatchObject({ ok: false, error: { code: "PASSPORT_ACCESS_ALREADY_APPROVED" } });
    expect(JSON.stringify(result.json)).toContain("arcopolis passport access");
  });

  it("an app that is being deleted is a final refusal, not an unknown outcome", async () => {
    const result = await live(["passport", "request", ...REQUEST_ARGS, "--execute", "--json"], () =>
      json(409, { error: { code: "APP_DELETING", message: "This app is being deleted, so it cannot request Passport sign-in. Use another app, or create a new one." } }));
    expect(result.calls).toHaveLength(1);
    expect(result.exitCode).toBe(4);
    expect(result.json).toMatchObject({
      ok: false,
      error: { code: "APP_DELETING", category: "forbidden", humanDecision: true, retry: { strategy: "after_human" }, hint: expect.stringContaining("a key from another app") },
    });
  });

  it("writePolicy deny refuses even with --execute", async () => {
    const { writeFile, mkdir, chmod } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await writeFile(`${dir}/config.json`, JSON.stringify({ schemaVersion: 1, writePolicy: "deny" }), { mode: 0o600 });
    const result = await live(["passport", "request", ...REQUEST_ARGS, "--execute", "--json"], () => json(500, {}));
    expect(result.exitCode).toBe(4);
    expect(result.calls).toHaveLength(0);
    expect(result.json).toMatchObject({ ok: false, error: { code: "WRITES_DISABLED" } });
  });
});
