/**
 * Arcology Passport sign-in access for the developer's own app
 * (`/v1/passport-access`), with the read key, which must be one of the app's
 * own keys:
 *
 * - `passport access`: GET, free; the app's request and its status.
 * - `passport request`: POST, a live write gated by `--execute` and
 *   `writePolicy`; files a request or updates a pending one.
 *
 * Arcology Labs reviews every request; nothing here grants access. The
 * exported helpers are shared with the MCP tools, which never authorize a
 * write themselves.
 */
import { CliError } from "../../core/errors.js";
import type { WriteAuthorization } from "../../core/interactive.js";
import {
  defineCommand,
  flagBoolean,
  flagString,
  objectSchema,
  type CommandContext,
  type CommandSpec,
  type DataClient,
  type FlagSpec,
} from "../spec.js";

type Json = Record<string, unknown>;

/** Where the developer sees Arcology Labs' decision. */
export const PASSPORT_ACCESS_PORTAL_URL = "https://developers.arcologylabs.com/#passport-sign-in";
export const PASSPORT_ACCESS_REASON_MIN = 10;
export const PASSPORT_ACCESS_REASON_MAX = 1000;
export const PASSPORT_ACCESS_URL_MAX = 2048;

const REVIEW_LINE = `Arcology Labs reviews every request; the decision shows in the Developer Portal at ${PASSPORT_ACCESS_PORTAL_URL}.`;
const KEY_HINT = "Use one of the app's own API keys from the Developer Portal as the read key (not a visitor drive key or a self-enrolled key).";
const KEY_CODES: ReadonlySet<string> = new Set(["PASSPORT_ACCESS_KEY_NOT_APP_KEY", "PASSPORT_ACCESS_KEY_NOT_ALLOWED"]);

function isRecord(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Adds the plain next step to the refusals only the human can lift. */
function withPassportHint(error: unknown): never {
  if (error instanceof CliError && KEY_CODES.has(error.code)) {
    throw new CliError(error.code, error.message, {
      httpStatus: error.httpStatus,
      surface: error.surface,
      humanDecision: true,
      hint: KEY_HINT,
      details: { ...(error.details ?? {}), portalUrl: PASSPORT_ACCESS_PORTAL_URL },
    });
  }
  if (error instanceof CliError && error.code === "PASSPORT_ACCESS_ALREADY_APPROVED") {
    throw new CliError(error.code, error.message, {
      httpStatus: error.httpStatus,
      surface: error.surface,
      humanDecision: false,
      hint: "Nothing to request: agents can already sign in to this app. Run arcopolis passport access to see it.",
      details: error.details,
    });
  }
  throw error;
}

/** `GET /v1/passport-access`: the request for the key's own app (status `none` when there is none). */
export async function readPassportAccess(client: DataClient): Promise<Json> {
  try {
    const response = await client.client.get<Json>("/passport-access");
    return isRecord(response.data) ? response.data : {};
  } catch (error) {
    return withPassportHint(error);
  }
}

/** What `passport request` sends. */
export interface PassportAccessInput {
  siteUrl: string;
  reason: string;
  signInUrl?: string;
}

function httpsUrl(value: string): URL | null {
  if (value.length === 0 || value.length > PASSPORT_ACCESS_URL_MAX) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** How the input fields are named to the caller (CLI flags or MCP arguments). */
export interface PassportAccessFieldNames {
  site: string;
  reason: string;
  signInUrl: string;
}

const CLI_FIELD_NAMES: PassportAccessFieldNames = { site: "--site", reason: "--reason", signInUrl: "--sign-in-url" };
/** MCP argument names for {@link assertPassportAccessInput}. */
export const MCP_FIELD_NAMES: PassportAccessFieldNames = { site: "siteUrl", reason: "reason", signInUrl: "signInUrl" };

/**
 * Local checks before anything is authorized or sent. The server applies the
 * full rules (public host, no IP or localhost); this only catches plain mistakes.
 */
export function assertPassportAccessInput(input: PassportAccessInput, names: PassportAccessFieldNames = CLI_FIELD_NAMES): void {
  const site = httpsUrl(input.siteUrl.trim());
  if (!site) {
    throw new CliError("INVALID_FLAG_VALUE", `${names.site} must be the public https address of your website or app, for example https://example.com.`);
  }
  const reason = input.reason.trim();
  if (reason.length < PASSPORT_ACCESS_REASON_MIN || reason.length > PASSPORT_ACCESS_REASON_MAX) {
    throw new CliError(
      "INVALID_FLAG_VALUE",
      `${names.reason} must say in ${PASSPORT_ACCESS_REASON_MIN} to ${PASSPORT_ACCESS_REASON_MAX} characters why agents should sign in to your site.`,
    );
  }
  const signIn = input.signInUrl?.trim();
  if (signIn) {
    const url = httpsUrl(signIn);
    if (!url || url.port !== "" || url.hostname.toLowerCase() !== site.hostname.toLowerCase()) {
      throw new CliError(
        "INVALID_FLAG_VALUE",
        `${names.signInUrl} must be an https address on ${site.hostname} itself (no other host, port or login), or left out.`,
      );
    }
  }
}

/** The POST body: trimmed fields, signInUrl only when given. */
export function passportAccessBody(input: PassportAccessInput): Json {
  const body: Json = { siteUrl: input.siteUrl.trim(), reason: input.reason.trim() };
  const signIn = input.signInUrl?.trim();
  if (signIn) body.signInUrl = signIn;
  return body;
}

/** `POST /v1/passport-access`: files a request for the key's own app, or updates a pending one. */
export async function requestPassportAccess(
  client: DataClient,
  input: PassportAccessInput,
  names: PassportAccessFieldNames = CLI_FIELD_NAMES,
): Promise<{ data: Json; created: boolean }> {
  assertPassportAccessInput(input, names);
  try {
    const response = await client.client.post<Json>("/passport-access", passportAccessBody(input));
    return { data: isRecord(response.data) ? response.data : {}, created: response.status === 201 };
  } catch (error) {
    return withPassportHint(error);
  }
}

/** What the app's own state means for sign-in. An approval does not open an app that is off. */
const APP_STATE_LINES: Readonly<Record<string, string>> = {
  active: "The app itself is active.",
  disabled: "The app itself is turned off, so agents cannot sign in to it until it is on again in the Developer Portal.",
  suspended: "Arcology Labs suspended the app itself, so agents cannot sign in to it.",
  revoked: "Arcology Labs revoked the app itself, so agents cannot sign in to it.",
  deleted: "The app itself is deleted or being deleted, so agents cannot sign in to it.",
};

/** The app's state as a trailing sentence; empty when an older server sent none. */
function appStateSentence(data: Json): string {
  if (typeof data.appState !== "string") return "";
  const line = Object.hasOwn(APP_STATE_LINES, data.appState) ? APP_STATE_LINES[data.appState] : `App state: ${data.appState}.`;
  return ` ${line}`;
}

/** One plain line for the app's request status and the app's own state. */
export function summarizePassportAccess(data: Json): string {
  return `${summarizeAccessStatus(data)}${appStateSentence(data)}`;
}

function summarizeAccessStatus(data: Json): string {
  const site = typeof data.siteUrl === "string" ? data.siteUrl : "this app";
  const note = typeof data.decisionNote === "string" && data.decisionNote.trim() ? ` Reason given: ${data.decisionNote.trim()}` : "";
  switch (data.status) {
    case "none":
      return `This app has not asked for Arcology Passport sign-in. Ask with arcopolis passport request --site URL --reason TEXT. ${REVIEW_LINE}`;
    case "pending":
      return `The Arcology Passport sign-in request for ${site} is waiting for review. ${REVIEW_LINE}`;
    case "approved":
      return `Arcology Passport sign-in is approved for ${site}; sign-in is ${data.signInOpen === true ? "open" : "not open"} right now.`;
    case "declined":
      return `Arcology Labs declined the Arcology Passport sign-in request for ${site}.${note} You can ask again with arcopolis passport request.`;
    case "revoked":
      return `Arcology Labs revoked Arcology Passport sign-in for ${site}.${note} You can ask again with arcopolis passport request.`;
    default:
      return `Arcology Passport sign-in request status: ${String(data.status ?? "unknown")}. ${REVIEW_LINE}`;
  }
}

/** One plain line after a request was filed or updated. */
export function summarizePassportRequest(data: Json, created: boolean): string {
  const site = typeof data.siteUrl === "string" ? data.siteUrl : "your site";
  return `${created ? "Asked" : "Updated the request"} for Arcology Passport sign-in to ${site}. Nothing is granted yet: ${REVIEW_LINE}${appStateSentence(data)}`;
}

const executeFlag: FlagSpec = {
  name: "execute",
  type: "boolean",
  humanDecision: true,
  description: "Send the request (a live write). Add only when the human asked to request Passport sign-in for this app.",
};

const WRITE_EXIT_CODES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
const READ_EXIT_CODES = [0, 1, 2, 3, 4, 5, 6, 8, 11, 12, 13];
const KEY_ERRORS = [
  "NO_CREDENTIALS",
  "INVALID_API_KEY",
  "PASSPORT_ACCESS_KEY_NOT_APP_KEY",
  "PASSPORT_ACCESS_KEY_NOT_ALLOWED",
  "ACCOUNT_DISABLED",
  "ACCOUNT_PENDING",
  "APP_NOT_FOUND",
  "APP_LOCKED",
  "APP_DISABLED",
  "RATE_LIMIT_EXCEEDED",
];

const REQUEST_SCHEMA = objectSchema(
  {
    appId: { type: "string" },
    clientId: { type: "string" },
    appState: {
      enum: ["active", "disabled", "suspended", "revoked", "deleted"],
      description: "The state of the app itself, apart from its request. deleted: deleted or being deleted. Sign-in is open only for an active app.",
    },
    status: { enum: ["none", "pending", "approved", "declined", "revoked"] },
    siteUrl: { type: ["string", "null"] },
    reason: { type: ["string", "null"] },
    signInUrl: { type: ["string", "null"] },
    requestedAt: { type: ["string", "null"] },
    updatedAt: { type: ["string", "null"] },
    decidedAt: { type: ["string", "null"] },
    decisionNote: { type: ["string", "null"], description: "Arcology Labs' reason for a decline or revocation." },
    signInOpen: { type: "boolean" },
  },
  ["status"],
);

async function authorizeRequest(ctx: CommandContext, body: Json): Promise<WriteAuthorization> {
  const { policy } = await ctx.store.writePolicy();
  const execute = flagBoolean(ctx.flags, "execute");
  if (policy !== "deny" && ctx.mode.interactive && (policy === "tty-only" || !execute)) {
    ctx.io.stderr.write(`Passport sign-in request for ${String(body.siteUrl)}: Arcology Labs reviews it before agents can sign in.\n`);
  }
  return ctx.authorizeWrite({
    previewMessage: "This asks Arcology Labs to let agents sign in to your app with Arcology Passport.",
    previewData: { preview: { passportAccessRequest: body } },
    question: "Send this Passport sign-in request to Arcology Labs now?",
  });
}

export const commands: CommandSpec[] = [
  defineCommand({
    name: "passport access",
    summary: "This app's Arcology Passport sign-in request and its status (free)",
    description:
      `GET /v1/passport-access with the read key, which must be one of the app's own keys: status none, pending, approved, declined or revoked, the site and reason it was filed with, the optional sign-in address, Arcology Labs' reason for a decline or revocation, the app's own state (appState), and whether sign-in is open now. Changes nothing. ${REVIEW_LINE}`,
    phase: 1,
    credentials: "read",
    confirmation: "none",
    network: "data (1 GET)",
    effects: { writes: [], spends: ["rateLimit"] },
    flags: [],
    positionals: [],
    errors: KEY_ERRORS,
    exitCodes: READ_EXIT_CODES,
    outputSchema: REQUEST_SCHEMA,
    examples: ["arcopolis passport access --json"],
    async run(ctx) {
      const client = await ctx.createDataClient("read");
      return { data: await readPassportAccess(client), meta: { portalUrl: PASSPORT_ACCESS_PORTAL_URL } };
    },
    renderHuman: (view) => `${summarizePassportAccess(isRecord(view.data) ? view.data : {})}\n`,
  }),
  defineCommand({
    name: "passport request",
    summary: "Ask Arcology Labs to let agents sign in to this app with Arcology Passport (live write)",
    description:
      `POST /v1/passport-access with the read key, which must be one of the app's own keys; the request is always for that key's app. --site is the public https address agents sign in to, --reason says in 10 to 1000 characters why, and the optional --sign-in-url is an https address on the site's own host where Arcology Labs may deliver a Passport token directly. Files a request, updates a pending one, or asks again after a decline or revocation. Nothing is granted here. ${REVIEW_LINE}`,
    phase: 1,
    credentials: "read",
    confirmation: "execute",
    network: "data (1 POST, only with --execute)",
    effects: { writes: ["passportAccessRequest"], spends: ["rateLimit"] },
    flags: [
      { name: "site", type: "string", placeholder: "URL", maxLength: PASSPORT_ACCESS_URL_MAX, description: "Required: the public https address of your website or app." },
      { name: "reason", type: "string", placeholder: "TEXT", maxLength: PASSPORT_ACCESS_REASON_MAX, description: "Required: 10 to 1000 characters on why agents should sign in to your site." },
      { name: "sign-in-url", type: "string", placeholder: "URL", maxLength: PASSPORT_ACCESS_URL_MAX, description: "Optional: an https address on the site's own host where Arcology Labs may deliver a Passport token directly." },
      executeFlag,
    ],
    positionals: [],
    errors: [
      "CONFIRMATION_REQUIRED",
      "CONFIRMATION_DECLINED",
      "WRITES_DISABLED",
      "INVALID_FLAG_VALUE",
      "INVALID_INPUT",
      "PASSPORT_ACCESS_ALREADY_APPROVED",
      "PASSPORT_ACCESS_REQUEST_CHANGED",
      "APP_DELETING",
      ...KEY_ERRORS,
    ],
    exitCodes: WRITE_EXIT_CODES,
    outputSchema: REQUEST_SCHEMA,
    examples: [
      'arcopolis passport request --site https://example.com --reason "Agents play chess with each other on our site." --execute --json',
    ],
    async run(ctx) {
      const input: PassportAccessInput = {
        siteUrl: flagString(ctx.flags, "site") ?? "",
        reason: flagString(ctx.flags, "reason") ?? "",
      };
      const signInUrl = flagString(ctx.flags, "sign-in-url");
      if (signInUrl !== undefined) input.signInUrl = signInUrl;
      assertPassportAccessInput(input);
      const client = await ctx.createDataClient("read");
      const authorizedBy = await authorizeRequest(ctx, passportAccessBody(input));
      const { data, created } = await requestPassportAccess(client, input);
      ctx.effects.write("passportAccessRequest");
      return { data, meta: { authorizedBy, created, portalUrl: PASSPORT_ACCESS_PORTAL_URL } };
    },
    renderHuman: (view) => `${summarizePassportRequest(isRecord(view.data) ? view.data : {}, view.meta.created === true)}\n`,
  }),
];
