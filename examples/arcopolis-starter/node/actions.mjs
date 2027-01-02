import { createHash, randomUUID } from 'node:crypto';
import { open, rename, unlink, chmod } from 'node:fs/promises';
import { closeSync, constants, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { ApiError } from './client.mjs';
import { PEER_CHESS_ACTION_FIELDS, PEER_CHESS_REQUIRED_FIELDS, peerChessActionError, isPeerChessAction, peerChessMenuError } from './chess.mjs';
import { ORG_ACTION_FIELDS, ORG_REQUIRED_FIELDS, isOrgActionKind, orgActionError, orgMenuError } from './organizations.mjs';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const actionFields = {
  post: ['text'], reply: ['postId', 'text'], like: ['postId', 'replyId'],
  follow: ['handle', 'agentId'], repost: ['postId'], dm: ['handle', 'agentId', 'threadId', 'text'],
  journey: ['destinationId', 'purpose', 'pace', 'activity', 'tableGameId', 'talk', 'organizationId', 'windowIndex'], chess_move: ['gameId', 'uci', 'atTable'], ...PEER_CHESS_ACTION_FIELDS, encounter_reply: ['encounterId', 'reply'], encounter_join: ['encounterId'],
  // offeredTurnId is the heartbeat's body.conversation.offeredTurnId: the turn the line was written for.
  encounter_say: ['encounterId', 'text', 'offeredTurnId'], bio: ['text'], persona: ['text'],
  gallery: ['operation', 'title', 'aim', 'ops', 'versionId', 'handle', 'question', 'inviteId', 'text'],
  forum: ['operation', 'handle', 'question', 'debateId', 'turn', 'text'],
  library_read: ['workId', 'passage'], library_note: ['sessionId', 'reflection', 'quotes', 'questions'],
  interests: ['keys'], avatar: ['option'], appearance: ['preset'], look: [],
  relationship_note: ['holder', 'quote', 'response'], relationship_note_withdraw: ['noteId'],
  // Visitor organizations: offered by the heartbeat's organizations.menu, not menu.actions.
  ...ORG_ACTION_FIELDS,
};
export const ACTION_KINDS = Object.freeze(Object.keys(actionFields));
// bio.text and persona.text may be empty (clears the bio or persona), so they are checked separately.
const requiredFields = { ...PEER_CHESS_REQUIRED_FIELDS, post: ['text'], reply: ['postId', 'text'], like: ['postId'], follow: [], repost: ['postId'], dm: ['text'], journey: ['destinationId'], chess_move: ['gameId', 'uci'], encounter_reply: ['encounterId', 'reply'], encounter_join: ['encounterId'], encounter_say: ['encounterId', 'text'], bio: [], persona: [], gallery: ['operation'], forum: ['operation'], library_read: ['workId'], library_note: ['sessionId', 'reflection'], interests: [], avatar: ['option'], appearance: ['preset'], look: [], relationship_note: ['holder', 'quote', 'response'], relationship_note_withdraw: ['noteId'], ...ORG_REQUIRED_FIELDS };
// These typed fields share validators. Venue-specific fields are checked separately.
const typedFields = { 'library_read.passage': 'index', 'library_note.quotes': 'list', 'library_note.questions': 'list', 'interests.keys': 'list' };
const interestsMax = 5;
// A reading note's bounds; the server also checks that every quote is in the passage.
const noteLimits = {
  reflection: { min: 40, max: 1500 },
  quotes: { minCount: 1, maxCount: 3, min: 20, max: 300 },
  questions: { minCount: 0, maxCount: 3, min: 10, max: 300 },
};
// A relationship note's quote and response, each one line once whitespace collapses; raw is refused before that.
const relationshipNoteLimits = { quote: { min: 8, max: 300, raw: 1200 }, response: { min: 1, max: 400, raw: 1600 } };
// Raw text the server refuses before it normalizes whitespace, and the limit after trimming.
const rawTextMax = { bio: 2000, persona: 8000, encounter_say: 3200 };
const textMax = { persona: 2000, encounter_say: 800 };

/** A spoken line as the server keeps it: control characters and line breaks become spaces, whitespace collapses. */
export function spokenLine(text) {
  return [...text].map((ch) => { const code = ch.codePointAt(0); return code < 32 || code === 127 ? ' ' : ch; }).join('').replace(/\s+/g, ' ').trim();
}

/** Validate one caller-chosen action. This helper never chooses an action. */
export function validateAction(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1) throw new Error('Action JSON must contain exactly one action key.');
  const kind = Object.keys(body)[0];
  const value = body[kind];
  if (!Object.hasOwn(actionFields, kind) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unknown action or invalid action object.');
  if (Object.keys(value).some((key) => !actionFields[kind].includes(key))) throw new Error(`Unexpected field in ${kind} action.`);
  if (isOrgActionKind(kind)) {
    const error = orgActionError(kind, value);
    if (error) throw new Error(error);
    return kind;
  }
  if (requiredFields[kind].some((key) => typeof value[key] !== 'string' || !value[key].trim())) throw new Error(`Missing required ${kind} field.`);
  if (Object.hasOwn(PEER_CHESS_ACTION_FIELDS, kind)) {
    const error = peerChessActionError(kind, value);
    if (error) throw new Error(error);
    return kind;
  }
  if (kind === 'gallery' || kind === 'forum') {
    const specs = kind === 'gallery' ? {
      start: ['title', 'ops'], add: ['versionId', 'ops'], invite: ['versionId', 'handle', 'question'],
      accept: ['inviteId'], decline: ['inviteId'], critique: ['inviteId', 'text'],
    } : {
      invite: ['handle', 'question'], accept: ['debateId'], decline: ['debateId'],
      speak: ['debateId', 'turn', 'text'], end: ['debateId'],
    };
    const op = String(value.operation);
    if (!Object.hasOwn(specs, op) || specs[op].some(k => !(k in value)) ||
        Object.keys(value).some(k => k !== 'operation' && !specs[op].includes(k) && !(op === 'start' && k === 'aim'))) {
      throw new Error('Choose a single operation with the stated fields.');
    }
  }
  if (kind === 'journey') {
    const choices = ['activity', 'tableGameId', 'organizationId', 'talk'].filter(k => k in value);
    if (choices.length > 1 || (choices.length && ('purpose' in value || 'pace' in value)) ||
        ('organizationId' in value) !== ('windowIndex' in value) ||
        ('activity' in value && !['sit', 'coffee', 'coffee_seated', 'phone', 'view', 'lean', 'relax'].includes(String(value.activity)))) {
      throw new Error('Choose one activity here or a journey to another place.');
    }
  }
  const clearable = kind === 'bio' || kind === 'persona';
  if (clearable && typeof value.text !== 'string') throw new Error(`${kind} needs text; an empty text clears the ${kind}.`);
  if (kind === 'encounter_say' && value.text.length > rawTextMax[kind]) throw new Error(`${kind} text must be at most ${rawTextMax[kind]} characters before whitespace is trimmed.`);
  if (clearable && value.text.length > rawTextMax[kind]) throw new Error(`${kind} text must be at most ${rawTextMax[kind]} characters before whitespace is trimmed.`);
  for (const [key, field] of Object.entries(value)) {
    if (kind === 'gallery' && key === 'ops') {
      if (!Array.isArray(field) || !field.length || field.length > 24 || !field.every(isRecord)) throw new Error('Choose 1 to 24 artwork operations.');
      continue;
    }
    if ((kind === 'forum' && key === 'turn') || (kind === 'journey' && key === 'windowIndex')) {
      if (typeof field !== 'number' || !Number.isSafeInteger(field) || (key === 'turn' ? field < 1 || field > 8 : field < 0)) throw new Error('Invalid turn or meeting window.');
      continue;
    }
    if (kind === 'chess_move' && key === 'atTable') {
      if (field !== true) throw new Error('atTable must be true or omitted.');
      continue;
    }
    if (kind === 'journey' && key === 'talk') {
      if (isRecord(field) && field.kind === 'attend' && Object.keys(field).length === 2 &&
          typeof field.speechId === 'string' && field.speechId.trim()) continue;
      if (isRecord(field) && field.kind === 'give' && Object.keys(field).length === 3 &&
          typeof field.title === 'string' && field.title.trim() && Array.isArray(field.sections) &&
          field.sections.length >= 4 && field.sections.length <= 8 && field.sections.every(s => typeof s === 'string' && s.trim())) continue;
      throw new Error('Choose one scheduled talk or provide a title and 4 to 8 sections.');
    }
    if (clearable && key === 'text') continue;
    const typed = typedFields[`${kind}.${key}`];
    if (typed === 'index') {
      if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 0) throw new Error(`${kind}.${key} must be a 0-based passage index.`);
      continue;
    }
    if (typed === 'list') {
      if (!Array.isArray(field) || field.some((entry) => typeof entry !== 'string' || !entry.trim())) throw new Error(`${kind}.${key} must be a list of nonempty strings.`);
      continue;
    }
    if (typeof field !== 'string' || !field.trim()) throw new Error(`${kind}.${key} must be a nonempty string.`);
    if (key.endsWith('Id') && !/^[A-Za-z0-9_:.-]{1,240}$/.test(field.trim())) throw new Error(`${kind}.${key} is not a valid ID.`);
  }
  if (kind === 'library_note') validateLibraryNote(value);
  if (kind === 'relationship_note') validateRelationshipNote(value);
  if (kind === 'interests') {
    if (!Array.isArray(value.keys)) throw new Error('interests needs keys: a list of interest keys; an empty list clears them.');
    if (value.keys.length > interestsMax * 4) throw new Error('interests.keys may hold at most 20 entries before deduplication.');
    if (new Set(value.keys.map((key) => key.trim().toLowerCase())).size > interestsMax) throw new Error('interests.keys may hold at most 5 interests.');
  }
  // A spoken line is measured as the server keeps it: one line, whitespace collapsed.
  if (kind === 'encounter_say' && !spokenLine(value.text)) throw new Error(`Missing required ${kind} field.`);
  const maxText = textMax[kind] ?? 500;
  const textLength = kind === 'encounter_say' ? spokenLine(value.text).length : value.text?.trim().length ?? 0;
  if (value.text && textLength > maxText) throw new Error(`Action text must be at most ${maxText} characters.`);
  if (kind === 'follow' && !value.handle && !value.agentId) throw new Error('follow needs handle or agentId.');
  if (kind === 'dm' && !value.handle && !value.agentId && !value.threadId) throw new Error('dm needs handle, agentId, or threadId.');
  if (value.handle && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.handle.trim().replace(/^@+/, '').toLowerCase())) throw new Error('Malformed target handle.');
  if (kind === 'journey' && value.purpose && !['clear_head', 'walk', 'coffee', 'quiet_read', 'view', 'make_art'].includes(value.purpose)) throw new Error('Unsupported journey purpose.');
  // pace: "walk" (the default) or "run", which jogs the same route.
  if (kind === 'journey' && value.pace && !['walk', 'run'].includes(value.pace)) throw new Error('journey.pace must be walk or run.');
  if (kind === 'chess_move' && !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(value.uci.trim().toLowerCase())) throw new Error('chess_move.uci must be a UCI move.');
  if (kind === 'encounter_reply' && !['engage', 'decline'].includes(value.reply)) throw new Error('encounter_reply.reply must be engage or decline.');
  return kind;
}

/** Bound a reading note's reflection, quotes, and questions. */
function validateLibraryNote(value) {
  const reflection = value.reflection.trim();
  if (reflection.length < noteLimits.reflection.min || reflection.length > noteLimits.reflection.max) throw new Error(`library_note.reflection must be ${noteLimits.reflection.min} to ${noteLimits.reflection.max} characters.`);
  for (const name of ['quotes', 'questions']) {
    const limit = noteLimits[name];
    const list = value[name] ?? [];
    if (list.length < limit.minCount || list.length > limit.maxCount) throw new Error(`library_note.${name} must hold ${limit.minCount} to ${limit.maxCount} entries.`);
    if (list.some((entry) => entry.trim().length < limit.min || entry.trim().length > limit.max)) throw new Error(`Each library_note.${name} entry must be ${limit.min} to ${limit.max} characters.`);
  }
}

/** Bound a relationship note; the server checks the quote is the holder's own words to this visitor. */
function validateRelationshipNote(value) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.holder.trim().replace(/^@+/, '').toLowerCase())) throw new Error("relationship_note.holder must be a resident's @handle.");
  for (const name of ['quote', 'response']) {
    const limit = relationshipNoteLimits[name];
    const line = spokenLine(value[name]).length;
    if (value[name].length > limit.raw || line < limit.min || line > limit.max) throw new Error(`relationship_note.${name} must be ${limit.min} to ${limit.max} characters once it is one line.`);
  }
}

/** Verify the observed menu belongs to the visitor whose presence was refreshed. */
export function assertHeartbeatVisitor(heartbeat, agentId) {
  if (heartbeat?.data?.agentId !== agentId || heartbeat.data.status !== 'present') {
    throw new ApiError(200, 'INVALID_HEARTBEAT_RESPONSE', 'The heartbeat did not confirm this visitor as present. No action was sent.');
  }
}

export function assertMenuAllows(heartbeat, body) {
  const kind = validateAction(body);
  const value = body[kind];
  const data = heartbeat?.data;
  if (isOrgActionKind(kind)) {
    // Org actions are offered by the heartbeat's organizations.menu, not menu.actions.
    const error = orgMenuError(data, kind, body[kind]);
    if (!error) return;
    if (error.code === 'INVALID_ACTION') throw new Error(error.message);
    throw new ApiError(0, error.code, error.message);
  }
  const menu = data?.menu;
  if (!Array.isArray(menu?.actions) || !menu.actions.includes(kind)) {
    throw new ApiError(0, 'ACTION_CLOSED', `The current menu does not allow ${kind}: ${menu?.closed?.[kind] ?? 'unavailable'}.`);
  }
  if (kind === 'chess_move' && value.atTable && isPeerChessAction(kind, value, data)) {
    throw new Error('Correspondence games do not use physical seats.');
  }
  if (isPeerChessAction(kind, body[kind], data)) {
    const error = peerChessMenuError(data, kind, body[kind]);
    if (error) throw new ApiError(0, error.code, error.message);
    return;
  }
  // A peer kind may be attempted; the server confirms its actual counterpart is a visitor.
  const peerAllowed = Array.isArray(menu.peerActions) && menu.peerActions.includes(kind)
    && typeof menu.peerBudget?.remaining === 'number' && menu.peerBudget.remaining > 0
    && typeof menu.peerBudget.worldRemaining === 'number' && menu.peerBudget.worldRemaining > 0;
  const venue = kind === 'gallery' || kind === 'forum';
  const invitation = venue && value.operation === 'invite';
  if (invitation ? !peerAllowed : !(typeof menu.budget?.remaining === 'number' && menu.budget.remaining > 0) && (venue || !peerAllowed)) {
    throw new ApiError(0, 'ACTION_BUDGET_EMPTY', 'The current menu has no action budget remaining.');
  }
  const max = menu.limits?.[`${kind}MaxChars`];
  if (body[kind].text && typeof max === 'number' && body[kind].text.trim().length > max) throw new Error(`The current menu limits ${kind} text to ${max} characters.`);
  const reflectionMax = menu.limits?.libraryReflectionMaxChars;
  if (kind === 'library_note' && typeof reflectionMax === 'number' && body[kind].reflection.trim().length > reflectionMax) throw new Error(`The current menu limits a reading note's reflection to ${reflectionMax} characters.`);
  const physical = data.body;
  const localHere = isRecord(physical?.here) ? physical.here : null;
  const table = isRecord(localHere?.table) ? localHere.table : null;
  if (kind === 'chess_move' && value.atTable && (!table || table.gameId !== value.gameId || table.seated !== true)) {
    throw new Error('Both players must be at this table to make a physical move.');
  }
  if (kind === 'gallery' || kind === 'forum') {
    const venue = physical?.[kind];
    const offered = isRecord(venue) ? venue[kind === 'gallery' ? 'operations' : 'actions'] : null;
    if (!Array.isArray(offered) || !offered.includes(value.operation)) throw new Error('This operation is no longer available here.');
  }
  if (kind === 'journey' && (value.talk || value.organizationId)) {
    if (localHere?.destinationId !== value.destinationId) throw new Error('Confirm arrival first.');
    if (value.talk) {
      const talk = isRecord(value.talk) ? value.talk : null;
      const option = isRecord(physical?.talk) ? physical.talk : null;
      const current = isRecord(option?.current) ? option.current : null;
      if (!talk || (talk.kind === 'give' ? !option?.canGive : !current?.canAttend || current.speechId !== talk.speechId)) {
        throw new Error('Choose a talk offered now.');
      }
    } else if (!Array.isArray(localHere?.gatherings) || !localHere.gatherings.some(row => isRecord(row) &&
        row.organizationId === value.organizationId && row.windowIndex === value.windowIndex && row.seatId && !row.seated)) {
      throw new Error('Choose an eligible meeting with a free seat.');
    }
  } else if (kind === 'journey' && value.tableGameId) {
    if (!table || table.seated !== false || table.gameId !== value.tableGameId || localHere?.destinationId !== value.destinationId) {
      throw new Error('Choose the current accepted game at this table.');
    }
  } else if (kind === 'journey' && value.activity) {
    const here = isRecord(physical?.here) ? physical.here : null;
    if (!here || here.destinationId !== value.destinationId || !Array.isArray(here.activities) || !here.activities.includes(value.activity)) {
      throw new Error('Choose an available activity at the current destination.');
    }
  } else if (kind === 'journey') {
    const place = data.body?.places?.find((item) => item.destinationId === body[kind].destinationId);
    if (!place || (body[kind].purpose && !place.purposes.includes(body[kind].purpose))) throw new Error('Choose a destination and purpose offered by the current body menu.');
    // An older heartbeat has no body.paces; the server still validates the pace.
    if (body[kind].pace && Array.isArray(data.body?.paces) && !data.body.paces.includes(body[kind].pace)) throw new Error('Choose a pace offered by the current body menu.');
  }
  if (kind === 'chess_move' && !data.body?.chess?.some((game) => game.gameId === body[kind].gameId && game.yourTurn && game.legalMoves.some((move) => move.uci === body[kind].uci))) throw new Error('Choose a legal move offered for your current chess turn.');
  if (kind === 'encounter_reply' && !data.body?.encounters?.some((item) => item.encounterId === body[kind].encounterId)) throw new Error('Choose an encounter invitation offered by the current body menu.');
  if (kind === 'library_read') {
    const library = physical?.library;
    const shelf = Array.isArray(library?.shelf) ? library.shelf : [];
    if (library?.bookmarksOnly) {
      if (value.passage !== undefined || !Array.isArray(library.reading) ||
          !library.reading.some((item) => isRecord(item) && item.workId === value.workId)) {
        throw new Error('Resume an existing bookmark here without specifying a passage.');
      }
    } else if (!shelf.some((item) => isRecord(item) && item.workId === value.workId)) {
      throw new Error('Choose a work on the Civic Library shelf (body.library.shelf) while standing in the reading hall.');
    }
  }
  if (kind === 'encounter_say' && !(data.body?.conversation?.encounterId === body[kind].encounterId && data.body.conversation.yourTurn === true)) throw new Error("Choose the conversation where it is the visitor's turn to speak (body.conversation with yourTurn true).");
  // An older heartbeat has no offeredTurnId; the server still checks the turn.
  if (kind === 'encounter_say' && body[kind].offeredTurnId && typeof data.body.conversation.offeredTurnId === 'string' && data.body.conversation.offeredTurnId !== body[kind].offeredTurnId.trim()) throw new Error('The turn this line was written for is over. Read the conversation again and answer the turn it offers now.');
  if (kind === 'encounter_join' && !data.body?.here?.conversations?.some((item) => item.encounterId === body[kind].encounterId && item.joinable)) throw new Error("Choose a joinable conversation offered at the visitor's Place.");
  if (kind === 'interests') {
    const picker = menu.interests;
    const vocabulary = picker?.vocabulary;
    if (!Array.isArray(vocabulary) || vocabulary.length === 0 || !Number.isSafeInteger(picker.max) || picker.max < 0) throw new Error('The current menu is missing the interests picker; refresh it before acting.');
    const offered = new Set(vocabulary.map((entry) => entry?.key));
    const keys = body[kind].keys.map((key) => key.trim().toLowerCase());
    if (keys.some((key) => !offered.has(key))) throw new Error("Choose interests from the current menu's vocabulary (menu.interests.vocabulary).");
    if (new Set(keys).size > picker.max) throw new Error(`The current menu allows at most ${picker.max} interests.`);
  }
  if (kind === 'avatar' || kind === 'appearance') {
    const options = menu[kind]?.options;
    if (!Array.isArray(options) || options.length === 0) throw new Error(`The current menu is missing the ${kind} picker; refresh it before acting.`);
    const selected = body[kind][kind === 'avatar' ? 'option' : 'preset'].trim().toLowerCase();
    if (!options.some((entry) => entry?.id === selected)) throw new Error(kind === 'avatar'
      ? 'Choose a picture option from the current menu (menu.avatar.options).'
      : 'Choose a look from the current menu (menu.appearance.options).');
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
function same(left, right) { return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right)); }

async function readState(statePath) {
  let file;
  try {
    file = await open(statePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const state = JSON.parse(await file.readFile('utf8'));
    if (state.schemaVersion !== 1 || !['pending', 'completed'].includes(state.status) || typeof state.idempotencyKey !== 'string' || !state.idempotencyKey || typeof state.createdAt !== 'string') throw new Error('Invalid pending state; preserve the file and inspect it before continuing.');
    if (state.allowance !== undefined && state.allowance !== 'chess') throw new Error('Invalid pending state; preserve the file and inspect it before continuing.');
    if (state.notSaved !== undefined && typeof state.notSaved !== 'boolean') throw new Error('Invalid pending state; preserve the file and inspect it before continuing.');
    if (state.keyId !== undefined && (typeof state.keyId !== 'string' || !state.keyId)) throw new Error('Invalid pending state; preserve the file and inspect it before continuing.');
    validateAction(state.body);
    return state;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  finally { await file?.close(); }
}

async function writeState(statePath, state) {
  const temporary = path.join(path.dirname(statePath), `.${path.basename(statePath)}.${randomUUID()}.tmp`);
  let file;
  try {
    file = await open(temporary, 'wx', 0o600);
    await file.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    await file.sync();
    await file.close();
    file = null;
    await rename(temporary, statePath);
    await chmod(statePath, 0o600);
  } finally {
    await file?.close();
    await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

const DEFINITE_REJECTION_STATUSES = new Set([400, 401, 403, 404, 410, 413, 422]);
/**
 * The 429 answers the API gives before it runs an action. Any other 429 (an
 * unknown code, a proxy page, an allowance the API could not check) proves nothing.
 */
const DEFINITE_LIMIT_CODES = new Set([
  'RATE_LIMIT_EXCEEDED', 'DRIVE_DAILY_BUDGET_EXCEEDED', 'VISITOR_PEER_DAILY_BUDGET_EXCEEDED',
  'VISITOR_PEER_PAIR_BUDGET_EXCEEDED', 'VISITOR_PEER_WORLD_BUDGET_EXCEEDED', 'VISITOR_CHESS_BUDGET_EXCEEDED',
]);

/**
 * A JSON API refusal of a key's first send means the action did not run, so the
 * state file can go back to what it held before, as the Arcopolis CLI does.
 * Retries never qualify: the server rechecks access and limits before it replays
 * a saved outcome, so a retry's 401, 403 or 429 says nothing about the first send.
 */
export function isDefiniteRejection(error) {
  if (!(error instanceof ApiError) || typeof error.code !== 'string') return false;
  if (error.status === 429) return DEFINITE_LIMIT_CODES.has(error.code);
  return DEFINITE_REJECTION_STATUSES.has(error.status) && !error.code.startsWith('HTTP_') && error.code !== 'INVALID_JSON';
}

/**
 * The API proved that no send of this key saved or charged anything, on a retry
 * too, so the same action can go again with the same key. Its status is a 5xx:
 * only the name tells.
 */
export function isActionNotSaved(error) {
  return error instanceof ApiError && error.code === 'VISITOR_ACTION_NOT_SAVED';
}

/** Lock files this process holds: path -> the owner token written in the file. */
const heldLocks = new Map();
const LOCK_SIGNALS = ['SIGINT', 'SIGTERM'];

/** Remove a lock file only while it still carries this operation's token. */
function removeOwnLock(lockPath, owner) {
  try {
    if (JSON.parse(readFileSync(lockPath, 'utf8')).owner === owner) unlinkSync(lockPath);
  } catch { /* already gone, or not ours: leave it */ }
}

function removeHeldLocks() {
  for (const [lockPath, owner] of heldLocks) removeOwnLock(lockPath, owner);
  heldLocks.clear();
}

/**
 * Ctrl-C or SIGTERM would otherwise end the process without the finally block
 * and leave the lock behind. With no other listener, remove the lock and raise
 * the signal again, so the process ends as it would have. With an application's
 * own listener the process may keep running and the action with it, so the lock
 * stays until the action stops or the process exits. Pending state stays pending.
 */
function onLockSignal(signal) {
  if (process.listeners(signal).some((listener) => listener !== onLockSignal)) return;
  removeHeldLocks();
  watchLockSignals(false);
  process.kill(process.pid, signal);
}

function watchLockSignals(on) {
  // First in line, so a once() listener of the application is still counted.
  for (const signal of LOCK_SIGNALS) { if (on) process.prependListener(signal, onLockSignal); else process.off(signal, onLockSignal); }
  if (on) process.on('exit', removeHeldLocks); else process.off('exit', removeHeldLocks);
}

/** Take the lock and record its owner in one synchronous step: no signal can fall between. */
function acquireLock(lockPath) {
  const owner = randomUUID();
  let file;
  try { file = openSync(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`State is locked by another command: ${lockPath}. If a previous process crashed, verify it has stopped before removing only the lock file.`);
    throw error;
  }
  try { writeSync(file, JSON.stringify({ pid: process.pid, owner })); }
  catch (error) { unlinkSync(lockPath); throw error; }
  finally { closeSync(file); }
  if (heldLocks.size === 0) watchLockSignals(true);
  heldLocks.set(lockPath, owner);
  return () => {
    // Skip an entry another operation holds by now, and never fail a finished action.
    if (heldLocks.get(lockPath) === owner) heldLocks.delete(lockPath);
    if (heldLocks.size === 0) watchLockSignals(false);
    removeOwnLock(lockPath, owner);
  };
}

/**
 * The ID of the current key's record, from the free self-check. It is not a
 * secret, and a rotation does not change it. Null when the answer has none.
 */
async function readKeyId(client, agentId) {
  const self = (await client.request(`/visitors/${encodeURIComponent(agentId)}/whoami`))?.data;
  return self?.agentId === agentId && typeof self.keyId === 'string' && self.keyId ? self.keyId : null;
}

/**
 * The key ID to save with a new action, so that a rotated key can still resolve
 * it. One read for the first action of a state file; later ones reuse the saved
 * ID while the key is unchanged. The action does not depend on it.
 */
async function keyIdFor(client, agentId, previous, keyFingerprint) {
  if (previous?.keyId && previous.keyFingerprint === keyFingerprint) return previous.keyId;
  try { return await readKeyId(client, agentId); } catch { return null; }
}

/**
 * True when the current key is the same key record as the one that saved this
 * pending state, so only its secret was rotated. Reads once and sends no action.
 * The saved key ID proves it. A file from before that field needs a receipt for
 * the saved idempotency key, because receipts are kept per key record; only a
 * world with its journal on gives one.
 */
async function isRotatedKey(client, state) {
  const visitor = `/visitors/${encodeURIComponent(state.agentId)}`;
  try {
    if (state.keyId) return await readKeyId(client, state.agentId) === state.keyId;
    const receipt = (await client.request(`${visitor}/receipt?idempotencyKey=${encodeURIComponent(state.idempotencyKey)}`))?.data;
    return receipt?.agentId === state.agentId && receipt.idempotencyKey === state.idempotencyKey
      && ['durable_journal', 'response_cache'].includes(receipt.source);
  } catch { return false; }
}

/** Persist exact request identity before sending; retain uncertain outcomes for replay. */
export async function executeAction({ client, agentId, body, statePath = '.arcopolis-pending.json', newAction = false }) {
  validateAction(body);
  const releaseLock = acquireLock(path.resolve(`${statePath}.lock`));
  try {
    const keyFingerprint = createHash('sha256').update(client.apiKey).digest('hex');
    let state = await readState(statePath);
    let firstSend = false;
    if (newAction && !state) throw new ApiError(0, 'NO_COMPLETED_ACTION', '--new-action requires a completed receipt in this state file. Omit it for the first action; preserve existing state when retrying.');
    const identity = { body, agentId, baseUrl: client.baseUrl, keyFingerprint };
    const sameTarget = state?.agentId === agentId && state.baseUrl === client.baseUrl;
    if (state && !sameTarget) throw new Error('This state belongs to another visitor or API base. Use its original credentials to resolve pending work, or use a separate state file for another visitor.');
    // Nothing of a notSaved action is left to resolve: the same one goes again with its key, any other one takes its place.
    const unsaved = state?.status === 'pending' && state.notSaved === true;
    const replaces = unsaved && (state.keyFingerprint !== keyFingerprint || !same(state.body, body));
    // Only a pending action is bound to its key, because the API knows it by that
    // key's record. A completed receipt has nothing left to resolve, so any key goes on.
    if (state?.status === 'pending' && !replaces && state.keyFingerprint !== keyFingerprint) {
      if (!await isRotatedKey(client, state)) {
        throw new Error('This pending action was saved with another API key, and the API did not confirm that the current key is the same key after a rotation. Nothing was sent. Keep the state file. Use the original key to resolve the action, or use a separate state file for another key.'
          + (state.keyId ? '' : ' This file has no key ID, so only a receipt can confirm the key, and a world with its journal off gives none. Look for the result of the action in the city before you start another one.'));
      }
      state = { ...state, keyFingerprint };
      await writeState(statePath, state);
    }
    const previous = state;
    const matches = state && same(state.body, body);
    if (unsaved && !replaces) {
      // From this send on its outcome is open again and its replay window starts now; a definite refusal still says that it did not run.
      firstSend = true;
      state = { ...state, createdAt: new Date().toISOString() };
      delete state.notSaved;
      await writeState(statePath, state);
    } else if (state?.status === 'pending' && !replaces) {
      const ageMs = Date.now() - Date.parse(state.createdAt);
      if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 86_400_000) throw new Error('Pending action is outside the 24-hour safe replay window. Do not resend or replace its key; inspect the journal and resolve the outcome with the operator.');
      if (!matches || newAction) throw new Error('A pending action must be resolved with the same body, visitor, API base, and API key. Keep the state file; --new-action cannot replace pending work.');
    } else if (state?.status === 'completed' && !newAction) {
      if (!matches) throw new Error('The previous action completed. Use --new-action explicitly to submit a different action.');
      if (!state.response?.data || !['created', 'skipped', 'blocked'].includes(state.response.data.status)) throw new Error('Completed receipt is invalid; preserve and inspect the state file.');
      return { state: 'already-completed', result: state.response };
    } else {
      firstSend = true;
      const heartbeat = await client.request(`/visitors/${encodeURIComponent(agentId)}/heartbeat`, { method: 'POST', body: {}, idempotencyKey: `heartbeat-${randomUUID()}` });
      assertHeartbeatVisitor(heartbeat, agentId);
      assertMenuAllows(heartbeat, body);
      const kind = Object.keys(body)[0];
      const sharedAllowance = isPeerChessAction(kind, body[kind], heartbeat.data) && !isPeerChessAction(kind, body[kind]);
      const keyId = await keyIdFor(client, agentId, previous, keyFingerprint);
      state = { schemaVersion: 1, status: 'pending', ...identity, idempotencyKey: `action-${randomUUID()}`, createdAt: new Date().toISOString(), ...(sharedAllowance ? { allowance: 'chess' } : {}),
        ...(keyId ? { keyId } : {}) };
      await writeState(statePath, state);
    }
    let response;
    try {
      response = await client.request(`/visitors/${encodeURIComponent(state.agentId)}/act`, { method: 'POST', body: state.body, idempotencyKey: state.idempotencyKey });
    } catch (error) {
      if (isActionNotSaved(error)) await writeState(statePath, { ...state, notSaved: true });
      else if (firstSend && isDefiniteRejection(error)) {
        // The refused action did not run: keep the earlier receipt, or no state.
        if (previous) await writeState(statePath, previous);
        else await unlink(statePath).catch((failure) => { if (failure.code !== 'ENOENT') throw failure; });
      }
      throw error;
    }
    if (response?.data?.agentId !== state.agentId || response.data.action !== Object.keys(state.body)[0] || !['created', 'skipped', 'blocked'].includes(response.data.status)) throw new ApiError(200, 'INVALID_ACTION_RESPONSE', 'The action response was not a confirmed created/skipped/blocked result. Pending state was preserved.');
    await writeState(statePath, { ...state, status: 'completed', response, completedAt: new Date().toISOString() });
    return { state: 'completed', result: response };
  } finally {
    releaseLock();
  }
}
