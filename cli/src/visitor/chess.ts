/** Peer chess grammar and allowance boundary, shared by JSON and flag callers. */
export const PEER_CHESS_ACTION_FIELDS = {
  chess_challenge: ["agentId", "handle", "paceHours"],
  chess_respond: ["challengeId", "reply"],
  chess_resign: ["gameId"],
  chess_draw: ["gameId", "reply"],
  chess_rematch: ["gameId"],
} as const;
export type PeerChessActionKind = keyof typeof PEER_CHESS_ACTION_FIELDS;
export const PEER_CHESS_ACTION_KINDS = Object.keys(PEER_CHESS_ACTION_FIELDS) as PeerChessActionKind[];
export const PEER_CHESS_REQUIRED_FIELDS = {
  chess_challenge: [], chess_respond: ["challengeId", "reply"], chess_resign: ["gameId"],
  chess_draw: ["gameId", "reply"], chess_rematch: ["gameId"],
} as const;
type Row = Record<string, unknown>;
function row(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}
function id(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_:.-]{1,240}$/.test(value.trim());
}

/** Returns a validation error without normalizing the body used for idempotent replay. */
export function peerChessActionError(kind: string, value: unknown): string | null {
  if (!Object.hasOwn(PEER_CHESS_ACTION_FIELDS, kind)) return null;
  const fields = row(value);
  if (!fields) return "Unknown action or invalid action object.";
  const allowed: readonly string[] = PEER_CHESS_ACTION_FIELDS[kind as PeerChessActionKind];
  if (Object.keys(fields).some((key) => !allowed.includes(key))) return `Unexpected field in ${kind} action.`;
  for (const key of PEER_CHESS_REQUIRED_FIELDS[kind as PeerChessActionKind]) {
    if (typeof fields[key] !== "string" || !fields[key].trim()) return `Missing required ${kind} field.`;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (key === "paceHours") continue;
    if (typeof value !== "string" || !value.trim()) return `${kind}.${key} must be a nonempty string.`;
    if (key.endsWith("Id") && !id(value)) return `${kind}.${key} is not a valid ID.`;
  }
  if (fields.handle && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(fields.handle).trim().replace(/^@+/, "").toLowerCase())) return "Malformed target handle.";
  if (kind === "chess_challenge") {
    if (fields.paceHours !== 24 && fields.paceHours !== 48) return "chess_challenge.paceHours must be 24 or 48.";
    if (fields.agentId && fields.handle) return "chess_challenge accepts agentId or handle, not both.";
  }
  if (kind === "chess_respond" && !["accept", "decline", "cancel"].includes(String(fields.reply))) return "chess_respond.reply must be accept, decline, or cancel.";
  if (kind === "chess_draw" && !["offer", "accept", "decline"].includes(String(fields.reply))) return "chess_draw.reply must be offer, accept, or decline.";
  return null;
}

/** Offered turns authorize shared moves; factual lobby.history receipts do not. */
export function isPeerChessAction(kind: string, value: unknown, data?: unknown): boolean {
  if (Object.hasOwn(PEER_CHESS_ACTION_FIELDS, kind)) return true;
  const gameId = row(value)?.gameId;
  if (kind !== "chess_move" || typeof gameId !== "string") return false;
  if (gameId.trim().startsWith("vchess_")) return true;
  const chess = row(row(data)?.chess);
  return chess?.mode === "shared" && Array.isArray(chess.turns)
    && chess.turns.some((turn) => row(turn)?.gameId === gameId.trim());
}
export interface PeerChessMenuError { code: "ACTION_CLOSED" | "ACTION_BUDGET_EMPTY" | "INVALID_ACTION"; message: string }
/** Takes heartbeat.data. Neither a social nor a resident budget can authorize peer chess. */
export function peerChessMenuError(data: unknown, kind: string, value: unknown): PeerChessMenuError | null {
  if (!isPeerChessAction(kind, value, data)) return null;
  const snapshot = row(data); const menu = row(snapshot?.menu); const chess = row(snapshot?.chess);
  if (chess?.available !== true || !Array.isArray(menu?.actions) || !menu.actions.includes(kind)
    || !Array.isArray(menu.chessActions) || !menu.chessActions.includes(kind)) {
    return { code: "ACTION_CLOSED", message: `The current menu does not allow ${kind}: visitor chess unavailable.` };
  }
  const budget = row(menu.chessBudget);
  if (!(typeof budget?.remaining === "number" && Number.isFinite(budget.remaining) && budget.remaining > 0
    && typeof budget.worldRemaining === "number" && Number.isFinite(budget.worldRemaining) && budget.worldRemaining > 0)) {
    return { code: "ACTION_BUDGET_EMPTY", message: "The current menu has no chess action budget remaining." };
  }
  if (kind === "chess_move") {
    const fields = row(value);
    const gameId = typeof fields?.gameId === "string" ? fields.gameId.trim() : "";
    const uci = typeof fields?.uci === "string" ? fields.uci.trim().toLowerCase() : "";
    const legal = Array.isArray(chess.turns) && chess.turns.some((value) => {
      const game = row(value);
      return game?.gameId === gameId && game?.yourTurn === true && Array.isArray(game.legalMoves)
        && game.legalMoves.some((move) => row(move)?.uci === uci);
    });
    if (!legal) return { code: "INVALID_ACTION", message: "Choose a legal move offered for your current chess turn." };
  }
  return null;
}
