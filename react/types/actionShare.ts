/**
 * Shareable actions — versioned, self-contained (de)serialization.
 *
 * A single {@link Action} is exported to / imported from a small JSON envelope
 * that carries an explicit `kind` marker and a numeric `version`, so the format
 * can evolve without breaking files written by older or newer builds.
 *
 * Everything needed to read and write *every* supported version lives in THIS
 * file: the envelope shape, the per-version parsers (keyed in `VERSION_PARSERS`),
 * and the writer. To add a v2, add a `ShareableActionFileV2` interface and a
 * `parseV2` entry — nothing outside this module needs to change.
 *
 * The module is deliberately React-free and Zotero-free so it can be unit
 * tested in isolation and reused by any entry point (file export, drag & drop,
 * clipboard). Actual file I/O lives in `react/utils/actionShareFile.ts`.
 */

import type { Action, ActionCategory, ActionClient, ActionTargetType } from '@beaver/agent-core/types/actions';
import { getActionClient } from '@beaver/agent-core/types/actions';
import { ZOTERO_PLUGIN_CLIENT_TYPE } from '@beaver/agent-core/protocol/agentProtocol';

// ---------------------------------------------------------------------------
// Format constants
// ---------------------------------------------------------------------------

/** Discriminator stamped on every exported file. */
export const SHAREABLE_ACTION_KIND = 'beaver.action' as const;

/** Current write version. Bump only when the payload shape changes. */
export const SHAREABLE_ACTION_VERSION = 1 as const;

/** File extension (without the dot) for exported actions. */
export const SHAREABLE_ACTION_FILE_EXTENSION = 'beaveraction';

// ---------------------------------------------------------------------------
// Envelope + payload shapes
// ---------------------------------------------------------------------------

/**
 * The subset of {@link Action} fields that define a shareable action. Purely
 * local/runtime fields are intentionally excluded:
 *  - `lastUsed`   — per-machine usage timestamp
 *  - `sortOrder`  — local list ordering, reassigned on import
 *  - `deprecated` — only meaningful for shipped built-ins
 */
export interface ShareableActionPayloadV1 {
    /** The author's action id. Preserved when free, regenerated on collision. */
    id: string;
    title: string;
    text: string;
    description?: string;
    /** Explicit slash-command name (no whitespace). Absent → derived from title. */
    name?: string;
    id_model?: string;
    targets: ActionTargetType[];
    /** Offered for item selections only when it acts on two or more items. */
    multipleItems?: boolean;
    /** Clients this action supports, in the file format's own spelling (see
     *  CLIENT_ID_TO_FILE) — `string`, not `ActionClient`, because a file may
     *  legitimately name a client this build has never heard of. Absent → any
     *  client. Import rejects a file whose list excludes the importing client. */
    client?: string[];
    category?: ActionCategory;
    argumentHint?: string;
}

/** Versioned envelope written to a `.beaveraction` file. */
export interface ShareableActionFileV1 {
    kind: typeof SHAREABLE_ACTION_KIND;
    version: 1;
    /** Free-form provenance (app name/version). Ignored on import. */
    exportedBy?: string;
    action: ShareableActionPayloadV1;
}

/** Union of every supported envelope version. */
export type ShareableActionFile = ShareableActionFileV1;

/** Result of parsing a shareable-action file. `error` is user-facing. */
export type ParseShareableActionResult =
    | { ok: true; action: Action }
    | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/** Build the current-version envelope for an action. */
export const toShareableActionFile = (action: Action): ShareableActionFile => {
    const payload: ShareableActionPayloadV1 = {
        id: action.id,
        title: action.title,
        text: action.text,
        targets: [...action.targets],
        // Stamp the exporting client so the file declares its compatibility,
        // in the file format's own spelling (see CLIENT_ID_TO_FILE).
        client: (action.client ?? [getActionClient()]).map(toFileClientId),
    };
    if (action.description !== undefined) payload.description = action.description;
    if (action.name !== undefined) payload.name = action.name;
    if (action.id_model !== undefined) payload.id_model = action.id_model;
    if (action.category !== undefined) payload.category = action.category;
    if (action.argumentHint !== undefined) payload.argumentHint = action.argumentHint;
    if (action.multipleItems) payload.multipleItems = true;

    return {
        kind: SHAREABLE_ACTION_KIND,
        version: SHAREABLE_ACTION_VERSION,
        exportedBy: 'Beaver',
        action: payload,
    };
};

/** Serialize an action to the JSON text of a `.beaveraction` file. */
export const serializeAction = (action: Action): string =>
    JSON.stringify(toShareableActionFile(action), null, 2);

// ---------------------------------------------------------------------------
// Validation helpers (self-contained — do not depend on actions.ts validators
// so this module fully owns the wire format it accepts)
// ---------------------------------------------------------------------------

const VALID_TARGET_TYPES: ReadonlySet<string> = new Set([
    'items', 'attachment', 'note', 'table', 'collection', 'global',
]);

/**
 * The share format has its own client vocabulary, mapped to and from the runtime
 * `ActionClient` at this boundary.
 *
 * They diverged when the runtime ids were aligned with the connection
 * handshake's `client_type`: the Zotero plugin became `zotero-plugin`, but every
 * shipped build writes and validates against `zotero`, and its parser has no
 * mapping step. Writing the new id would make files exported here fail to import
 * anywhere but the current build — with a message telling the user their Zotero
 * is not a Zotero client. So the file keeps the id it has always had, and the
 * mapping is symmetric: a file round-trips unchanged, and a legacy file imports
 * and re-exports without being silently upgraded.
 *
 * A client with no legacy spelling (`word-addin`) writes its runtime id as-is.
 */
const CLIENT_ID_TO_FILE: Readonly<Partial<Record<ActionClient, string>>> = {
    [ZOTERO_PLUGIN_CLIENT_TYPE]: 'zotero',
};

const FILE_TO_CLIENT_ID: Readonly<Record<string, ActionClient>> = {
    zotero: ZOTERO_PLUGIN_CLIENT_TYPE,
};

/** Runtime client id -> the spelling written into a `.beaveraction` file. */
const toFileClientId = (client: ActionClient): string =>
    CLIENT_ID_TO_FILE[client] ?? client;

/** File client id -> runtime id, leaving ids this build does not know untouched. */
const fromFileClientId = (client: string): string =>
    FILE_TO_CLIENT_ID[client] ?? client;

const isNonEmptyString = (v: unknown): v is string =>
    typeof v === 'string' && v.trim().length > 0;

const isOptionalString = (v: unknown): boolean =>
    v === undefined || typeof v === 'string';

// ---------------------------------------------------------------------------
// Per-version parsers
// ---------------------------------------------------------------------------

type VersionParser = (
    envelope: Record<string, unknown>,
    currentClient: ActionClient,
) => ParseShareableActionResult;

const parseV1: VersionParser = (envelope, currentClient) => {
    const raw = envelope.action;
    if (typeof raw !== 'object' || raw === null) {
        return { ok: false, error: 'The action data is missing or malformed.' };
    }
    const a = raw as Record<string, unknown>;

    if (!isNonEmptyString(a.title)) {
        return { ok: false, error: 'The action is missing a title.' };
    }
    if (!isNonEmptyString(a.text)) {
        return { ok: false, error: 'The action is missing a prompt.' };
    }
    if (
        !Array.isArray(a.targets) ||
        a.targets.length === 0 ||
        !a.targets.every(t => typeof t === 'string' && VALID_TARGET_TYPES.has(t))
    ) {
        return { ok: false, error: 'The action does not target anything Beaver recognizes.' };
    }
    // Open vocabulary: keep unknown categories, reject only malformed ones.
    if (a.category !== undefined && !isNonEmptyString(a.category)) {
        return { ok: false, error: 'The action has a malformed category.' };
    }
    // Client compatibility. Absent → runs anywhere. Present → must be a
    // non-empty list of client strings that includes the importing client.
    // Unknown client values (for clients this build doesn't know yet) are
    // tolerated so multi-client shares still import wherever they list us.
    let clients: string[] | undefined;
    if (a.client !== undefined) {
        if (
            !Array.isArray(a.client) ||
            a.client.length === 0 ||
            !a.client.every(c => typeof c === 'string' && c.length > 0)
        ) {
            return { ok: false, error: 'The action has a malformed client list.' };
        }
        clients = (a.client as string[]).map(fromFileClientId);
        if (!clients.includes(currentClient)) {
            return { ok: false, error: `This action is not compatible with the ${currentClient} client.` };
        }
    }
    if (
        !isOptionalString(a.description) ||
        !isOptionalString(a.name) ||
        !isOptionalString(a.id_model) ||
        !isOptionalString(a.argumentHint) ||
        (a.multipleItems !== undefined && typeof a.multipleItems !== 'boolean')
    ) {
        return { ok: false, error: 'The action has malformed fields.' };
    }
    if (typeof a.name === 'string' && /\s/.test(a.name)) {
        return { ok: false, error: 'The action\'s slash command cannot contain whitespace.' };
    }

    // Build a clean Action. The id is carried through as-is (may be empty);
    // conflict resolution is the importer's responsibility, not the parser's.
    const action: Action = {
        id: typeof a.id === 'string' ? a.id : '',
        title: a.title,
        text: a.text,
        targets: a.targets as ActionTargetType[],
    };
    if (a.description !== undefined) action.description = a.description as string;
    if (a.name !== undefined) action.name = a.name as string;
    if (a.id_model !== undefined) action.id_model = a.id_model as string;
    if (clients !== undefined) action.client = clients as ActionClient[];
    if (a.category !== undefined) action.category = a.category as ActionCategory;
    if (a.argumentHint !== undefined) action.argumentHint = a.argumentHint as string;
    if (a.multipleItems === true) action.multipleItems = true;

    return { ok: true, action };
};

/** Every version Beaver can read. Add new versions here. */
const VERSION_PARSERS: Record<number, VersionParser> = {
    1: parseV1,
};

/** The highest version this build understands (for messaging). */
const MAX_SUPPORTED_VERSION = Math.max(...Object.keys(VERSION_PARSERS).map(Number));

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

/**
 * Parse the JSON text of a `.beaveraction` file into an {@link Action}.
 * Never throws; malformed input yields a user-facing `error`. An action whose
 * `client` list excludes `currentClient` is rejected.
 */
export const parseShareableAction = (
    json: string,
    currentClient: ActionClient = getActionClient(),
): ParseShareableActionResult => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(json);
    } catch {
        return { ok: false, error: 'This file is not valid JSON.' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, error: 'This file does not contain a Beaver action.' };
    }
    const envelope = parsed as Record<string, unknown>;
    if (envelope.kind !== SHAREABLE_ACTION_KIND) {
        return { ok: false, error: 'This file is not a Beaver action.' };
    }

    const version = envelope.version;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
        return { ok: false, error: 'This action file has no valid version.' };
    }
    const parser = VERSION_PARSERS[version];
    if (!parser) {
        return version > MAX_SUPPORTED_VERSION
            ? { ok: false, error: 'This action was exported by a newer version of Beaver. Update Beaver to import it.' }
            : { ok: false, error: `This action file version (${version}) is not supported.` };
    }
    return parser(envelope, currentClient);
};
