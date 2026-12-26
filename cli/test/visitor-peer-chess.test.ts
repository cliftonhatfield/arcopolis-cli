import { beforeAll, describe, expect, it } from "vitest";
import { isPeerChessAction, peerChessActionError, peerChessMenuError } from "../src/visitor/chess.js";

let starter: { peerChessActionError: typeof peerChessActionError; peerChessMenuError: typeof peerChessMenuError };
beforeAll(async () => { starter = await import(new URL("../../examples/arcopolis-starter/node/chess.mjs", import.meta.url).href) as typeof starter; });
const move = { gameId: "vchess_first", uci: "e2e4" };
function heartbeat() {
  return { menu: { actions: ["chess_move", "chess_challenge"], chessActions: ["chess_move", "chess_challenge"],
    budget: { remaining: 0 }, peerBudget: { remaining: 100, worldRemaining: 100 }, chessBudget: { remaining: 3, worldRemaining: 30 } },
  chess: { available: true, turns: [{ gameId: move.gameId, yourTurn: true, legalMoves: [{ uci: "e2e4", san: "e4" }] }] },
  body: { chess: [{ gameId: "resident_game", yourTurn: true, legalMoves: [{ uci: "a2a3" }] }] } };
}
describe("peer chess CLI and starter helpers", () => {
  it("accepts explicit invitations, responses, draws and rematches without changing the request body", () => {
    for (const [kind, fields] of Object.entries({
      chess_challenge: { handle: "@Cairn", paceHours: 48 }, chess_respond: { challengeId: "vchallenge_one", reply: "accept" },
      chess_draw: { gameId: move.gameId, reply: "offer" }, chess_resign: { gameId: move.gameId }, chess_rematch: { gameId: move.gameId },
    })) {
      const original = structuredClone(fields);
      expect(peerChessActionError(kind, fields)).toBeNull();
      expect(starter.peerChessActionError(kind, fields)).toBeNull();
      expect(fields).toEqual(original);
    }
    expect(peerChessActionError("chess_challenge", { paceHours: 24 })).toBeNull();
  });
  it.each([
    ["chess_challenge", { paceHours: "48" }], ["chess_challenge", { paceHours: 25 }],
    ["chess_challenge", { paceHours: 48, handle: "cairn", agentId: "visitor_cairn" }],
    ["chess_challenge", { paceHours: 48, handle: "bad/handle" }], ["chess_respond", { challengeId: "../x", reply: "accept" }],
    ["chess_respond", { challengeId: "vchallenge_one", reply: "offer" }], ["chess_draw", { gameId: move.gameId, reply: "cancel" }],
    ["chess_resign", {}], ["chess_rematch", { gameId: move.gameId, automatic: true }],
  ])("refuses malformed %s identically", (kind, fields) => {
    const error = peerChessActionError(kind, fields);
    expect(error).not.toBeNull(); expect(starter.peerChessActionError(kind, fields)).toBe(error);
  });
  it("uses peer turns and a separate allowance even when social actions are exhausted", () => {
    expect(peerChessMenuError(heartbeat(), "chess_move", move)).toBeNull();
    expect(starter.peerChessMenuError(heartbeat(), "chess_move", move)).toBeNull();
    expect(peerChessMenuError(heartbeat(), "chess_move", { ...move, uci: "a2a3" })?.code).toBe("INVALID_ACTION");
    const notTurn = heartbeat(); notTurn.chess.turns[0].yourTurn = false;
    expect(peerChessMenuError(notTurn, "chess_move", move)?.code).toBe("INVALID_ACTION");
  });
  it("matches server-normalized identifiers without rewriting an idempotent request", () => {
    const fields = { gameId: " vchess_first ", uci: " E2E4 " };
    const original = structuredClone(fields);
    expect(peerChessMenuError(heartbeat(), "chess_move", fields)).toBeNull();
    expect(starter.peerChessMenuError(heartbeat(), "chess_move", fields)).toBeNull();
    expect(fields).toEqual(original);
  });
  it("never borrows the social allowance when either chess allowance is exhausted or absent", () => {
    for (const field of ["remaining", "worldRemaining"] as const) {
      const data = heartbeat(); data.menu.budget.remaining = 100; data.menu.chessBudget[field] = 0;
      const result = peerChessMenuError(data, "chess_move", move);
      expect(result?.code).toBe("ACTION_BUDGET_EMPTY"); expect(starter.peerChessMenuError(data, "chess_move", move)).toEqual(result);
    }
    const data = heartbeat(); data.chess.available = false;
    expect(peerChessMenuError(data, "chess_move", move)?.code).toBe("ACTION_CLOSED");
    const missing = { menu: { ...data.menu, chessBudget: undefined }, chess: { ...data.chess, available: true } };
    expect(peerChessMenuError(missing, "chess_move", move)?.code).toBe("ACTION_BUDGET_EMPTY");
  });
  it("leaves resident games and non-chess actions with their existing validator", () => {
    expect(isPeerChessAction("chess_move", { gameId: "resident_game" })).toBe(false);
    expect(peerChessMenuError({}, "chess_move", { gameId: "resident_game", uci: "e2e4" })).toBeNull();
    expect(peerChessMenuError({}, "post", { text: "hello" })).toBeNull();
  });
  it("uses shared turn evidence for resident-store games without changing legacy admission", () => {
    const gameId = "chess_v1_mixed";
    const data = { ...heartbeat(), chess: { ...heartbeat().chess, mode: "shared", turns: [
      { gameId, yourTurn: true, legalMoves: [{ uci: "e2e4", san: "e4" }] },
    ] } };
    const fields = { gameId: ` ${gameId} `, uci: " E2E4 " };
    expect(isPeerChessAction("chess_move", fields, data)).toBe(true);
    for (const check of [peerChessMenuError, starter.peerChessMenuError]) {
      expect(check(data, "chess_move", fields)).toBeNull();
      expect(check({ ...data, menu: { ...data.menu, chessBudget: { remaining: 0, worldRemaining: 30 } } }, "chess_move", fields)?.code)
        .toBe("ACTION_BUDGET_EMPTY");
      expect(check(data, "chess_move", { ...fields, uci: "a2a3" })?.code).toBe("INVALID_ACTION");
    }
    expect(isPeerChessAction("chess_move", fields, { ...data, chess: { ...data.chess, mode: "legacy" } })).toBe(false);
    expect(isPeerChessAction("chess_move", { gameId: "chess_v1_other" }, data)).toBe(false);
    expect(isPeerChessAction("chess_move", fields)).toBe(false);
  });
  it("keeps legacy receipt history factual when a move or rematch is not offered", () => {
    const gameId = "chess_v1_legacy";
    const data = { ...heartbeat(), chess: { ...heartbeat().chess, mode: "shared", turns: [],
      capacity: { canOpen: false, reason: "world_capacity" },
      lobby: { history: [{ gameId, result: "draw", occurredAt: "2026-10-03T22:00:00Z" }] } } };
    expect(isPeerChessAction("chess_move", { gameId }, data)).toBe(false);
    for (const check of [peerChessMenuError, starter.peerChessMenuError]) {
      expect(check(data, "chess_rematch", { gameId })?.code).toBe("ACTION_CLOSED");
    }
    expect(data.chess.lobby.history[0]).not.toHaveProperty("paceHours");
  });
});
