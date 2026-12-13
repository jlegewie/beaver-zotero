import { registerWindowNotifierObserver } from '../utils/windowNotifierObserver';
import { atom, type Getter, type Setter } from 'jotai';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { combineSnapshots, webPageId } from '@beaver/agent-core/citations/externalRecords';
import { ExternalReference, type LibraryItem, authorLastNames } from '@beaver/agent-core/types/externalReferences';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { findExistingReference, FindReferenceData } from '../utils/findExistingReference';
import { logger } from '@beaver/agent-core/platform/logger';
import { loadFullItemDataWithAllTypes } from '../../src/utils/zoteroUtils';
import { withTimeout } from '../../src/services/itemImport/zoteroApis';
import { libraryRefForLibraryID, resolveItemReference, resolveLibraryRef } from '../../src/utils/libraryIdentity';
import {
    externalReferenceChecksAtom,
    type ReferenceCheck,
    externalReferenceGenerationAtom,
    externalReferenceMappingAtom,
} from '@beaver/agent-core/citations/externalReferences';

/**
 * What the library is searched for: the record's identifiers (DOI, ISBN,
 * PubMed id, trial registry URL and report number), title, date, and its
 * authors' last names (organizations by their whole name).
 */
export function referenceMatchData(ref: ExternalReference): FindReferenceData {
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
                const same = previous && previous.library_id === item.library_id && copyKey(previous) === copyKey(item);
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

type CheckReason = 'observe' | 'retry' | 'refresh';

/** Register evidence from any source. Repeated observations are idempotent. */
export const checkExternalReferencesAtom = atom(
    null,
    async (get, set, rows: ExternalReference[], reason: CheckReason = 'retry') => {
        const mapped = get(externalReferenceMappingAtom);
        const checks = new Map(get(externalReferenceChecksAtom));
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
            checks.set(id, prior?.status === 'found' && prior.ref
                ? { ...prior, ref, refreshing: true }
                : { status: 'checking', ref, knownItem: prior?.knownItem });
            start.add(id);
        }
        if (!start.size) return;
        set(externalReferenceChecksAtom, checks);
        await Promise.all([...start].map((id) => resolvePaper(get, set, id)));
    }
);

export const markExternalReferenceImportedAtom = atom(
    null,
    (get, set, id: string, item: ZoteroItemReference) => {
        const ref = get(externalReferenceChecksAtom).get(id)?.ref ?? get(externalReferenceMappingAtom)[id]
            ?? { source: '', source_id: id, library_items: [] };
        publish(set, id, { status: resolveLibraryRef(item) ? 'found' : 'failed', item, knownItem: item, ref });
    },
);

export const markExternalReferenceDeletedAtom = atom(
    null,
    (get, set, id: string) => {
        const previous = get(externalReferenceChecksAtom).get(id);
        publish(set, id, { status: 'miss', ref: previous?.ref, knownItem: previous?.knownItem });
    },
);

/**
 * Bind a pending import to its original chat. A late completion still
 * updates Zotero, but cannot seed a different chat with that action's result.
 */
export function citationWriter(get: Getter, set: Setter) {
    const thread = get(currentThreadIdAtom);
    const generation = get(externalReferenceGenerationAtom);
    const account = Zotero.Beaver?.account?.getGeneration();
    return (id: string, item: ZoteroItemReference) => {
        if (account !== Zotero.Beaver?.account?.getGeneration()) return;
        // A named chat may have been reopened. A new chat without an id is
        // identified by its cache lifetime, even after it receives an id.
        if (thread ? thread !== get(currentThreadIdAtom) : generation !== get(externalReferenceGenerationAtom)) return;
        set(markExternalReferenceImportedAtom, id, item);
    };
}

/** One notifier for the renderer, including when chat is temporarily hidden.
 * A restored item emits modify. New personal items can invalidate a prior miss
 * even if none of the recorded keys are known on this device.
 */
export const citationMatchesAtom = atom(
    (get) => get(externalReferenceChecksAtom),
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

citationMatchesAtom.onMount = (refresh) => {
    if (typeof Zotero === 'undefined' || !Zotero.Notifier?.registerObserver) return;
    const keys = new Set<string>();
    let personalChange = false;
    let all = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unregister = registerWindowNotifierObserver({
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
                refresh(keys, personalChange, all);
                keys.clear();
                all = personalChange = false;
            }, 250);
        },
    }, ['item', 'group'], 'beaver-citation-matches');
    return () => {
        clearTimeout(timer);
        unregister();
    };
};
