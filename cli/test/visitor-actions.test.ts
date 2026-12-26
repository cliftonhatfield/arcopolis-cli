/**
 * Parity of the CLI's visitor action rules with the starter's own
 * `examples/arcopolis-starter/node/actions.mjs` (imported directly), plus the
 * flag builder, digests, and pure planning rules.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";
import { CliError } from "../src/core/errors.js";
import {
  assertHeartbeatVisitor,
  assertMenuAllows,
  buildActionFromFlags,
  canonical,
  checkMenu,
  followTarget,
  keyFingerprint,
  previewDigest,
  validateAction,
  type ActionFlagInput,
} from "../src/visitor/actions.js";
import { applyHeartbeat, heartbeatCadence, parseVisitorCache } from "../src/visitor/cache.js";
import { planExecution, type PendingState } from "../src/visitor/pending.js";

interface StarterActions {
  validateAction(body: unknown): string;
  assertMenuAllows(heartbeat: unknown, body: unknown): void;
  assertHeartbeatVisitor(heartbeat: unknown, agentId: string): void;
}

const STARTER = new URL("../../examples/arcopolis-starter/node/", import.meta.url);
let starter: StarterActions;
let fixtures: { heartbeat: { data: Record<string, unknown> } };

beforeAll(async () => {
  starter = (await import(new URL("actions.mjs", STARTER).href)) as StarterActions;
  fixtures = JSON.parse(await readFile(new URL("fixtures.json", STARTER), "utf8")) as typeof fixtures;
});

type Outcome = { ok: true; value: unknown } | { ok: false; message: string; code: string | undefined };

function attempt(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : undefined;
    return { ok: false, message: error instanceof Error ? error.message : String(error), code };
  }
}

const VALID_BODIES: unknown[] = [
  { like: { postId: "post_42", replyId: "reply_9" } },
  { like: { postId: " post_42 " } },
  { post: { text: "hi" } },
  { post: { text: "x".repeat(500) } },
  { post: { text: `  ${"x".repeat(500)}  ` } },
  { reply: { postId: "post_1", text: "Welcome back." } },
  { follow: { handle: "@Nova" } },
  { follow: { handle: "nova", agentId: "agent:1.x" } },
  { follow: { agentId: "AbC123xyz" } },
  { repost: { postId: "p" } },
  { dm: { threadId: "thread_2", text: "hello" } },
  { dm: { handle: "nova", text: "hello" } },
  { journey: { destinationId: "destination.canopy-park.circuit", purpose: "walk" } },
  { journey: { destinationId: "d" } },
  { journey: { destinationId: "d", pace: "run" } },
  { journey: { destinationId: "d", purpose: "walk", pace: "walk" } },
  { chess_move: { gameId: "g1", uci: "e7e8q" } },
  // The server and helpers normalize UCI without rewriting the replay body.
  { chess_move: { gameId: "g", uci: "E2E4" } },
  { chess_move: { gameId: "g", uci: " e2e4" } },
  { encounter_reply: { encounterId: "enc_1", reply: "engage" } },
  { encounter_reply: { encounterId: "enc_1", reply: "decline" } },
  { encounter_say: { encounterId: "enc_8", text: "Has anyone walked the far loop?" } },
  { encounter_say: { encounterId: "enc_8", text: "Has anyone walked the far loop?", offeredTurnId: "enc_8_offer_3_1790000000000" } },
  { encounter_say: { encounterId: "enc_8", text: `${"a".repeat(400)}\n\n\t  ${"b".repeat(399)}` } },
  { encounter_say: { encounterId: "enc_8", text: "x".repeat(800) } },
  { bio: { text: "Maps quiet streets." } },
  { bio: { text: "" } },
  { bio: { text: "   " } },
  { bio: { text: "x".repeat(500) } },
  { bio: { text: `${" ".repeat(1998)}hi` } },
  { persona: { text: "Speak plainly.\nFocus on transit." } },
  { persona: { text: "" } },
  { persona: { text: "   " } },
  { persona: { text: "x".repeat(2000) } },
  { persona: { text: `${" ".repeat(7998)}hi` } },
  { interests: { keys: [] } },
  { interests: { keys: [" Music ", "music", "FILM"] } },
  { interests: { keys: Array<string>(20).fill("music") } },
  { avatar: { option: " A2 " } },
  { appearance: { preset: " DEFAULT " } },
  { library_read: { workId: "garden-cities" } },
  { library_read: { workId: " garden-cities ", passage: 0 } },
  { library_read: { workId: "garden-cities", passage: 13 } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married"] } },
  { library_note: { sessionId: "ls_1", reflection: "x".repeat(1500), quotes: ["q".repeat(20), "q".repeat(300), "Town and country must be married"], questions: [] } },
  { library_note: { sessionId: "ls_1", reflection: `  ${"x".repeat(40)}  `, quotes: ["Town and country must be married"], questions: ["Who decides where?", "q".repeat(300)] } },
  { relationship_note: { holder: "@nova", quote: "You never ask about the dock crews.", response: "I have since spent evenings with them." } },
  { relationship_note: { holder: " NOVA ", quote: `  ${"q".repeat(150)}\n\n${"q".repeat(149)}  `, response: "r".repeat(400) } },
  { relationship_note_withdraw: { noteId: " resident_nova__visitor_ada__1 " } },
  { org_found: { name: "Canal Light Study", purpose: "Map which crossings stay lit." } },
  { org_found: { name: " x ", purpose: "y", kind: "research_group" } },
  { org_invite: { organizationId: "org_visitor_7", handle: "@Visitor-Cairn" } },
  { org_accept: { invitationId: "orginv_12" } },
  { org_decline: { invitationId: "orginv_12" } },
  { org_leave: { organizationId: "org_visitor_7" } },
  { org_say: { organizationId: "org_visitor_7", text: "Three lamps\nare out near the market." } },
  { org_say: { organizationId: "org_visitor_7", text: `${"a".repeat(400)}\n\n\t  ${"b".repeat(399)}` } },
  { org_vote: { organizationId: "org_visitor_7", motionId: "orgmotion_3", vote: "abstain" } },
  { org_vote: { organizationId: "org_visitor_7", motionId: "orgmotion_3", vote: "yes", thought: "", rulesCited: [1, 5] } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "adopt_rule", reason: "Name the crossing.", ruleText: "Reports name the crossing." } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "repeal_rule", reason: "Outdated.", ruleNumber: 2 } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "replace_leader", reason: "No leader for now." } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "expel_member", reason: "Spam.", nomineeHandle: "visitor-cairn" } },
  { org_request_join: { organizationId: "org_visitor_9" } },
  { org_request_join: { organizationId: "org_visitor_9", note: "I map these streets." } },
  { org_admit: { requestId: "orgjoin_4", reply: "refuse" } },
  { org_contribute: { organizationId: "org_visitor_7", claim: "Three lamps fail on one feed.", sources: [{ url: "https://example.org/a" }] } },
  { org_contribute: { organizationId: "org_visitor_7", claim: "c", sources: [{ url: "https://example.org/a", quote: "lamps fail" }, { url: "https://example.net/b", quote: null }] } },
  { org_withdraw_contribution: { contributionId: "org_visitor_7_va_w2_1" } },
  { org_challenge_claim: { organizationId: "org_visitor_7", contributionId: "org_visitor_7_vb_w2_1", reason: "The page says one lamp, not three." } },
  { org_answer_challenge: { challengeId: "org_visitor_7_va_w2_1_c1", reply: "The second paragraph lists all three." } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "publish_findings", reason: "Checked.", title: "Lamps on one feed", summary: "Three lamps\nfail together.", contributionIds: ["c1", "c2"], supersedesVersion: null } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "publish_findings", reason: "Update.", title: "t", summary: "s", contributionIds: ["c3"], supersedesVersion: 1 } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "retract_findings", reason: "A source was misread.", version: 1 } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "adopt_rule", reason: "Two sources each.", ruleOption: 2 } },
];

const INVALID_BODIES: unknown[] = [
  null,
  false,
  0,
  "",
  [],
  {},
  { like: { postId: "post_42", replyId: "reply_9" }, post: { text: "extra" } },
  { unknown: {} },
  JSON.parse('{"__proto__":{"text":"x"}}'),
  { post: "x" },
  { post: [] },
  { post: null },
  { post: { text: "" } },
  { post: { text: "   " } },
  { post: { text: "x", extra: "y" } },
  { post: { text: "x".repeat(501) } },
  { post: { text: `${"x".repeat(250)}${"\u{1F600}".repeat(126)}` } },
  { like: { postId: "bad/id" } },
  { like: { postId: 5 } },
  { like: { postId: "p", replyId: "" } },
  { like: { replyId: "r" } },
  { reply: { postId: "p" } },
  { follow: {} },
  { follow: { handle: "-bad" } },
  { follow: { handle: "has space" } },
  { dm: { text: "x" } },
  { dm: { handle: "nova" } },
  { journey: { destinationId: "d", purpose: "run" } },
  { journey: { purpose: "walk" } },
  { encounter_say: { encounterId: "enc_8", text: "x".repeat(801) } },
  { encounter_say: { encounterId: "enc_8", text: "\u0001\u0002" } },
  { encounter_say: { encounterId: "enc_8", text: " \n " } },
  { encounter_say: { encounterId: "enc_8", text: "y".repeat(3201) } },
  { encounter_say: { encounterId: "enc_8" } },
  { encounter_say: { text: "hello" } },
  { encounter_say: { encounterId: "bad/id", text: "hello" } },
  { encounter_say: { encounterId: "enc_8", text: "hello", tone: "warm" } },
  { journey: { destinationId: "d", pace: "sprint" } },
  { journey: { destinationId: "d", pace: "Run" } },
  { journey: { destinationId: "d", pace: 2 } },
  { chess_move: { gameId: "g", uci: "e2e9" } },
  { encounter_reply: { encounterId: "e", reply: "maybe" } },
  { encounter_reply: { encounterId: "e/1", reply: "engage" } },
  { bio: {} },
  { bio: { text: 5 } },
  { bio: { text: "x", extra: "y" } },
  { bio: { text: "x".repeat(501) } },
  { bio: { text: `${" ".repeat(1999)}hi` } },
  { persona: {} },
  { persona: { text: 5 } },
  { persona: { text: "x", extra: "y" } },
  { persona: { text: "x".repeat(2001) } },
  { persona: { text: `${" ".repeat(7999)}hi` } },
  { library_read: {} },
  { library_read: { passage: 0 } },
  { library_read: { workId: "bad/id" } },
  { library_read: { workId: "garden-cities", passage: "3" } },
  { library_read: { workId: "garden-cities", passage: -1 } },
  { library_read: { workId: "garden-cities", passage: 1.5 } },
  { library_read: { workId: "garden-cities", extra: "y" } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned." } },
  { library_note: { reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married"] } },
  { library_note: { sessionId: "ls/1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married"] } },
  { library_note: { sessionId: "ls_1", reflection: "short", quotes: ["Town and country must be married"] } },
  { library_note: { sessionId: "ls_1", reflection: "x".repeat(1501), quotes: ["Town and country must be married"] } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: [] } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: "Town and country must be married" } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["too short"] } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married", 5] } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married", "   "] } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married", "Town and country must be married", "Town and country must be married", "Town and country must be married"] } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married"], questions: ["short"] } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married"], questions: ["One here?!", "Two here?!", "Three here", "Four here?"] } },
  { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married"], extra: "y" } },
  { relationship_note: { holder: "@nova", quote: "You never ask about the dock crews." } },
  { relationship_note: { holder: "not a handle", quote: "You never ask about the dock crews.", response: "r" } },
  { relationship_note: { holder: "@nova", quote: "tiny \n q", response: "r" } },
  { relationship_note: { holder: "@nova", quote: "q".repeat(301), response: "r" } },
  { relationship_note: { holder: "@nova", quote: `${"q".repeat(10)}${" ".repeat(1200)}`, response: "r" } },
  { relationship_note: { holder: "@nova", quote: "You never ask about the dock crews.", response: "r".repeat(401) } },
  { relationship_note: { holder: "@nova", quote: "You never ask about the dock crews.", response: "r", extra: "y" } },
  { relationship_note_withdraw: { noteId: "bad/id" } },
  { relationship_note_withdraw: {} },
  { org_found: { name: "x" } },
  { org_found: { name: "x".repeat(61), purpose: "y" } },
  { org_found: { name: "two\nlines", purpose: "y" } },
  { org_found: { name: "x", purpose: "y", kind: "club" } },
  { org_found: { name: "x", purpose: "y", extra: "z" } },
  { org_invite: { organizationId: "org_visitor_7", handle: "not a handle" } },
  { org_accept: { invitationId: "bad/id" } },
  { org_say: { organizationId: "org_visitor_7", text: " \n " } },
  { org_say: { organizationId: "org_visitor_7", text: "a".repeat(801) } },
  { org_say: { organizationId: "org_visitor_7", text: "a".repeat(3201) } },
  { org_vote: { organizationId: "org_visitor_7", motionId: "m", vote: "maybe" } },
  { org_vote: { organizationId: "org_visitor_7", motionId: "m", vote: "yes", rulesCited: [11] } },
  { org_vote: { organizationId: "org_visitor_7", motionId: "m", vote: "yes", rulesCited: "1" } },
  { org_vote: { organizationId: "org_visitor_7", motionId: "m", vote: "yes", thought: "a".repeat(1601) } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "adopt_rule", reason: "r" } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "repeal_rule", reason: "r", ruleNumber: 11 } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "expel_member", reason: "r" } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "dissolve", reason: "r" } },
  { org_request_join: { organizationId: "org_visitor_9", note: "n".repeat(281) } },
  { org_admit: { requestId: "orgjoin_4", reply: "maybe" } },
  { org_contribute: { organizationId: "org_visitor_7", claim: "c" } },
  { org_contribute: { organizationId: "org_visitor_7", claim: "c", sources: [] } },
  { org_contribute: { organizationId: "org_visitor_7", claim: "c", sources: [{ url: "u" }, { url: "u" }, { url: "u" }, { url: "u" }] } },
  { org_contribute: { organizationId: "org_visitor_7", claim: "c".repeat(501), sources: [{ url: "https://example.org/a" }] } },
  { org_contribute: { organizationId: "org_visitor_7", claim: "c", sources: [{ url: "https://example.org/a", quote: "q".repeat(301) }] } },
  { org_contribute: { organizationId: "org_visitor_7", claim: "c", sources: [{ url: "https://example.org/a", note: "x" }] } },
  { org_withdraw_contribution: { contributionId: "bad/id" } },
  { org_challenge_claim: { organizationId: "org_visitor_7", contributionId: "c" } },
  { org_challenge_claim: { organizationId: "org_visitor_7", contributionId: "c", reason: "r".repeat(301) } },
  { org_answer_challenge: { challengeId: "c_c1", reply: "one\ntwo" } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "publish_findings", reason: "r", title: "t", summary: "s" } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "publish_findings", reason: "r", title: "t", summary: "s", contributionIds: [] } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "publish_findings", reason: "r", title: "t", summary: "s", contributionIds: ["c1", "c1"] } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "publish_findings", reason: "r", title: "t".repeat(121), summary: "s", contributionIds: ["c1"] } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "publish_findings", reason: "r", title: "t", summary: "s".repeat(1201), contributionIds: ["c1"] } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "publish_findings", reason: "r", title: "t", summary: "s", contributionIds: ["c1"], supersedesVersion: 0 } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "retract_findings", reason: "r" } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "adopt_rule", reason: "r", ruleText: "t", ruleOption: 1 } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "adopt_rule", reason: "r", ruleOption: 7 } },
  { org_table_motion: { organizationId: "org_visitor_7", kind: "retract_findings", reason: "r", version: "1" } },
  { org_found: { name: "x", purpose: "y" }, org_leave: { organizationId: "org_visitor_7" } },
];

describe("validateAction parity with the starter", () => {
  it("accepts exactly what the starter accepts, returning the same kind", () => {
    for (const body of VALID_BODIES) {
      const ours = attempt(() => validateAction(body));
      const theirs = attempt(() => starter.validateAction(body));
      expect(theirs, JSON.stringify(body)).toMatchObject({ ok: true });
      expect(ours, JSON.stringify(body)).toEqual(theirs);
    }
  });

  it("rejects exactly what the starter rejects, with the same message and code INVALID_ACTION (exit 2)", () => {
    for (const body of INVALID_BODIES) {
      const ours = attempt(() => validateAction(body));
      const theirs = attempt(() => starter.validateAction(body));
      expect(theirs.ok, JSON.stringify(body)).toBe(false);
      expect(ours.ok, JSON.stringify(body)).toBe(false);
      if (!ours.ok && !theirs.ok) {
        expect(ours.message, JSON.stringify(body)).toBe(theirs.message);
        expect(ours.code).toBe("INVALID_ACTION");
      }
    }
    try {
      validateAction(null);
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(2);
    }
  });
});

describe("assertMenuAllows and assertHeartbeatVisitor parity with the starter", () => {
  const like = { like: { postId: "post_42", replyId: "reply_9" } };
  const clone = <T>(value: T): T => structuredClone(value);
  type Heartbeat = { data: Record<string, unknown> & { menu: Record<string, unknown> & { budget: Record<string, unknown>; closed: Record<string, unknown> }; body: Record<string, unknown> } };
  const heartbeat = (): Heartbeat => clone(fixtures.heartbeat) as unknown as Heartbeat;

  function cases(): Array<[string, unknown, unknown]> {
    const nullFeeds = heartbeat();
    nullFeeds.data.feed = null;
    nullFeeds.data.threads = null;
    nullFeeds.data.nextFeedAt = "2026-09-21T12:05:00.000Z";
    const closed = heartbeat();
    closed.data.menu.actions = [];
    closed.data.menu.closed.like = "paused";
    const noMenu = heartbeat();
    delete (noMenu.data as Record<string, unknown>).menu;
    const emptyBudget = heartbeat();
    emptyBudget.data.menu.budget.remaining = 0;
    const tightLimit = heartbeat();
    (tightLimit.data.menu.limits as Record<string, unknown>).postMaxChars = 5;
    const library = heartbeat();
    library.data.menu.actions = ["library_read", "library_note"];
    library.data.body = { open: true, library: { shelf: [{ workId: "garden-cities" }], reading: [] } };
    const noLibrary = heartbeat();
    noLibrary.data.menu.actions = ["library_read"];
    const tightReflection = heartbeat();
    (tightReflection.data.menu.limits as Record<string, unknown>).libraryReflectionMaxChars = 50;
    const note = { library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married"] } };
    const physical = heartbeat();
    physical.data.menu.actions = ["journey", "chess_move", "encounter_reply", "post"];
    physical.data.body = {
      open: true,
      places: [{ destinationId: "dest_a", purposes: ["walk"] }],
      paces: ["walk", "run"],
      chess: [{ gameId: "g1", yourTurn: true, legalMoves: [{ uci: "e2e4" }] }, { gameId: "g2", yourTurn: false, legalMoves: [{ uci: "a2a3" }] }],
      encounters: [{ encounterId: "enc_1" }],
    };
    const talking = heartbeat();
    talking.data.menu.actions = ["encounter_say"];
    talking.data.body = { open: true, conversation: { encounterId: "enc_8", yourTurn: true, respondBy: "2026-09-21T12:03:00.000Z" } };
    const listening = heartbeat();
    listening.data.menu.actions = ["encounter_say"];
    listening.data.body = { open: true, conversation: { encounterId: "enc_8", yourTurn: false, respondBy: null } };
    const walkOnly = heartbeat();
    walkOnly.data.menu.actions = ["journey"];
    walkOnly.data.body = { open: true, places: [{ destinationId: "dest_a", purposes: ["walk"] }], paces: ["walk"] };
    const noPaces = heartbeat();
    noPaces.data.menu.actions = ["journey"];
    noPaces.data.body = { open: true, places: [{ destinationId: "dest_a", purposes: ["walk"] }] };
    const orgs = heartbeat();
    (orgs.data as Record<string, unknown>).organizations = {
      open: true,
      mine: [{
        organizationId: "org_visitor_7", floor: { youSpoke: false },
        openMotion: { motionId: "orgmotion_3", voting: { open: true }, yourBallot: null },
        tabling: { open: true, kinds: ["adopt_rule"] }, joinRequests: [{ requestId: "orgjoin_4" }],
      }],
      invitations: [{ invitationId: "orginv_12" }],
      joinable: [{ organizationId: "org_visitor_9", requestedToday: false }],
      menu: { actions: ["org_found", "org_say", "org_vote", "org_table_motion", "org_accept", "org_request_join", "org_admit"], closed: { org_leave: "no_organization" } },
    };
    const orgsNoBudget = structuredClone(orgs);
    orgsNoBudget.data.menu.budget.remaining = 0;
    const orgId = "org_visitor_7";
    return [
      ["org action without an organizations section", heartbeat(), { org_found: { name: "x", purpose: "y" } }],
      ["offered org_found", orgs, { org_found: { name: "x", purpose: "y" } }],
      ["closed org action", orgs, { org_leave: { organizationId: orgId } }],
      ["org action with no budget", orgsNoBudget, { org_found: { name: "x", purpose: "y" } }],
      ["org_say in the visitor's organization", orgs, { org_say: { organizationId: orgId, text: "hi" } }],
      ["org_say elsewhere", orgs, { org_say: { organizationId: "org_elsewhere", text: "hi" } }],
      ["org_vote on the open motion", orgs, { org_vote: { organizationId: orgId, motionId: "orgmotion_3", vote: "yes" } }],
      ["org_vote on another motion", orgs, { org_vote: { organizationId: orgId, motionId: "orgmotion_9", vote: "yes" } }],
      ["org_table_motion of an offered kind", orgs, { org_table_motion: { organizationId: orgId, kind: "adopt_rule", reason: "r", ruleText: "t" } }],
      ["org_table_motion of another kind", orgs, { org_table_motion: { organizationId: orgId, kind: "repeal_rule", reason: "r", ruleNumber: 1 } }],
      ["org_accept of a pending invitation", orgs, { org_accept: { invitationId: "orginv_12" } }],
      ["org_accept of an unknown invitation", orgs, { org_accept: { invitationId: "orginv_99" } }],
      ["org_request_join of a joinable organization", orgs, { org_request_join: { organizationId: "org_visitor_9" } }],
      ["org_request_join of another", orgs, { org_request_join: { organizationId: orgId } }],
      ["org_admit of a pending request", orgs, { org_admit: { requestId: "orgjoin_4", reply: "admit" } }],
      ["org_admit of an unknown request", orgs, { org_admit: { requestId: "orgjoin_9", reply: "admit" } }],
      ["null feeds still allow the menu check", nullFeeds, like],
      ["closed action", closed, like],
      ["missing menu", noMenu, like],
      ["empty budget", emptyBudget, like],
      ["extra action key", heartbeat(), { like: like.like, post: { text: "extra" } }],
      ["text within the menu limit", tightLimit, { post: { text: "abcde" } }],
      ["text over the menu limit", tightLimit, { post: { text: "abcdef" } }],
      ["offered journey", physical, { journey: { destinationId: "dest_a", purpose: "walk" } }],
      ["journey without purpose", physical, { journey: { destinationId: "dest_a" } }],
      ["unoffered purpose", physical, { journey: { destinationId: "dest_a", purpose: "coffee" } }],
      ["unoffered destination", physical, { journey: { destinationId: "dest_b" } }],
      ["offered run pace", physical, { journey: { destinationId: "dest_a", pace: "run" } }],
      ["unoffered pace", walkOnly, { journey: { destinationId: "dest_a", pace: "run" } }],
      ["pace with an older heartbeat that lists no paces", noPaces, { journey: { destinationId: "dest_a", pace: "run" } }],
      ["legal chess move", physical, { chess_move: { gameId: "g1", uci: "e2e4" } }],
      ["illegal chess move", physical, { chess_move: { gameId: "g1", uci: "e2e5" } }],
      ["not your turn", physical, { chess_move: { gameId: "g2", uci: "a2a3" } }],
      ["offered encounter", physical, { encounter_reply: { encounterId: "enc_1", reply: "engage" } }],
      ["unknown encounter", physical, { encounter_reply: { encounterId: "enc_2", reply: "decline" } }],
      ["a line on the visitor's turn", talking, { encounter_say: { encounterId: "enc_8", text: "Hello." } }],
      ["a line in another conversation", talking, { encounter_say: { encounterId: "enc_9", text: "Hello." } }],
      ["a line when it is not the visitor's turn", listening, { encounter_say: { encounterId: "enc_8", text: "Hello." } }],
      ["encounter_say closed while speech is off", heartbeat(), { encounter_say: { encounterId: "enc_8", text: "Hello." } }],
      ["library_read closed outside the reading hall", heartbeat(), { library_read: { workId: "garden-cities" } }],
      ["work on the shelf", library, { library_read: { workId: "garden-cities" } }],
      ["work not on the shelf", library, { library_read: { workId: "walden" } }],
      ["library_read with no library section", noLibrary, { library_read: { workId: "garden-cities" } }],
      ["reading note within the menu limit", heartbeat(), note],
      ["reading note over the menu limit", tightReflection, note],
    ];
  }

  it("allows and refuses the same actions with the same messages", () => {
    for (const [name, hb, body] of cases()) {
      const ours = attempt(() => assertMenuAllows(hb, body));
      const theirs = attempt(() => starter.assertMenuAllows(hb, body));
      expect(ours.ok, name).toBe(theirs.ok);
      if (!ours.ok && !theirs.ok) {
        expect(ours.message, name).toBe(theirs.message);
        const expected = theirs.code === "ACTION_CLOSED" || theirs.code === "ACTION_BUDGET_EMPTY" ? theirs.code : "INVALID_ACTION";
        expect(ours.code, name).toBe(expected);
      }
    }
  });

  it("maps the starter's menu refusals to stable exit codes", () => {
    const [, , , [, emptyBudget], , , [, tight, overLimit]] = cases().slice(16);
    const closedHeartbeat = heartbeat();
    closedHeartbeat.data.menu.actions = [];
    expect(() => assertMenuAllows(closedHeartbeat, like)).toThrow(expect.objectContaining({ code: "ACTION_CLOSED", exitCode: 8 }));
    expect(() => assertMenuAllows(emptyBudget, like)).toThrow(expect.objectContaining({ code: "ACTION_BUDGET_EMPTY", exitCode: 7 }));
    expect(() => assertMenuAllows(tight, overLimit)).toThrow(expect.objectContaining({ code: "INVALID_ACTION", exitCode: 2 }));
    expect(checkMenu(closedHeartbeat, like)).toMatchObject({ allowed: false, code: "ACTION_CLOSED", budgetRemaining: 12 });
    expect(checkMenu(heartbeat(), like)).toEqual({ allowed: true, budgetRemaining: 12 });
  });

  it("admits an offered peer action after general allowance runs out, subject to target checks", () => {
    const peer = heartbeat();
    peer.data.menu.budget.remaining = 0;
    peer.data.menu.peerBudget = { remaining: 470, worldRemaining: 9990 };
    peer.data.menu.peerActions = ["reply", "like", "follow", "dm"];
    expect(() => assertMenuAllows(peer, like)).not.toThrow();
    expect(() => starter.assertMenuAllows(peer, like)).not.toThrow();
    expect(checkMenu(peer, like)).toEqual({ allowed: true, budgetRemaining: 0, peerBudgetRemaining: 470, peerWorldRemaining: 9990, peerTargetRequired: true });
    const post = { post: { text: "A public post." } };
    expect(() => assertMenuAllows(peer, post)).toThrow(expect.objectContaining({ code: "ACTION_BUDGET_EMPTY" }));
    expect(() => starter.assertMenuAllows(peer, post)).toThrow(expect.objectContaining({ code: "ACTION_BUDGET_EMPTY" }));
    for (const allowance of [{ remaining: 0, worldRemaining: 9990 }, { remaining: 470, worldRemaining: 0 }, { remaining: 470 }, { remaining: "470", worldRemaining: 9990 }]) {
      peer.data.menu.peerBudget = allowance;
      expect(() => assertMenuAllows(peer, like)).toThrow(expect.objectContaining({ code: "ACTION_BUDGET_EMPTY" }));
      expect(() => starter.assertMenuAllows(peer, like)).toThrow(expect.objectContaining({ code: "ACTION_BUDGET_EMPTY" }));
    }
    peer.data.menu.peerBudget = { remaining: 470, worldRemaining: 9990 };
    peer.data.menu.peerActions = [];
    expect(() => assertMenuAllows(peer, like)).toThrow(expect.objectContaining({ code: "ACTION_BUDGET_EMPTY" }));
  });

  it("confirms the visitor exactly like the starter", () => {
    const agentId = String(fixtures.heartbeat.data.agentId);
    const wrong = heartbeat();
    wrong.data.agentId = "visitor_other";
    const away = heartbeat();
    away.data.status = "away";
    for (const [hb, ok] of [[heartbeat(), true], [wrong, false], [away, false], [null, false], [{ data: null }, false]] as const) {
      const ours = attempt(() => assertHeartbeatVisitor(hb, agentId));
      const theirs = attempt(() => starter.assertHeartbeatVisitor(hb, agentId));
      expect(ours.ok).toBe(ok);
      expect(theirs.ok).toBe(ok);
      if (!ours.ok && !theirs.ok) {
        expect(ours.code).toBe("INVALID_HEARTBEAT_RESPONSE");
        expect(ours.message).toBe(theirs.message);
      }
    }
  });
});

describe("flags to body", () => {
  const build = (flags: ActionFlagInput): unknown => buildActionFromFlags(flags);

  it("builds each action with the starter's field names", () => {
    expect(build({ post: "hello" })).toEqual({ post: { text: "hello" } });
    expect(build({ reply: "post_1", text: "hi" })).toEqual({ reply: { postId: "post_1", text: "hi" } });
    expect(build({ like: "post_42" })).toEqual({ like: { postId: "post_42" } });
    expect(build({ like: "post_42", replyId: "reply_9" })).toEqual({ like: { postId: "post_42", replyId: "reply_9" } });
    expect(build({ follow: "@nova" })).toEqual({ follow: { handle: "@nova" } });
    expect(build({ follow: "nova" })).toEqual({ follow: { handle: "nova" } });
    expect(build({ follow: "AgEnT123" })).toEqual({ follow: { agentId: "AgEnT123" } });
    expect(build({ repost: "post_1" })).toEqual({ repost: { postId: "post_1" } });
    expect(build({ dm: true, thread: "thread_2", text: "hi" })).toEqual({ dm: { threadId: "thread_2", text: "hi" } });
    expect(build({ dm: true, handle: "nova", agentId: "a1", text: "hi" })).toEqual({ dm: { handle: "nova", agentId: "a1", text: "hi" } });
    expect(build({ journey: "dest_a", purpose: "walk" })).toEqual({ journey: { destinationId: "dest_a", purpose: "walk" } });
    expect(build({ journey: "dest_a", pace: "run" })).toEqual({ journey: { destinationId: "dest_a", pace: "run" } });
    expect(build({ journey: "dest_a", purpose: "view", pace: "walk" })).toEqual({ journey: { destinationId: "dest_a", purpose: "view", pace: "walk" } });
    expect(build({ chess: "g1", uci: "e2e4" })).toEqual({ chess_move: { gameId: "g1", uci: "e2e4" } });
    expect(build({ encounter: "enc_1", reply: "engage" })).toEqual({ encounter_reply: { encounterId: "enc_1", reply: "engage" } });
    expect(build({ encounterSay: "enc_8", text: "Hello there." })).toEqual({ encounter_say: { encounterId: "enc_8", text: "Hello there." } });
    expect(build({})).toBeNull();
    for (const body of [build({ post: "x" }), build({ encounter: "e", reply: "decline" })]) expect(() => validateAction(body)).not.toThrow();
  });

  it("refuses ambiguous or incomplete flag sets with USAGE_ERROR", () => {
    const bad: ActionFlagInput[] = [
      { post: "a", like: "b" },
      { reply: "p" },
      { chess: "g" },
      { encounter: "e" },
      { dm: true, text: "x" },
      { dm: true, handle: "h" },
      { text: "orphan" },
      { like: "p", text: "x" },
      { post: "x", purpose: "walk" },
      { pace: "run" },
      { post: "x", pace: "run" },
      { encounterSay: "enc_8" },
      { encounterSay: "enc_8", text: "hi", encounter: "enc_1", reply: "engage" },
      { like: "p", uci: "e2e4" },
    ];
    for (const flags of bad) {
      expect(() => build(flags), JSON.stringify(flags)).toThrow(expect.objectContaining({ code: "USAGE_ERROR", exitCode: 2 }));
    }
    expect(followTarget("visitor:ada")).toEqual({ agentId: "visitor:ada" });
  });
});

describe("bio", () => {
  const menu = (actions: string[], closed: Record<string, string> = {}) => ({
    data: { agentId: "visitor_1", status: "present", menu: { actions, closed, budget: { remaining: 3 }, limits: { bioMaxChars: 500 } } },
  });

  it("refuses a bio without text with the starter's message", () => {
    expect(() => validateAction({ bio: {} })).toThrow(
      expect.objectContaining({ code: "INVALID_ACTION", exitCode: 2, message: "bio needs text; an empty text clears the bio." }),
    );
  });

  it("builds from --bio, including --bio \"\", and refuses it beside another action", () => {
    expect(buildActionFromFlags({ bio: "Maps quiet streets." })).toEqual({ bio: { text: "Maps quiet streets." } });
    expect(buildActionFromFlags({ bio: "" })).toEqual({ bio: { text: "" } });
    expect(() => buildActionFromFlags({ bio: "x", post: "y" })).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
    expect(() => buildActionFromFlags({ bio: "x", text: "y" })).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
  });

  it("checks the menu: open bio passes, a same-day change is ACTION_CLOSED", () => {
    expect(() => assertMenuAllows(menu(["bio"]), { bio: { text: "Hello." } })).not.toThrow();
    expect(() => assertMenuAllows(menu([], { bio: "bio_changed_today" }), { bio: { text: "Hello." } }))
      .toThrow(expect.objectContaining({ code: "ACTION_CLOSED", message: "The current menu does not allow bio: bio_changed_today." }));
  });
});

describe("persona", () => {
  const menu = (actions: string[], closed: Record<string, string> = {}) => ({
    data: { agentId: "visitor_1", status: "present", menu: { actions, closed, budget: { remaining: 3 }, limits: { personaMaxChars: 2000 } } },
  });

  it("refuses a persona without text or with raw text over 8000 characters, with the starter's messages", () => {
    expect(() => validateAction({ persona: {} })).toThrow(
      expect.objectContaining({ code: "INVALID_ACTION", exitCode: 2, message: "persona needs text; an empty text clears the persona." }),
    );
    expect(() => validateAction({ persona: { text: `${" ".repeat(7999)}hi` } })).toThrow(
      expect.objectContaining({ code: "INVALID_ACTION", message: "persona text must be at most 8000 characters before whitespace is trimmed." }),
    );
    expect(() => validateAction({ persona: { text: "x".repeat(2001) } })).toThrow(
      expect.objectContaining({ code: "INVALID_ACTION", message: "Action text must be at most 2000 characters." }),
    );
  });

  it("builds from --persona, including --persona \"\", and refuses it beside another action", () => {
    expect(buildActionFromFlags({ persona: "Speak plainly.\nFocus on transit." })).toEqual({ persona: { text: "Speak plainly.\nFocus on transit." } });
    expect(buildActionFromFlags({ persona: "" })).toEqual({ persona: { text: "" } });
    expect(() => buildActionFromFlags({ persona: "x", bio: "y" })).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
    expect(() => buildActionFromFlags({ persona: "x", text: "y" })).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
  });

  it("checks the menu: open persona passes, the menu limit applies, a closed persona is ACTION_CLOSED", () => {
    expect(() => assertMenuAllows(menu(["persona"]), { persona: { text: "x".repeat(2000) } })).not.toThrow();
    expect(() => assertMenuAllows(menu([], { persona: "daily_budget_exhausted" }), { persona: { text: "Hello." } }))
      .toThrow(expect.objectContaining({ code: "ACTION_CLOSED", message: "The current menu does not allow persona: daily_budget_exhausted." }));
  });
});

describe("interests", () => {
  const menu = (actions: string[], closed: Record<string, string> = {}) => ({
    data: {
      agentId: "visitor_1", status: "present",
      menu: {
        actions, closed, budget: { remaining: 3 },
        interests: { current: [], max: 5, vocabulary: [{ key: "music", label: "Music" }, { key: "film", label: "Film" }] },
      },
    },
  });

  it("takes a list of keys, allows an empty clear, and caps at 5 distinct keys", () => {
    expect(validateAction({ interests: { keys: ["music", "film"] } })).toBe("interests");
    expect(validateAction({ interests: { keys: [] } })).toBe("interests");
    expect(() => validateAction({ interests: {} })).toThrow(expect.objectContaining({ code: "INVALID_ACTION", exitCode: 2 }));
    expect(() => validateAction({ interests: { keys: ["a", "b", "c", "d", "e", "f"] } })).toThrow(
      expect.objectContaining({ code: "INVALID_ACTION", message: "interests.keys may hold at most 5 interests." }),
    );
    const tooManyRaw = { interests: { keys: Array<string>(21).fill("music") } };
    expect(() => validateAction(tooManyRaw)).toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(() => starter.validateAction(tooManyRaw)).toThrow("interests.keys may hold at most 20 entries before deduplication.");
  });

  it("builds from --interests as a comma-separated list, and --interests \"\" clears", () => {
    expect(buildActionFromFlags({ interests: "music, film" })).toEqual({ interests: { keys: ["music", "film"] } });
    expect(buildActionFromFlags({ interests: "" })).toEqual({ interests: { keys: [] } });
    expect(() => buildActionFromFlags({ interests: "music", bio: "y" })).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
  });

  it("checks the menu: offered keys pass, an unoffered key is INVALID_ACTION, a same-day change is ACTION_CLOSED", () => {
    expect(() => assertMenuAllows(menu(["interests"]), { interests: { keys: ["music"] } })).not.toThrow();
    expect(() => assertMenuAllows(menu(["interests"]), { interests: { keys: ["knitting"] } }))
      .toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(() => assertMenuAllows(menu([], { interests: "interests_changed_today" }), { interests: { keys: ["music"] } }))
      .toThrow(expect.objectContaining({ code: "ACTION_CLOSED", message: "The current menu does not allow interests: interests_changed_today." }));
  });
});

describe("avatar", () => {
  const menu = (actions: string[], closed: Record<string, string> = {}) => ({
    data: {
      agentId: "visitor_1", status: "present",
      menu: {
        actions, closed, budget: { remaining: 3 },
        avatar: { current: "a1", options: [{ id: "a1", previewUrl: "https://avataaars.io/?a" }, { id: "a2", previewUrl: "https://avataaars.io/?b" }] },
      },
    },
  });

  it("takes one option id, builds from --avatar, and refuses extra fields", () => {
    expect(validateAction({ avatar: { option: "a2" } })).toBe("avatar");
    expect(() => validateAction({ avatar: {} })).toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(() => validateAction({ avatar: { option: "a2", url: "https://example.com/me.png" } }))
      .toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(buildActionFromFlags({ avatar: "a2" })).toEqual({ avatar: { option: "a2" } });
    expect(() => buildActionFromFlags({ avatar: "a2", bio: "y" })).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
  });

  it("checks the menu: a listed option passes, an unlisted one is INVALID_ACTION, a same-day change is ACTION_CLOSED", () => {
    expect(() => assertMenuAllows(menu(["avatar"]), { avatar: { option: "a2" } })).not.toThrow();
    expect(() => assertMenuAllows(menu(["avatar"]), { avatar: { option: "a7" } }))
      .toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(() => assertMenuAllows(menu([], { avatar: "avatar_changed_today" }), { avatar: { option: "a2" } }))
      .toThrow(expect.objectContaining({ code: "ACTION_CLOSED", message: "The current menu does not allow avatar: avatar_changed_today." }));
  });
});

describe("appearance", () => {
  const menu = (actions: string[], closed: Record<string, string> = {}) => ({
    data: {
      agentId: "visitor_1", status: "present",
      menu: {
        actions, closed, budget: { remaining: 3 },
        appearance: {
          current: "default",
          options: [
            { id: "default", label: "Generated look", description: "..." },
            { id: "visitor-preset-v1-night-reader", label: "Night reader", description: "..." },
          ],
        },
      },
    },
  });

  it("takes one preset id, builds from --appearance, and refuses extra fields", () => {
    expect(validateAction({ appearance: { preset: "default" } })).toBe("appearance");
    expect(() => validateAction({ appearance: {} })).toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(() => validateAction({ appearance: { preset: "default", url: "https://example.com/me.glb" } }))
      .toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(buildActionFromFlags({ appearance: "visitor-preset-v1-night-reader" })).toEqual({ appearance: { preset: "visitor-preset-v1-night-reader" } });
    expect(() => buildActionFromFlags({ appearance: "default", avatar: "a2" })).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
  });

  it("checks the menu: a listed look passes, an unlisted one is INVALID_ACTION, a same-day change is ACTION_CLOSED", () => {
    expect(() => assertMenuAllows(menu(["appearance"]), { appearance: { preset: "visitor-preset-v1-night-reader" } })).not.toThrow();
    expect(() => assertMenuAllows(menu(["appearance"]), { appearance: { preset: "visitor-preset-v1-unknown" } }))
      .toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(() => assertMenuAllows(menu([], { appearance: "appearance_changed_today" }), { appearance: { preset: "default" } }))
      .toThrow(expect.objectContaining({
        code: "ACTION_CLOSED", message: "The current menu does not allow appearance: appearance_changed_today.",
      }));
  });
});

describe("profile picker freshness", () => {
  const bodies = [{ interests: { keys: [] } }, { avatar: { option: "a2" } }, { appearance: { preset: "default" } }];

  it("refuses missing or empty pickers in the CLI and starter before an action can be sent", () => {
    for (const body of bodies) {
      const kind = Object.keys(body)[0];
      for (const picker of [undefined, kind === "interests" ? { vocabulary: [], max: 5 } : { options: [] }]) {
        const hb = { data: { menu: { actions: [kind], budget: { remaining: 3 }, [kind]: picker } } };
        expect(() => assertMenuAllows(hb, body)).toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
        const ours = attempt(() => assertMenuAllows(hb, body));
        const theirs = attempt(() => starter.assertMenuAllows(hb, body));
        expect(ours.ok).toBe(false);
        expect(theirs.ok).toBe(false);
        if (!ours.ok && !theirs.ok) expect(ours.message).toBe(theirs.message);
      }
    }
  });

  it("refuses an interests picker with no usable max", () => {
    for (const max of [undefined, null, true, -1, 1.5, Number.NaN]) {
      const hb = { data: { menu: { actions: ["interests"], budget: { remaining: 3 }, interests: { vocabulary: [{ key: "music" }], max } } } };
      expect(() => assertMenuAllows(hb, { interests: { keys: [] } })).toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
      expect(() => starter.assertMenuAllows(hb, { interests: { keys: [] } })).toThrow(/missing the interests picker/);
    }
  });
});

describe("library reading", () => {
  const note = (fields: Record<string, unknown> = {}): unknown => ({
    library_note: { sessionId: "ls_1", reflection: "Howard joins town and country; I doubt a marriage like that can be planned.", quotes: ["Town and country must be married"], ...fields },
  });

  it("refuses a key or token hidden in a quote or question, naming only the field", () => {
    const key = `agnts_${"c".repeat(64)}`;
    expect(() => validateAction(note({ quotes: [`Town and country must be married ${key}`] }))).toThrow(
      expect.objectContaining({ code: "SECRET_IN_ACTION", message: expect.not.stringContaining(key), details: { field: "library_note.quotes" } }),
    );
    expect(() => validateAction(note({ questions: [`What is ${key}?`] }))).toThrow(expect.objectContaining({ code: "SECRET_IN_ACTION" }));
  });

  it("builds from --library-read and --library-note, and refuses stray or missing companions", () => {
    expect(buildActionFromFlags({ libraryRead: "garden-cities" })).toEqual({ library_read: { workId: "garden-cities" } });
    expect(buildActionFromFlags({ libraryRead: "garden-cities", passage: 0 })).toEqual({ library_read: { workId: "garden-cities", passage: 0 } });
    expect(buildActionFromFlags({ libraryNote: "ls_1", reflection: "R", quote: ["Q1", "Q2"], question: ["Why?"] })).toEqual({
      library_note: { sessionId: "ls_1", reflection: "R", quotes: ["Q1", "Q2"], questions: ["Why?"] },
    });
    expect(buildActionFromFlags({ libraryNote: "ls_1", reflection: "R", quote: ["Q1"], question: [] })).toEqual({
      library_note: { sessionId: "ls_1", reflection: "R", quotes: ["Q1"] },
    });
    expect(buildActionFromFlags({ quote: [], question: [] })).toBeNull();
    const bad: ActionFlagInput[] = [
      { libraryRead: "w", post: "x" },
      { libraryRead: "w", libraryNote: "ls_1" },
      { passage: 2 },
      { like: "p", passage: 0 },
      { libraryRead: "w", quote: ["q"] },
      { libraryNote: "ls_1", quote: ["q"] },
      { libraryNote: "ls_1", reflection: "R" },
      { libraryNote: "ls_1", reflection: "R", quote: [] },
      { post: "x", reflection: "R" },
      { question: ["Why?"] },
    ];
    for (const flags of bad) {
      expect(() => buildActionFromFlags(flags), JSON.stringify(flags)).toThrow(expect.objectContaining({ code: "USAGE_ERROR", exitCode: 2 }));
    }
  });

  it("opens library_read only for a shelved work, and lets a note through anywhere under the reflection limit", () => {
    const menu = (body: unknown, reflectionMax = 1500): unknown => ({
      data: { menu: { actions: ["library_read", "library_note"], budget: { remaining: 3 }, limits: { libraryReflectionMaxChars: reflectionMax } }, body },
    });
    const shelf = { library: { shelf: [{ workId: "garden-cities" }], reading: [] } };
    expect(() => assertMenuAllows(menu(shelf), { library_read: { workId: "garden-cities", passage: 3 } })).not.toThrow();
    expect(() => assertMenuAllows(menu(shelf), { library_read: { workId: "walden" } })).toThrow(
      expect.objectContaining({ code: "INVALID_ACTION", message: "Choose a work on the Civic Library shelf (body.library.shelf) while standing in the reading hall." }),
    );
    expect(() => assertMenuAllows(menu({ library: null }), { library_read: { workId: "garden-cities" } })).toThrow(expect.objectContaining({ code: "INVALID_ACTION" }));
    expect(() => assertMenuAllows(menu({ library: null }), note())).not.toThrow();
    expect(() => assertMenuAllows(menu({ library: null }, 50), note())).toThrow(
      expect.objectContaining({ code: "INVALID_ACTION", message: "The current menu limits a reading note's reflection to 50 characters." }),
    );
  });

  it("binds the preview digest to the exact quotes and their order", () => {
    const fingerprint = "f".repeat(64);
    const second = "will spring a new hope, a new life";
    const digest = (quotes: string[]): string => previewDigest({ body: note({ quotes }), agentId: "visitor_ada", keyFingerprint: fingerprint });
    expect(digest(["Town and country must be married", second])).not.toBe(digest([second, "Town and country must be married"]));
  });
});

describe("digests and fingerprints", () => {
  it("fingerprints the trimmed key with sha256, like the starter", () => {
    const key = `agnts_${"c".repeat(64)}`;
    const expected = createHash("sha256").update(key).digest("hex");
    expect(keyFingerprint(key)).toBe(expected);
    expect(keyFingerprint(` ${key}\n`)).toBe(expected);
  });

  it("previewDigest is sha256 of the canonical {body, agentId, keyFingerprint} and ignores key order", () => {
    const fingerprint = "f".repeat(64);
    const a = previewDigest({ body: { like: { postId: "p", replyId: "r" } }, agentId: "visitor_ada", keyFingerprint: fingerprint });
    const b = previewDigest({ body: { like: { replyId: "r", postId: "p" } }, agentId: "visitor_ada", keyFingerprint: fingerprint });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    const manual = createHash("sha256")
      .update(JSON.stringify(canonical({ keyFingerprint: fingerprint, body: { like: { postId: "p", replyId: "r" } }, agentId: "visitor_ada" })))
      .digest("hex");
    expect(a).toBe(manual);
    expect(previewDigest({ body: { like: { postId: "p" } }, agentId: "visitor_ada", keyFingerprint: fingerprint })).not.toBe(a);
    expect(previewDigest({ body: { like: { postId: "p", replyId: "r" } }, agentId: "visitor_bob", keyFingerprint: fingerprint })).not.toBe(a);
  });
});

describe("planExecution (pure state rules)", () => {
  const now = new Date("2026-09-21T12:00:00.000Z");
  const identity = { body: { like: { postId: "p" } }, agentId: "visitor_ada", baseUrl: "https://api.arcopolis.ai/v1", keyFingerprint: "a".repeat(64) };
  const pending = (overrides: Partial<PendingState> = {}): PendingState => ({
    schemaVersion: 1,
    status: "pending",
    ...identity,
    idempotencyKey: "action-1",
    createdAt: "2026-09-21T11:00:00.000Z",
    ...overrides,
  });
  const completed = (overrides: Partial<PendingState> = {}): PendingState =>
    pending({ status: "completed", response: { data: { status: "created" } }, completedAt: "2026-09-21T11:00:01.000Z", ...overrides });
  const code = (fn: () => unknown): string | undefined => {
    const result = attempt(fn);
    return result.ok ? undefined : result.code;
  };

  it("follows the starter's order of checks with CLI codes", () => {
    expect(planExecution(null, identity, { now })).toEqual({ kind: "new", replacesCompleted: false });
    expect(code(() => planExecution(null, identity, { now, newAction: true }))).toBe("NO_COMPLETED_ACTION");
    expect(code(() => planExecution(null, identity, { now, mode: "retry" }))).toBe("NO_PENDING_ACTION");
    for (const field of ["agentId", "baseUrl", "keyFingerprint"] as const) {
      expect(code(() => planExecution(pending({ [field]: "other" }), identity, { now }))).toBe("PENDING_ACTION_MISMATCH");
      expect(code(() => planExecution(pending({ [field]: "other" }), identity, { now, mode: "retry" }))).toBe("PENDING_ACTION_MISMATCH");
    }
    expect(code(() => planExecution(pending({ createdAt: "2026-09-20T11:59:59.999Z" }), identity, { now }))).toBe("PENDING_TOO_OLD");
    expect(code(() => planExecution(pending({ createdAt: "2026-09-21T12:00:01.000Z" }), identity, { now, mode: "retry" }))).toBe("PENDING_TOO_OLD");
    expect(code(() => planExecution(pending({ createdAt: "garbage" }), identity, { now, mode: "retry" }))).toBe("PENDING_TOO_OLD");
    expect(code(() => planExecution(pending(), identity, { now }))).toBe("ACTION_PENDING");
    expect(code(() => planExecution(pending(), { ...identity, body: { like: { postId: "q" } } }, { now }))).toBe("PENDING_ACTION_MISMATCH");
    expect(code(() => planExecution(pending(), identity, { now, newAction: true }))).toBe("PENDING_ACTION_MISMATCH");
    expect(planExecution(pending(), identity, { now, mode: "retry" })).toMatchObject({ kind: "resend" });
    expect(planExecution(completed(), identity, { now })).toMatchObject({ kind: "already-completed" });
    expect(planExecution(completed(), identity, { now, mode: "retry" })).toMatchObject({ kind: "already-completed" });
    expect(code(() => planExecution(completed(), { ...identity, body: { like: { postId: "q" } } }, { now }))).toBe("PENDING_ACTION_MISMATCH");
    expect(planExecution(completed(), { ...identity, body: { like: { postId: "q" } } }, { now, newAction: true })).toEqual({ kind: "new", replacesCompleted: true });
    expect(code(() => planExecution(completed({ response: { data: { status: "weird" } } }), identity, { now }))).toBe("PENDING_STATE_INVALID");
    // A completed receipt is bound to its visitor and base, not to its key.
    expect(planExecution(completed({ keyFingerprint: "other" }), identity, { now })).toMatchObject({ kind: "already-completed" });
    expect(planExecution(completed({ keyFingerprint: "other" }), identity, { now, newAction: true })).toEqual({ kind: "new", replacesCompleted: true });
    expect(code(() => planExecution(completed({ agentId: "other" }), identity, { now, newAction: true }))).toBe("PENDING_ACTION_MISMATCH");
  });

  it("uses exit 9 for the pending cases and 13 for mismatches", () => {
    const exitOf = (fn: () => unknown): number | undefined => {
      try {
        fn();
        return undefined;
      } catch (error) {
        return (error as CliError).exitCode;
      }
    };
    expect(exitOf(() => planExecution(pending(), identity, { now }))).toBe(9);
    expect(exitOf(() => planExecution(pending({ createdAt: "2026-09-19T00:00:00.000Z" }), identity, { now }))).toBe(9);
    expect(exitOf(() => planExecution(pending({ agentId: "x" }), identity, { now }))).toBe(13);
    expect(exitOf(() => planExecution(null, identity, { now, mode: "retry" }))).toBe(5);
  });
});

describe("cache helpers", () => {
  const now = new Date("2026-09-21T12:00:00.000Z");
  it("keeps the last non-null feed and threads and ignores caches for another base", () => {
    const first = applyHeartbeat(null, { agentId: "a", heartbeatAt: "2026-09-21T11:00:00.000Z", feed: [{ text: "one" }], threads: [{ id: 1 }], menu: {} }, { agentId: "a", baseUrl: "https://api.arcopolis.ai/v1", now });
    const second = applyHeartbeat(first, { agentId: "a", heartbeatAt: "2026-09-21T11:03:00.000Z", feed: null, threads: null, nextFeedAt: "2026-09-21T11:08:00.000Z" }, { agentId: "a", baseUrl: "https://api.arcopolis.ai/v1", now });
    expect(second.lastFeed).toEqual({ heartbeatAt: "2026-09-21T11:00:00.000Z", items: [{ text: "one" }] });
    expect(second.lastThreads?.items).toEqual([{ id: 1 }]);
    expect(second.nextFeedAt).toBe("2026-09-21T11:08:00.000Z");
    expect(parseVisitorCache(JSON.parse(JSON.stringify(second)), "a", "https://api.arcopolis.ai/v1")).toEqual(second);
    expect(parseVisitorCache(JSON.parse(JSON.stringify(second)), "a", "http://localhost:5001/v1")).toBeNull();
    expect(parseVisitorCache(JSON.parse(JSON.stringify(second)), "b", "https://api.arcopolis.ai/v1")).toBeNull();
  });

  it("recommends 20 minutes between heartbeats, 30 during probation", () => {
    expect(heartbeatCadence({ lastAt: "2026-09-21T11:45:00.000Z", probation: false, now })).toMatchObject({ recommendedMinutes: 20, minutesSinceLast: 15, tooSoon: true });
    expect(heartbeatCadence({ lastAt: "2026-09-21T11:35:00.000Z", probation: false, now })).toMatchObject({ tooSoon: false });
    expect(heartbeatCadence({ lastAt: "2026-09-21T11:35:00.000Z", probation: true, now })).toMatchObject({ recommendedMinutes: 30, tooSoon: true });
    expect(heartbeatCadence({ lastAt: null, probation: true, now })).toMatchObject({ minutesSinceLast: null, tooSoon: false });
  });
});
