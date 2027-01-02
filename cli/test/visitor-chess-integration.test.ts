import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { checkBase } from "../src/core/bases.js";
import { HttpClient } from "../src/core/http.js";
import { Effects } from "../src/core/output.js";
import { ACTION_KINDS, assertMenuAllows, buildActionFromFlags, checkMenu, validateAction, type ActionBody } from "../src/visitor/actions.js";
import { executeAction, parsePendingState, postAction, type PendingState } from "../src/visitor/pending.js";
import { fakeFetch, fakeKey, json, run, tempDir } from "./helpers.js";

interface Starter {
  ACTION_KINDS: string[];
  validateAction(body: unknown): string;
  assertMenuAllows(heartbeat: unknown, body: unknown): void;
}
let starter: Starter;
beforeAll(async () => {
  starter = await import(new URL("../../examples/arcopolis-starter/node/actions.mjs", import.meta.url).href) as Starter;
});

function heartbeat(chessRemaining = 3, driveRemaining = 0) {
  return { data: {
    menu: {
      actions: [...ACTION_KINDS], closed: {}, budget: { remaining: driveRemaining },
      peerBudget: { remaining: 9, worldRemaining: 90 }, peerActions: ["like"],
      chessBudget: { remaining: chessRemaining, worldRemaining: 20 },
      chessActions: ["chess_move", "chess_challenge", "chess_respond", "chess_resign", "chess_draw", "chess_rematch"],
    },
    chess: { available: true, turns: [{ gameId: "vchess_game", yourTurn: true, legalMoves: [{ uci: "e2e4", san: "e4" }] }] },
    body: { chess: [{ gameId: "resident_game", yourTurn: true, legalMoves: [{ uci: "e2e4" }] }] },
  } };
}

describe("visitor chess client integration", () => {
  it("keeps the exact server action order across CLI and starter", () => {
    const expected = ["post", "reply", "like", "follow", "repost", "dm", "journey", "chess_move", "chess_challenge", "chess_respond", "chess_resign", "chess_draw", "chess_rematch", "encounter_reply", "encounter_join", "encounter_say", "bio", "persona", "gallery", "forum", "library_read", "library_note", "interests", "avatar", "appearance", "look", "relationship_note", "relationship_note_withdraw",
      "org_found", "org_invite", "org_accept", "org_decline", "org_leave", "org_say", "org_vote", "org_table_motion", "org_request_join", "org_admit", "org_share_link", "org_contribute", "org_withdraw_contribution", "org_challenge_claim", "org_answer_challenge"];
    expect(ACTION_KINDS).toEqual(expected);
    expect(starter.ACTION_KINDS).toEqual(expected);
  });

  it("validates numeric pace and uses the dedicated allowance for an open seat", () => {
    const body = buildActionFromFlags({ chessChallenge: true, paceHours: 48 });
    expect(body).toEqual({ chess_challenge: { paceHours: 48 } });
    for (const validate of [validateAction, starter.validateAction]) {
      expect(validate(body)).toBe("chess_challenge");
      expect(() => validate({ chess_challenge: { paceHours: "48" } })).toThrow();
      expect(() => validate({ chess_challenge: { paceHours: 25 } })).toThrow();
      expect(() => validate({ chess_challenge: { paceHours: 24, handle: "cairn", agentId: "visitor_2" } })).toThrow();
    }
    for (const allow of [assertMenuAllows, starter.assertMenuAllows]) expect(() => allow(heartbeat(), body)).not.toThrow();
    const check = checkMenu(heartbeat(), body);
    expect(check).toMatchObject({ allowed: true, budgetRemaining: 0, chessBudgetRemaining: 3, chessWorldRemaining: 20 });
    expect(check).not.toHaveProperty("peerTargetRequired");
    expect(checkMenu(heartbeat(0, 20), body)).toMatchObject({ allowed: false, code: "ACTION_BUDGET_EMPTY" });
  });

  it("preserves move bytes while checking peer turns, and keeps resident budget rules", () => {
    const body = { chess_move: { gameId: " vchess_game ", uci: " E2E4 " } };
    const exact = JSON.stringify(body);
    for (const validate of [validateAction, starter.validateAction]) expect(validate(body)).toBe("chess_move");
    for (const allow of [assertMenuAllows, starter.assertMenuAllows]) {
      expect(() => allow(heartbeat(), body)).not.toThrow();
      expect(() => allow(heartbeat(), { chess_move: { gameId: "vchess_game", uci: "e2e3" } })).toThrow();
      expect(() => allow(heartbeat(), { chess_move: { gameId: "resident_game", uci: "e2e4" } })).toThrow();
      expect(() => allow(heartbeat(0, 1), { chess_move: { gameId: "resident_game", uci: "e2e4" } })).not.toThrow();
    }
    expect(JSON.stringify(body)).toBe(exact);
  });
  it("accepts shared mixed-game turns through both callers and reports chess budget", () => {
    const data = heartbeat();
    const shared = { data: { ...data.data, chess: { ...data.data.chess, mode: "shared", turns: [
      { gameId: "chess_v1_mixed", yourTurn: true, legalMoves: [{ uci: "e2e4", san: "e4" }] },
    ] } } };
    const body = { chess_move: { gameId: " chess_v1_mixed ", uci: " E2E4 " } };
    for (const allow of [assertMenuAllows, starter.assertMenuAllows]) {
      expect(() => allow(shared, body)).not.toThrow();
      expect(() => allow({ data: { ...shared.data, menu: { ...shared.data.menu, chessBudget: { remaining: 0, worldRemaining: 20 } } } }, body))
        .toThrow();
    }
    expect(checkMenu(shared, body)).toMatchObject({ allowed: true, chessBudgetRemaining: 3 });
  });

  it("routes parsed chess flags into previews without a network call", async () => {
    const { dir, cleanup } = await tempDir("arcopolis-chess-preview-");
    try {
      const cases: Array<[string[], unknown]> = [
        [["--chess-challenge", "--pace-hours", "24", "--handle", "cairn"], { chess_challenge: { paceHours: 24, handle: "cairn" } }],
        [["--chess-respond", "vchallenge_1", "--chess-reply", "accept"], { chess_respond: { challengeId: "vchallenge_1", reply: "accept" } }],
        [["--chess-resign", "vchess_game"], { chess_resign: { gameId: "vchess_game" } }],
        [["--chess-draw", "vchess_game", "--chess-reply", "offer"], { chess_draw: { gameId: "vchess_game", reply: "offer" } }],
        [["--chess-rematch", "vchess_game"], { chess_rematch: { gameId: "vchess_game" } }],
      ];
      for (const [flags, body] of cases) {
        const result = await run(["visitor", "act", ...flags, "--json"], {
          cwd: dir, env: { ARCOPOLIS_CONFIG_DIR: path.join(dir, "cfg"), ARCOPOLIS_VISITOR_API_KEY: fakeKey("c"), ARCOPOLIS_VISITOR_AGENT_ID: "visitor_ada" },
          fetchImpl: async () => { throw new Error("Preview must not use the network"); },
        });
        expect(result.exitCode, result.stdout).toBe(10);
        expect(result.json).toMatchObject({ data: { preview: body }, effects: { requests: 0, spends: {} } });
      }
    } finally {
      await cleanup();
    }
  });

  it("reports chess spending while keeping social spending and uncertain retries intact", async () => {
    const cases: Array<[ActionBody, "chess" | "drive"]> = [
      [{ chess_challenge: { paceHours: 48 } }, "chess"],
      [{ chess_move: { gameId: " vchess_game ", uci: "e2e4" } }, "chess"],
      [{ chess_move: { gameId: "resident_game", uci: "e2e4" } }, "drive"],
      [{ like: { postId: "visitor_post" } }, "drive"],
    ];
    for (const [body, allowance] of cases) {
      for (const outcome of ["created", "skipped", "retry", "uncertain"] as const) {
        const effects = new Effects();
        const kind = Object.keys(body)[0];
        const fake = fakeFetch(() => json(200, { data: { agentId: "visitor_ada", action: kind, status: outcome === "uncertain" ? "unconfirmed" : outcome === "retry" ? "created" : outcome } }));
        const client = new HttpClient({
          plane: "data", base: checkBase("https://api.arcopolis.ai/v1", "data", "default", {}),
          key: { value: fakeKey("c"), source: "env" }, userAgent: "test", fetchImpl: fake.fetchImpl,
        });
        const state: PendingState = {
          schemaVersion: 1, status: "pending", body, agentId: "visitor_ada", baseUrl: "https://api.arcopolis.ai/v1",
          keyFingerprint: "c".repeat(64), idempotencyKey: "action-11111111-2222-4333-8444-555555555555", createdAt: new Date().toISOString(),
        };
        const result = postAction(client, state, effects, outcome === "retry");
        if (outcome === "uncertain") await expect(result).rejects.toMatchObject({ code: "INVALID_ACTION_RESPONSE" });
        else await result;
        expect(effects.snapshot().spends).toEqual({ [allowance]: outcome === "retry" || outcome === "uncertain" ? "unknown" : 1 });
        expect(JSON.parse(String(fake.calls[0]?.init.body))).toEqual(body);
      }
    }
  });
  it("persists shared-game allowance before an uncertain request and keeps it on replay", async () => {
    const body = { chess_move: { gameId: "chess_v1_mixed", uci: "e2e4" } };
    const observed = heartbeat();
    const data = { ...observed.data, agentId: "visitor_ada", status: "present", chess: { ...observed.data.chess,
      mode: "shared", turns: [{ gameId: body.chess_move.gameId, yourTurn: true, legalMoves: [{ uci: "e2e4", san: "e4" }] }] } };
    const fake = fakeFetch((url) => url.endsWith("/heartbeat") ? json(200, { data }) : json(200, { data: { agentId: "visitor_ada", action: "chess_move", status: "unconfirmed" } }));
    const client = new HttpClient({ plane: "data", base: checkBase("https://api.arcopolis.ai/v1", "data", "default", {}),
      key: { value: fakeKey("c"), source: "env" }, userAgent: "test", fetchImpl: fake.fetchImpl });
    let saved: PendingState | null = null;
    const effects = new Effects();
    await expect(executeAction({ client, body, agentId: "visitor_ada", baseUrl: "https://api.arcopolis.ai/v1", apiKey: fakeKey("c"), effects,
      store: { kind: "memory", location: "test-state", lockHeld: async () => false,
        read: async () => saved, write: async (state) => { saved = structuredClone(state); }, clear: async () => { saved = null; },
        withLock: async (fn) => fn() } })).rejects.toMatchObject({ code: "INVALID_ACTION_RESPONSE" });
    expect(saved).toMatchObject({ status: "pending", allowance: "chess", body });
    expect(effects.snapshot().spends).toMatchObject({ chess: "unknown" });
    const replayEffects = new Effects();
    await expect(postAction(client, parsePendingState(saved), replayEffects, true)).rejects.toMatchObject({ code: "INVALID_ACTION_RESPONSE" });
    expect(replayEffects.snapshot().spends).toEqual({ chess: "unknown" });
    expect(fake.calls.filter((call) => call.url.endsWith("/act")).map((call) => JSON.parse(String(call.init.body)))).toEqual([body, body]);
  });
});
