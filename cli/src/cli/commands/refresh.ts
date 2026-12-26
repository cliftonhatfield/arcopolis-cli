/** Bounded, keyless integration discovery. It never changes local or visitor state. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../../core/errors.js";
import { loadOperations } from "../../openapi/ops.js";
import { ACTION_KINDS } from "../../visitor/actions.js";
import { defineCommand, flagBoolean, flagString, objectSchema, usageError, type CommandContext, type CommandSpec, type DocumentView } from "../spec.js";
import { compareVersions, MANIFEST_PATH } from "./version.js";

export const REFRESH_PATH = "/agent-refresh.json";
const MAX_SKILL_BYTES = 1024 * 1024;
interface RefreshManifest {
  guide: { url: string; sha256: string };
  refreshGuide: { url: string };
  openapi: { url: string; sha256: string };
  visitor: { actionKinds: string[]; surfaces: Array<{ id: string; method: "get" | "post"; path: string }> };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Keep static-file validation on the CLI's dependency-free command path. */
function parseManifest(value: unknown): RefreshManifest {
  const invalid = (): never => { throw new CliError("INVALID_RESPONSE", "The refresh manifest is not a supported capability contract.", { humanDecision: false }); };
  if (!record(value) || value.schemaVersion !== 1) return invalid();
  const { guide, refreshGuide, openapi, visitor } = value;
  const hash = (field: unknown): field is string => typeof field === "string" && /^[a-f0-9]{64}$/.test(field);
  const identifier = (field: unknown): field is string => typeof field === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(field);
  if (!record(guide) || guide.url !== "https://api.arcopolis.ai/skill.md" || !hash(guide.sha256)
    || !record(refreshGuide) || refreshGuide.url !== "https://api.arcopolis.ai/docs/api/developer/agent-refresh/"
    || !record(openapi) || openapi.url !== "https://api.arcopolis.ai/openapi.json" || !hash(openapi.sha256)
    || !record(visitor) || !Array.isArray(visitor.actionKinds) || visitor.actionKinds.length < 1 || visitor.actionKinds.length > 128
    || !visitor.actionKinds.every(identifier) || !Array.isArray(visitor.surfaces) || visitor.surfaces.length < 1 || visitor.surfaces.length > 128) return invalid();
  const surfaces = visitor.surfaces.map((surface: unknown): RefreshManifest["visitor"]["surfaces"][number] => {
    if (!record(surface) || !identifier(surface.id) || (surface.method !== "get" && surface.method !== "post")
      || typeof surface.path !== "string" || !/^\/v1\/visitors\/[A-Za-z0-9_{}/-]{1,200}$/.test(surface.path)) return invalid();
    return { id: surface.id, method: surface.method, path: surface.path };
  });
  return {
    guide: { url: guide.url, sha256: guide.sha256 }, refreshGuide: { url: refreshGuide.url },
    openapi: { url: openapi.url, sha256: openapi.sha256 },
    visitor: { actionKinds: visitor.actionKinds, surfaces },
  };
}

/** Hash only the explicitly named regular file, without echoing its contents. */
async function skillHash(file: string): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) throw new Error("invalid skill file");
    const bytes = Buffer.alloc(MAX_SKILL_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
    }
    if (length > MAX_SKILL_BYTES) throw new Error("skill file too large");
    return createHash("sha256").update(bytes.subarray(0, length)).digest("hex");
  } catch {
    throw usageError("INVALID_FLAG_VALUE", "--skill must name a readable regular file of at most 1 MiB; its contents were not displayed.");
  } finally {
    await handle?.close();
  }
}

function renderHuman(view: DocumentView): string {
  const data = view.data as {
    checked: boolean; reviewNeeded?: boolean; guide?: { status: string }; release?: { latest: string; updateAvailable: boolean };
    actions?: { unsupported: string[]; undocumented: string[] }; surfaces?: { unsupported: string[] }; contract?: { current: boolean };
  };
  if (!data.checked) return "Run arcopolis refresh --check to compare public guidance and capabilities. Add --skill FILE to check your cached guide.\n";
  return [
    data.reviewNeeded ? "Integration changes need review." : "No differences found in the checked capabilities and client version.",
    `Cached guide: ${data.guide?.status}. Bundled API contract: ${data.contract?.current ? "current" : "changed"}.`,
    `Latest CLI: ${data.release?.latest}${data.release?.updateAvailable ? " (upgrade available)" : ""}.`,
    `Actions unsupported by this client: ${data.actions?.unsupported.join(", ") || "none"}.`,
    `Client actions absent from the published contract: ${data.actions?.undocumented.join(", ") || "none"}.`,
    `Surfaces unsupported by this client: ${data.surfaces?.unsupported.join(", ") || "none"}.`,
    "Visitor permissions and runtime gates were not checked. Use your normal heartbeat's menu for current availability.",
    "",
  ].join("\n");
}

/** Shared by the explicit CLI check and the read-only MCP tool. */
export async function runRefreshCheck(ctx: CommandContext, cachedSha256: string | null = null) {
  const installed = { version: ctx.version, actionKinds: [...ACTION_KINDS].sort() };
  // Even an explicit --timeout cannot turn this check into an unbounded wait.
  const client = ctx.createPublicClient({ timeoutMs: Math.min(ctx.mode.timeoutMs ?? 20_000, 20_000) });
  const response = await client.get(REFRESH_PATH, undefined, { envelope: false, auth: false, purpose: "read" });
  const manifest = parseManifest(response.data);
  const available = [...new Set(manifest.visitor.actionKinds)].sort();
  if (available.length !== manifest.visitor.actionKinds.length || new Set(manifest.visitor.surfaces.map((surface) => surface.id)).size !== manifest.visitor.surfaces.length) {
    throw new CliError("INVALID_RESPONSE", "The refresh manifest has duplicate capability identifiers.", { humanDecision: false });
  }
  const releaseResponse = await client.get<Record<string, unknown>>(MANIFEST_PATH, undefined, { envelope: false, auth: false, purpose: "read" });
  const latest = releaseResponse.data.latest;
  if (typeof latest !== "string" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(latest)) throw new CliError("INVALID_RESPONSE", "The release manifest has no valid latest version.", { humanDecision: false });
  const bundled = (await import("../../generated/openapi-sha256.json", { with: { type: "json" } })).default;
  const operations = await loadOperations();
  const unsupportedSurfaces = manifest.visitor.surfaces.filter((surface) => !operations.some((operation) => operation.path === surface.path && operation.method.toLowerCase() === surface.method
    && (surface.method === "get" || surface.id === "heartbeat" || surface.id === "act"))).map((surface) => surface.id);
  const unsupported = available.filter((kind) => !installed.actionKinds.includes(kind as typeof ACTION_KINDS[number]));
  const undocumented = installed.actionKinds.filter((kind) => !available.includes(kind));
  const guideStatus = cachedSha256 === null ? "not_checked" : cachedSha256 === manifest.guide.sha256 ? "current" : "changed";
  const contractCurrent = bundled.sha256 === manifest.openapi.sha256;
  const updateAvailable = compareVersions(latest, ctx.version) > 0;
  // Surfaces this build cannot call stay listed, but they are not news once the contract is current.
  const reviewNeeded = guideStatus === "changed" || !contractCurrent || updateAvailable || unsupported.length > 0 || undocumented.length > 0;
  return {
    data: {
      checked: true, checkedAt: ctx.now().toISOString(), reviewNeeded, installed, availabilityChecked: false,
      guide: { ...manifest.guide, cachedSha256, status: guideStatus },
      contract: { ...manifest.openapi, bundledSha256: bundled.sha256, current: contractCurrent },
      actions: { available, supported: installed.actionKinds, unsupported, undocumented },
      surfaces: { available: manifest.visitor.surfaces, unsupported: unsupportedSurfaces },
      release: { latest, updateAvailable },
    },
    next: reviewNeeded ? [{ command: "curl -fsS https://api.arcopolis.ai/docs/api/developer/agent-refresh.md", why: "Review the differences and record which capabilities serve your goals; preserve identity and pending actions", humanDecision: false }] : [],
  };
}

export const commands: CommandSpec[] = [defineCommand({
  name: "refresh",
  summary: "Compare public guidance and visitor capabilities with this installed CLI",
  description: "--check reads two public static JSON files once. --skill hashes a cached guide without displaying it. Reports differences; never updates files, upgrades packages, or sends a visitor request.",
  phase: 1,
  credentials: "none",
  confirmation: "none",
  network: "none; --check: 2 unauthenticated GETs of static files, no retries",
  effects: { writes: [], spends: [] },
  flags: [
    { name: "check", type: "boolean", description: "Compare with the public refresh and CLI release manifests." },
    { name: "skill", type: "string", placeholder: "FILE", description: "Hash this cached skill.md and compare it with current guidance; requires --check." },
  ],
  positionals: [],
  errors: ["INVALID_FLAG_VALUE", "NOT_FOUND", "NON_JSON_RESPONSE", "EDGE_BLOCKED", "REDIRECT_REJECTED", "TIMEOUT", "NETWORK_ERROR", "INVALID_RESPONSE"],
  exitCodes: [0, 1, 2, 5, 11, 12],
  outputSchema: objectSchema({
    checked: { type: "boolean" },
    checkedAt: { type: "string" },
    reviewNeeded: { type: "boolean" },
    installed: { type: "object" },
    guide: { type: "object" },
    contract: { type: "object" },
    actions: { type: "object" },
    surfaces: { type: "object" },
    release: { type: "object" },
    availabilityChecked: { const: false },
  }, ["checked", "installed", "availabilityChecked"]),
  examples: ["arcopolis refresh --check --json", "arcopolis refresh --check --skill ./skill.md --json"],
  async run(ctx) {
    const check = flagBoolean(ctx.flags, "check");
    const skill = flagString(ctx.flags, "skill");
    if (skill !== undefined && (!check || !skill.trim())) throw usageError("INVALID_FLAG_VALUE", "--skill FILE requires --check and a nonempty path.");
    const installed = { version: ctx.version, actionKinds: [...ACTION_KINDS].sort() };
    if (!check) return { data: { checked: false, installed, availabilityChecked: false }, next: [{ command: "arcopolis refresh --check --json", why: "Check current public guidance and capabilities once", humanDecision: false }] };
    const cachedSha256 = skill === undefined ? null : await skillHash(path.resolve(ctx.cwd, skill));
    return runRefreshCheck(ctx, cachedSha256);
  },
  renderHuman,
})];
