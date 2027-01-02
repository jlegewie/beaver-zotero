/**
 * Each chat's store owns its observations, lookups and decisions. The instance
 * watches library changes once, even when no window shows a running chat.
 */
import { activeRunAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { externalReferencesOfToolReturn } from './toolReturnReferences';
import { atom, type Getter, type Setter } from 'jotai/vanilla';
import { createdItemRef, isCreateItemAgentAction, isImportItemAgentAction, itemActionExternalId, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { parseLibraryRef } from '@beaver/agent-core/identity/libraryRef';
import { importActionReference } from '../itemImport/importActionReference';
import type { ExternalRefContext } from '../../utils/noteCitationExpand';
import { threadAgentActionsAtom } from './chatAgentActions';
import { combineSnapshots, webPageId } from '@beaver/agent-core/citations/externalRecords';
import { ExternalReference, type LibraryItem, authorLastNames } from '@beaver/agent-core/types/externalReferences';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { findExistingReference, FindReferenceData } from '../../utils/findExistingReference';
import { logger } from '@beaver/agent-core/platform/logger';
import { loadFullItemDataWithAllTypes } from '../../utils/zoteroUtils';
import { withTimeout } from '../itemImport/zoteroApis';
import { libraryRefForLibraryID, resolveItemReference, resolveLibraryRef } from '../../utils/libraryIdentity';
import {
    externalReferenceChecksAtom,
    type ReferenceCheck,
    clearExternalReferenceCacheAtom,
    addExternalReferencesToMappingAtom,
    externalReferenceItemMappingAtom,
    externalReferenceGenerationAtom,
    externalReferenceMappingAtom,
} from '@beaver/agent-core/citations/externalReferences';

/**
 * What the library is searched for: the record's identifiers (DOI, ISBN,
 * PubMed id, trial registry URL and report number), title, date, and its
 * authors' last names (organizations by their whole name).
 */
function referenceMatchData(ref: ExternalReference): FindReferenceData {
    const lastNames = authorLastNames(ref);
    return {
        // A web page matches by its URL or an identifier, never by title:
        // pages share generic titles ("About us") with unrelated items.
        title: webPageId(ref.source_id) ? undefined : ref.title,
        date: ref.publication_date ?? (ref.year != null ? String(ref.year) : undefined),
        DOI: ref.identifiers?.doi,
        ISBN: ref.identifiers?.isbn,
        creators: lastNames.length ? lastNames : undefined,
        PMID: ref.identifiers?.pmid ?? undefined,
        url: ref.url,
        reportNumber: ref.zotero_fields?.reportNumber,
    };
}

const LOOKUP_TIMEOUT_MS = 15_000;
const LOOKUP_CONCURRENCY = 6;

function copyKey(copy: ZoteroItemReference): string {
    return `${resolveLibraryRef(copy) ?? copy.library_ref ?? copy.library_id}-${copy.zotero_key}`;
}

/**
 * A historical row can predate the latest library check or have identifiers
 * missing from it. Use the combined evidence for matching only.
 */
function referenceForLookup(row: ExternalReference, mapped?: ExternalReference, previous?: ExternalReference): ExternalReference {
    // A repeated observation may fill gaps, but a different rendering of the
    // same title or date must not displace the current search back and forth.
    const sources = [mapped, previous, row].filter((ref): ref is ExternalReference => !!ref);
    const combined = combineSnapshots(sources);
    // A timestamped library check is authoritative, including an empty one.
    // Older records have no dates, so verify all distinct keys they report.
    if (combined.library_checked_at || sources.length === 1) return combined;
    const copies = new Map<string, LibraryItem>();
    for (const ref of sources) {
        for (const copy of ref.library_items ?? []) {
            const key = copyKey(copy);
            if (!copies.has(key)) copies.set(key, copy);
        }
    }
    return { ...combined, library_items: [...copies.values()] };
}

/** Compare the effective search, including portable and legacy copies of the same item. */
function lookupKey(ref: ExternalReference): string {
    const copies = (ref.library_items ?? []).map(copyKey);
    return JSON.stringify([referenceMatchData(ref), ref.library_checked_at, copies.sort()]);
}

/**
 * An explicit import can name an item whose URL differs from the paper's.
 * Verify it first, then try recorded keys, then search the personal library.
 */
async function findLibraryCopy(ref: ExternalReference, known?: ZoteroItemReference): Promise<ZoteroItemReference | null> {
    const personal = (item: ZoteroItemReference) => resolveLibraryRef(item) === Zotero.Libraries.userLibraryID;
    const copies: ZoteroItemReference[] = [...(ref.library_items ?? [])].sort((a, b) => Number(personal(b)) - Number(personal(a)));
    if (known) copies.unshift(known);
    let failed = false;
    const seen = new Set<string>();
    for (const copy of copies) {
        const libraryId = resolveLibraryRef(copy);
        const key = copyKey(copy);
        if (!libraryId || seen.has(key)) continue;
        seen.add(key);
        try {
            const resolved = await resolveItemReference(copy);
            if (resolved.status !== 'found' || resolved.item.deleted || resolved.item.isRegularItem?.() === false) continue;
            return foundItem(resolved.item, libraryId, copy.zotero_key, copy.library_ref);
        } catch {
            failed = true;
        }
    }
    const item = await findExistingReference(Zotero.Libraries.userLibraryID, referenceMatchData(ref));
    if (item && !item.deleted) return foundItem(item, item.libraryID, item.key);
    if (failed) throw new Error('Could not verify a recorded library copy');
    return null;
}

function foundItem(item: Zotero.Item, libraryId: number, key: string, libraryRef?: string | null): ZoteroItemReference {
    void loadFullItemDataWithAllTypes([item]).catch(() => logger('Could not preload cited items', 2));
    return { library_id: libraryId, zotero_key: key, library_ref: libraryRef ?? libraryRefForLibraryID(libraryId) ?? undefined };
}

/** One concurrency budget per store, shared by history, tool results and mounted views. */
const lookupQueueAtom = atom((get) => {
    get(externalReferenceGenerationAtom);
    return { active: new Set<string>(), waiting: [] as Array<() => void> };
});

function publish(set: Setter, id: string, check: ReferenceCheck) {
    set(externalReferenceChecksAtom, (current) => new Map(current).set(id, check));
}

/** A running search owns its paper until it settles. A stronger input replaces
 * the pending question, never starting a competing search or exposing a stale miss. */
async function resolvePaper(get: Getter, set: Setter, id: string) {
    const queue = get(lookupQueueAtom);
    const { active, waiting } = queue;
    if (active.has(id)) return;
    active.add(id);
    if (active.size > LOOKUP_CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
    try {
        while (queue === get(lookupQueueAtom)) {
            const check = get(externalReferenceChecksAtom).get(id);
            if (!check?.ref || (check.status !== 'checking' && !check.refreshing)) return;
            const item = await withTimeout(findLibraryCopy(check.ref, check.knownItem), LOOKUP_TIMEOUT_MS, 'Citation lookup')
                .catch(() => {
                    logger('Could not check a cited work in Zotero', 2);
                    return undefined;
                });
            if (get(externalReferenceChecksAtom).get(id) !== check) continue;
            const { ref, knownItem } = check;
            if (item) {
                const previous = check.item;
                const same = previous && previous.library_id === item.library_id &&
                    previous.library_ref === item.library_ref && previous.zotero_key === item.zotero_key;
                publish(set, id, { ref, knownItem, status: 'found', item: same ? previous : item });
            } else {
                publish(set, id, { ref, knownItem, status: item === null ? 'miss' : 'failed' });
            }
            // Publishing may synchronously contribute another record. Check
            // again before releasing this slot, without an intervening await.
        }
    } finally {
        active.delete(id);
        waiting.shift()?.();
    }
}

export type CheckReason = 'observe' | 'retry' | 'refresh';

/** Register evidence from any source. Repeated observations are idempotent. */
export const checkExternalReferencesAtom = atom(
    null,
    async (get, set, rows: ExternalReference[], reason: CheckReason = 'retry') => {
        const mapped = get(externalReferenceMappingAtom);
        const priorChecks = get(externalReferenceChecksAtom);
        let checks = priorChecks;
        const start = new Set<string>();
        for (const row of rows) {
            const id = row.source_id;
            if (!id) continue;
            const prior = checks.get(id);
            const ref = referenceForLookup(row, mapped[id], prior?.ref);
            const retry = reason === 'retry' && prior?.status === 'failed';
            if (prior?.ref && reason !== 'refresh' && !retry && lookupKey(prior.ref) === lookupKey(ref)) continue;
            // A seeded miss is already a decision unless new evidence arrived.
            if (prior?.status === 'miss' && !prior.ref && !ref.library_items?.length && !ref.identifiers && reason !== 'refresh') continue;
            // A pending miss is unsafe to import. A verified link remains usable
            // until the new lookup actually contradicts it.
            if (checks === priorChecks) checks = new Map(priorChecks);
            checks.set(id, prior?.status === 'found' && (prior.ref || prior.refreshing)
                ? { ...prior, ref, refreshing: true }
                : { status: 'checking', ref, knownItem: prior?.knownItem });
            start.add(id);
        }
        if (!start.size) return;
        set(externalReferenceChecksAtom, checks);
        await Promise.all([...start].map((id) => resolvePaper(get, set, id)));
    }
);

// Reconciliation has no window to repeat the chat's instance check.
const mismatchedInstanceAtom = atom(false);

export const markExternalReferenceImportedAtom = atom(
    null,
    (get, set, id: string, item: ZoteroItemReference, source: 'explicit' | 'duplicate' | 'remote' = 'explicit') => {
        if (source === 'remote' && get(mismatchedInstanceAtom) && !isGroupCopy(item)) return;
        const prior = get(externalReferenceChecksAtom).get(id);
        const ref = prior?.ref ?? get(externalReferenceMappingAtom)[id]
            ?? { source: '', source_id: id, library_items: [] };
        const libraryId = resolveLibraryRef(item);
        const local = libraryId && libraryId !== item.library_id ? { ...item, library_id: libraryId } : item;
        // A duplicate cannot establish a personal key or erase one that
        // an earlier import or explicit link established for that same item.
        const explicit = prior?.knownItem && copyKey(prior.knownItem) === copyKey(local);
        const knownItem = source !== 'duplicate' || explicit || isGroupCopy(local) ? local : undefined;
        publish(set, id, { status: libraryId ? 'found' : 'failed', item: local, knownItem, ref });
    },
);

export const markExternalReferenceDeletedAtom = atom(
    null,
    (get, set, id: string) => {
        const previous = get(externalReferenceChecksAtom).get(id);
        publish(set, id, { status: 'miss', ref: previous?.ref, knownItem: previous?.knownItem });
    },
);

/** A note takes the same immutable snapshot that viewers render. */
export function citationContext(get: Getter): ExternalRefContext {
    return { externalRefs: get(externalReferenceMappingAtom), externalItemMapping: get(externalReferenceItemMappingAtom) };
}

export function isGroupCopy(item: ZoteroItemReference): boolean {
    const ref = item.library_ref ?? libraryRefForLibraryID(item.library_id);
    return !!ref && parseLibraryRef(ref)?.type === 'group';
}

/** Keep explicit imports and group keys for verification, never a search result. */
export function importHints(checks: ReadonlyMap<string, ReferenceCheck>) {
    const hints = new Map<string, ReferenceCheck>();
    for (const [id, { knownItem }] of checks) {
        if (knownItem) hints.set(id, { status: 'checking', knownItem });
    }
    return hints;
}

/** Tool results supply display metadata. Action fallbacks may add evidence for the same work. */
export const ingestCitationRecordsAtom = atom(null, (
    get, set, rows: ExternalReference[], actions: AgentAction[] = [],
    verified?: ExternalRefContext['externalItemMapping'],
) => {
    if (rows.length) set(addExternalReferencesToMappingAtom, rows);
    const mapping = get(externalReferenceMappingAtom);
    const fallback: ExternalReference[] = [];
    const hints = new Map<string, ZoteroItemReference>();
    for (const action of actions) {
        if (isCreateItemAgentAction(action) && action.proposed_data?.item?.source_id) {
            fallback.push(action.proposed_data.item);
        } else if (isImportItemAgentAction(action) && action.proposed_data?.source?.external_id) {
            fallback.push(importActionReference(action.proposed_data, {}));
        }
        const id = itemActionExternalId(action);
        const existing = action.error_details?.existing_item as ZoteroItemReference | undefined;
        if (id && action.status === 'error' && action.error_details?.error_code === 'already_in_library'
            && existing?.zotero_key && isGroupCopy(existing)) hints.set(id, existing);
    }
    const records = [...rows, ...fallback];
    if (hints.size || verified) {
        const checks = new Map(get(externalReferenceChecksAtom));
        for (const [id, knownItem] of hints) {
            const prior = checks.get(id);
            if (!prior?.knownItem && prior?.status !== 'found') checks.set(id, { status: 'checking', knownItem });
        }
        // A second viewer can reload between note writes. Keep the last
        // verified link usable while checking the new history. The key to
        // verify can differ from that link (e.g. a trashed group copy).
        if (verified) {
            for (const { source_id: id } of records) {
                const item = id && verified[id];
                if (id && item) checks.set(id, { status: 'found', refreshing: true, item, knownItem: checks.get(id)?.knownItem });
            }
        }
        set(externalReferenceChecksAtom, checks);
    }
    const missing = fallback.filter((ref) => ref.source_id && !mapping[ref.source_id]);
    if (missing.length) set(addExternalReferencesToMappingAtom, missing);
    if (records.length) void set(checkExternalReferencesAtom, records);
});

/** Commit history in the session after its actions have been reconciled. */
export const restoreCitationRecordsAtom = atom(null, (get, set, mismatchedInstance?: boolean) => {
    if (mismatchedInstance !== undefined) set(mismatchedInstanceAtom, mismatchedInstance);
    const rows: ExternalReference[] = [];
    const active = get(activeRunAtom);
    const runs = get(threadRunsAtom);
    for (const run of active && !runs.some(run => run.id === active.id) ? [...runs, active] : runs) {
        for (const message of run.model_messages ?? []) {
            if (message.kind !== 'request') continue;
            for (const part of message.parts) {
                if (part.part_kind === 'tool-return') rows.push(...externalReferencesOfToolReturn(part));
            }
        }
    }
    const verified = get(externalReferenceItemMappingAtom);
    const hints = importHints(get(externalReferenceChecksAtom));
    const actions = get(threadAgentActionsAtom);
    // An imported PDF can have a different URL from the original search
    // result. Verify the exact item the action created, even for a personal
    // library. A duplicate error records only a past match.
    if (!get(mismatchedInstanceAtom)) {
        for (const action of actions) {
            if (action.status !== 'applied') continue;
            const id = itemActionExternalId(action);
            const knownItem = createdItemRef(action);
            if (id && knownItem) hints.set(id, { status: 'checking', knownItem });
        }
    }
    set(clearExternalReferenceCacheAtom);
    if (hints.size) set(externalReferenceChecksAtom, hints);
    set(ingestCitationRecordsAtom, rows, actions, verified);
});

const refreshChangedAtom = atom(
    null,
    (get, set, keys: Set<string>, personalChange: boolean, all: boolean) => {
        const refresh: ExternalReference[] = [];
        for (const check of get(externalReferenceChecksAtom).values()) {
            if (!check.ref) continue;
            if (all || (personalChange && check.status !== 'found') ||
                (check.item && keys.has(check.item.zotero_key)) ||
                (check.knownItem && keys.has(check.knownItem.zotero_key)) ||
                check.ref.library_items?.some((copy) => keys.has(copy.zotero_key))) {
                refresh.push(check.ref);
            }
        }
        if (refresh.length) void set(checkExternalReferencesAtom, refresh, 'refresh');
    },
);

export function observeCitationChanges(stores: () => Setter[]): () => void {
    if (!Zotero.Notifier?.registerObserver) return () => {};
    const keys = new Set<string>();
    let personalChange = false;
    let all = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = Zotero.Notifier.registerObserver({
        notify(event, type, ids, extra) {
            if (type === 'group') {
                if (event !== 'add' && event !== 'delete') return;
                all = true;
            } else if (event !== 'refresh') {
                for (const id of ids) {
                    try {
                        const changed = extra?.[id]?.changed;
                        if (event === 'modify' && changed && Object.keys(changed).length &&
                            Object.keys(changed).every((field) => ['tags', 'collections', 'dateModified'].includes(field))) continue;
                        const key = extra?.[id]?.key;
                        if (key) keys.add(key);
                        // eslint-disable-next-line beaver/sync-item-lookup -- cache-only notifier probe, an unloaded item triggers a full refresh below
                        const item = Zotero.Items.get(Number(id));
                        if (!item) {
                            if (!key) all = true;
                            if (event === 'add' || event === 'modify') personalChange = true;
                        } else if (item.isRegularItem()) {
                            keys.add(item.key);
                            if (item.libraryID === Zotero.Libraries.userLibraryID && !item.deleted) personalChange = true;
                        }
                    } catch {
                        all = true;
                    }
                }
            }
            if (!all && !personalChange && !keys.size) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                for (const set of stores()) set(refreshChangedAtom, keys, personalChange, all);
                keys.clear();
                all = personalChange = false;
            }, 250);
        },
    }, ['item', 'group'], 'beaver-citation-matches');
    return () => {
        clearTimeout(timer);
        Zotero.Notifier.unregisterObserver(observer);
    };
}
