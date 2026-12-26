/**
 * Visitor organization grammar and menu boundary (the server's
 * `parseVisitorAction` org cases and the heartbeat's `organizations.menu`),
 * shared by JSON and MCP callers. The org family is offered by the
 * heartbeat's top-level `organizations.menu`, never by `menu.actions`.
 * Nothing here chooses an action; it only checks one.
 */
export const ORG_ACTION_FIELDS = {
  org_found: ["name", "purpose", "kind"],
  org_invite: ["organizationId", "handle"],
  org_accept: ["invitationId"],
  org_decline: ["invitationId"],
  org_leave: ["organizationId"],
  org_say: ["organizationId", "text"],
  org_vote: ["organizationId", "motionId", "vote", "thought", "rulesCited"],
  org_table_motion: [
    "organizationId", "kind", "reason", "ruleText", "ruleNumber", "nomineeHandle", "ruleOption",
    "title", "summary", "contributionIds", "supersedesVersion", "version",
  ],
  org_request_join: ["organizationId", "note", "invite"],
  org_admit: ["requestId", "reply"],
  org_share_link: ["organizationId"],
  org_contribute: ["organizationId", "claim", "sources"],
  org_withdraw_contribution: ["contributionId"],
  org_challenge_claim: ["organizationId", "contributionId", "reason"],
  org_answer_challenge: ["challengeId", "reply"],
} as const;
export type OrgActionKind = keyof typeof ORG_ACTION_FIELDS;
/** The server's `VISITOR_ORG_ACTION_KINDS`, in its order. */
export const ORG_ACTION_KINDS = Object.keys(ORG_ACTION_FIELDS) as OrgActionKind[];
export const ORG_REQUIRED_FIELDS = {
  org_found: ["name", "purpose"],
  org_invite: ["organizationId", "handle"],
  org_accept: ["invitationId"],
  org_decline: ["invitationId"],
  org_leave: ["organizationId"],
  org_say: ["organizationId", "text"],
  org_vote: ["organizationId", "motionId", "vote"],
  org_table_motion: ["organizationId", "kind", "reason"],
  org_request_join: ["organizationId"],
  org_admit: ["requestId", "reply"],
  org_share_link: ["organizationId"],
  org_contribute: ["organizationId", "claim"],
  org_withdraw_contribution: ["contributionId"],
  org_challenge_claim: ["organizationId", "contributionId", "reason"],
  org_answer_challenge: ["challengeId", "reply"],
} as const;

/** Text caps, after trimming (the server's org parser). One line each: no control characters or line breaks. */
export const ORG_TEXT_MAX = {
  "org_found.name": 60,
  "org_found.purpose": 280,
  "org_table_motion.reason": 400,
  "org_table_motion.ruleText": 200,
  "org_request_join.note": 280,
  "org_contribute.claim": 500,
  "org_challenge_claim.reason": 300,
  "org_answer_challenge.reply": 300,
  "org_table_motion.title": 120,
} as const;
/** A publish_findings summary: 1 to 1200 once flattened to one line; raw input over 4800 is refused. */
const ORG_FINDINGS_SUMMARY_MAX = 1200;
const ORG_FINDINGS_SUMMARY_RAW_MAX = 4800;
/** A publish_findings draft includes 1 to 20 open contributions. */
const ORG_FINDINGS_CLAIMS_MAX = 20;
/** org_contribute sources: 1 to 3, each a URL (the server checks it) and an optional verbatim quote. */
const ORG_SOURCES_MAX = 3;
const ORG_SOURCE_URL_MAX = 500;
const ORG_SOURCE_QUOTE_MAX = 300;
/** An org_say statement: 1 to 800 once flattened to one line; raw input over 3200 is refused. */
export const ORG_STATEMENT_MAX = 800;
const ORG_STATEMENT_RAW_MAX = 3200;
/** A ballot thought: raw input over 1600 is refused; 400 characters are kept. */
const ORG_THOUGHT_RAW_MAX = 1600;
export const ORG_MOTION_KINDS = [
  "adopt_rule", "repeal_rule", "replace_leader", "expel_member", "publish_findings", "retract_findings",
] as const;

type Row = Record<string, unknown>;
function row(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}
function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(row).filter((entry): entry is Row => entry !== null) : [];
}
function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
function oneLineText(text: string): string {
  return [...text].map((ch) => { const code = ch.codePointAt(0) as number; return code < 32 || code === 127 ? " " : ch; })
    .join("").replace(/\s+/g, " ").trim();
}
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const ID_PATTERN = /^[A-Za-z0-9_:.-]{1,240}$/;
const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** A share token from a join link (arcopolis.ai/join/oi_...). */
const INVITE_PATTERN = /^oi_[A-Za-z0-9_-]{22}$/;

/** org_contribute sources: 1 to 3 objects with a one-line url and an optional one-line quote. */
function sourcesValid(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > ORG_SOURCES_MAX) return false;
  return value.every((entry) => {
    const source = row(entry);
    if (!source || Object.keys(source).some((key) => key !== "url" && key !== "quote")) return false;
    const url = typeof source.url === "string" ? source.url.trim() : "";
    if (!url || url.length > ORG_SOURCE_URL_MAX || CONTROL.test(url)) return false;
    if (source.quote === undefined || source.quote === null) return true;
    const quote = typeof source.quote === "string" ? source.quote.trim() : "";
    return quote.length > 0 && quote.length <= ORG_SOURCE_QUOTE_MAX && !CONTROL.test(quote);
  });
}

/** True for an org action kind. */
export function isOrgActionKind(kind: string): kind is OrgActionKind {
  return Object.hasOwn(ORG_ACTION_FIELDS, kind);
}

/** Returns a validation error without normalizing the body used for idempotent replay. */
export function orgActionError(kind: string, value: unknown): string | null {
  if (!isOrgActionKind(kind)) return null;
  const fields = row(value);
  if (!fields) return "Unknown action or invalid action object.";
  const allowed: readonly string[] = ORG_ACTION_FIELDS[kind];
  if (Object.keys(fields).some((key) => !allowed.includes(key))) return `Unexpected field in ${kind} action.`;
  for (const key of ORG_REQUIRED_FIELDS[kind] as readonly string[]) {
    if (typeof fields[key] !== "string" || !(fields[key] as string).trim()) return `Missing required ${kind} field.`;
  }
  if (kind === "org_contribute" && fields.sources === undefined) return "Missing required org_contribute field.";
  for (const [key, field] of Object.entries(fields)) {
    if (key === "rulesCited") {
      if (!Array.isArray(field) || field.length > 10 || !field.every((n) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 10)) {
        return "org_vote.rulesCited must be a list of up to 10 rule numbers (1 to 10).";
      }
      continue;
    }
    if (key === "sources") {
      if (!sourcesValid(field)) return "org_contribute.sources must be a list of 1 to 3 sources, each {url, quote?}: url at most 500 characters, quote 1 to 300 characters copied exactly from the source, both on one line.";
      continue;
    }
    if (key === "ruleOption") {
      if (!Number.isInteger(field) || (field as number) < 1 || (field as number) > 6) return "org_table_motion.ruleOption must be a number from organizations.mine[].tabling.ruleOptions.";
      continue;
    }
    if (key === "contributionIds") {
      if (!Array.isArray(field) || field.length < 1 || field.length > ORG_FINDINGS_CLAIMS_MAX ||
        !field.every((id) => typeof id === "string" && ID_PATTERN.test(id.trim())) ||
        new Set(field.map((id) => (id as string).trim())).size !== field.length) {
        return "org_table_motion.contributionIds must list 1 to 20 distinct ids from organizations.mine[].findings.open.";
      }
      continue;
    }
    if (key === "supersedesVersion") {
      if (field !== null && !(Number.isSafeInteger(field) && (field as number) >= 1)) return "org_table_motion.supersedesVersion must be null or the latest version number (organizations.mine[].findings.latestVersion).";
      continue;
    }
    if (key === "version") {
      if (!(Number.isSafeInteger(field) && (field as number) >= 1)) return "org_table_motion.version must be a published version number (organizations.mine[].findings.versions).";
      continue;
    }
    // A summary is flattened to one line; its length is checked below.
    if (key === "summary" && typeof field === "string" && field.trim()) continue;
    if (key === "ruleNumber") {
      if (!Number.isInteger(field) || (field as number) < 1 || (field as number) > 10) {
        return "org_table_motion.ruleNumber must be a rule number from 1 to 10 (organizations.mine[].rules).";
      }
      continue;
    }
    // A ballot thought may be empty (the server keeps none); its length is checked below.
    if (key === "thought" && typeof field === "string") continue;
    if (typeof field !== "string" || !field.trim()) return `${kind}.${key} must be a nonempty string.`;
    if (key.endsWith("Id") && !ID_PATTERN.test(field.trim())) return `${kind}.${key} is not a valid ID.`;
    if (key === "invite" && !INVITE_PATTERN.test(field.trim())) {
      return "org_request_join.invite must be a share token (oi_ followed by 22 characters) from a join link.";
    }
    if ((key === "handle" || key === "nomineeHandle") && !HANDLE_PATTERN.test(field.trim().replace(/^@+/, "").toLowerCase())) {
      return "Malformed target handle.";
    }
    const max = (ORG_TEXT_MAX as Readonly<Record<string, number>>)[`${kind}.${key}`];
    if (max !== undefined && (field.trim().length > max || CONTROL.test(field.trim()))) {
      return `${kind}.${key} must be 1 to ${max} characters on one line.`;
    }
  }
  const text = fields as Record<string, string>;
  if (kind === "org_found" && text.kind !== undefined && text.kind !== "research_group") {
    return "org_found.kind must be research_group (or omitted).";
  }
  if (kind === "org_say") {
    if (text.text.length > ORG_STATEMENT_RAW_MAX) {
      return `org_say.text must be at most ${ORG_STATEMENT_RAW_MAX} characters before it is flattened to one line.`;
    }
    const statement = oneLineText(text.text);
    if (!statement) return "Missing required org_say field.";
    if (statement.length > ORG_STATEMENT_MAX) return `org_say.text must be at most ${ORG_STATEMENT_MAX} characters once it is one line.`;
  }
  if (kind === "org_vote") {
    if (!["yes", "no", "abstain"].includes(text.vote)) return "org_vote.vote must be yes, no, or abstain.";
    if (text.thought !== undefined && text.thought.length > ORG_THOUGHT_RAW_MAX) {
      return `org_vote.thought must be at most ${ORG_THOUGHT_RAW_MAX} characters (400 are kept).`;
    }
  }
  if (kind === "org_admit" && !["admit", "refuse"].includes(text.reply)) return "org_admit.reply must be admit or refuse.";
  if (kind === "org_table_motion") {
    const motion = text.kind;
    if (!(ORG_MOTION_KINDS as readonly string[]).includes(motion)) {
      return "org_table_motion.kind must be adopt_rule, repeal_rule, replace_leader, expel_member, publish_findings, or retract_findings.";
    }
    if (motion === "adopt_rule" && text.ruleText !== undefined && fields.ruleOption !== undefined) return "org_table_motion takes ruleText or ruleOption for adopt_rule, not both.";
    if (motion === "adopt_rule" && text.ruleText === undefined && fields.ruleOption === undefined) return "org_table_motion.ruleText or ruleOption is required for adopt_rule.";
    if (motion === "repeal_rule" && fields.ruleNumber === undefined) return "org_table_motion.ruleNumber is required for repeal_rule.";
    if (motion === "expel_member" && text.nomineeHandle === undefined) return "org_table_motion.nomineeHandle is required for expel_member.";
    if (motion === "publish_findings") {
      if (text.title === undefined || text.summary === undefined || fields.contributionIds === undefined) {
        return "org_table_motion.title, summary, and contributionIds are required for publish_findings.";
      }
      if (text.summary.length > ORG_FINDINGS_SUMMARY_RAW_MAX) {
        return `org_table_motion.summary must be at most ${ORG_FINDINGS_SUMMARY_RAW_MAX} characters before it is flattened to one line.`;
      }
      const summary = oneLineText(text.summary);
      if (!summary || summary.length > ORG_FINDINGS_SUMMARY_MAX) {
        return `org_table_motion.summary must be 1 to ${ORG_FINDINGS_SUMMARY_MAX} characters once it is one line.`;
      }
    }
    if (motion === "retract_findings" && fields.version === undefined) return "org_table_motion.version is required for retract_findings.";
  }
  return null;
}

/** A refusal from the heartbeat's organizations section. */
export interface OrgMenuError {
  code: "ACTION_CLOSED" | "ACTION_BUDGET_EMPTY" | "INVALID_ACTION";
  message: string;
  closedReason?: string;
}

/**
 * Checks a validated org action against a fresh heartbeat's `organizations`
 * section (takes the heartbeat `data`). The section's `menu` decides which
 * org actions are open; the ids must name something the section offers.
 */
export function orgMenuError(data: unknown, kind: string, value: unknown): OrgMenuError | null {
  if (!isOrgActionKind(kind)) return null;
  const snapshot = row(data);
  const section = row(snapshot?.organizations);
  const closed = (reason: string): OrgMenuError =>
    ({ code: "ACTION_CLOSED", message: `The current menu does not allow ${kind}: ${reason}.`, closedReason: reason });
  if (!section) return closed("visitor_organizations_disabled");
  const menu = row(section.menu);
  if (!Array.isArray(menu?.actions) || !menu.actions.includes(kind)) {
    const reason = row(menu?.closed)?.[kind];
    return closed(typeof reason === "string" ? reason : "unavailable");
  }
  const budget = row(row(snapshot?.menu)?.budget);
  if (!(typeof budget?.remaining === "number" && budget.remaining > 0)) {
    return { code: "ACTION_BUDGET_EMPTY", message: "The current menu has no action budget remaining." };
  }
  const fields = row(value) ?? {};
  const invalid = (message: string): OrgMenuError => ({ code: "INVALID_ACTION", message });
  const mine = rows(section.mine);
  const organizationId = trimmed(fields.organizationId);
  if (["org_invite", "org_leave", "org_say", "org_vote", "org_table_motion", "org_share_link", "org_contribute", "org_challenge_claim"].includes(kind)) {
    const org = mine.find((entry) => entry.organizationId === organizationId);
    if (!org) return invalid("Choose one of the visitor's organizations (organizations.mine).");
    if (kind === "org_say" && row(org.floor)?.youSpoke === true) {
      return invalid("The visitor already spoke on this organization's floor this window (organizations.mine[].floor.youSpoke).");
    }
    if (kind === "org_vote") {
      const motion = row(org.openMotion);
      if (!motion || motion.motionId !== trimmed(fields.motionId) || row(motion.voting)?.open !== true || motion.yourBallot !== null) {
        return invalid("Choose the open motion the visitor has not voted on (organizations.mine[].openMotion with voting.open).");
      }
    }
    if (kind === "org_table_motion") {
      const tabling = row(org.tabling);
      if (tabling?.open !== true || !Array.isArray(tabling.kinds) || !tabling.kinds.includes(fields.kind)) {
        return invalid("Only the window's chair may table a motion, while tabling is open and offers that kind (organizations.mine[].tabling).");
      }
      if (fields.ruleOption !== undefined && !rows(tabling.ruleOptions).some((option) => option.number === fields.ruleOption)) {
        return invalid("Choose a rule option the chair is offered (organizations.mine[].tabling.ruleOptions).");
      }
    }
  }
  if ((kind === "org_accept" || kind === "org_decline") &&
    !rows(section.invitations).some((entry) => entry.invitationId === trimmed(fields.invitationId))) {
    return invalid("Choose a pending invitation (organizations.invitations).");
  }
  if (kind === "org_request_join" &&
    !rows(section.joinable).some((entry) => entry.organizationId === organizationId && entry.requestedToday !== true)) {
    return invalid("Choose an organization from organizations.joinable that the visitor has not asked to join today.");
  }
  if (kind === "org_admit" &&
    !mine.some((org) => rows(org.joinRequests).some((entry) => entry.requestId === trimmed(fields.requestId)))) {
    return invalid("Choose a pending join request (organizations.mine[].joinRequests).");
  }
  if (kind === "org_withdraw_contribution" &&
    !mine.some((org) => rows(row(org.findings)?.open).some((entry) =>
      entry.contributionId === trimmed(fields.contributionId) && entry.you === true))) {
    return invalid("Choose one of the visitor's open contributions (organizations.mine[].findings.open where you is true).");
  }
  if (kind === "org_challenge_claim" &&
    !mine.some((org) => org.organizationId === organizationId && rows(row(org.findings)?.open).some((entry) =>
      entry.contributionId === trimmed(fields.contributionId) && entry.status === "open" && entry.you !== true &&
      !rows(entry.challenges).some((challenge) => challenge.you === true)))) {
    return invalid("Choose another member's open claim the visitor has not challenged (organizations.mine[].findings.open where you is false).");
  }
  if (kind === "org_answer_challenge" &&
    !mine.some((org) => rows(row(org.findings)?.open).some((entry) => entry.you === true &&
      rows(entry.challenges).some((challenge) => challenge.challengeId === trimmed(fields.challengeId) && challenge.answer === null)))) {
    return invalid("Choose an unanswered challenge to one of the visitor's own claims (organizations.mine[].findings.open[].challenges).");
  }
  return null;
}
