/**
 * Detect tags an action is about to create that differ from a tag the library
 * already has only in form: case, spacing, hyphens/underscores, or a plural
 * ending (`Machine learning` / `machine-learning`, `sandwich panel` /
 * `sandwich panels`). Zotero treats each spelling as its own tag, so a new
 * spelling splits the items a user filters by.
 *
 * Advisory only: the caller reports the matches and never changes or blocks
 * the write. Every query is best-effort.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { ExistingTagDetail, ItemEditPreviewSimilarTag } from '@beaver/agent-core/protocol/agentProtocol';
import { libraryRefForLibraryID } from '../../../utils/libraryIdentity';
import { canonicalTagForm } from './manageTags';

/** A tag an action created next to existing tags of nearly the same name. */
export type SimilarExistingTag = ItemEditPreviewSimilarTag;

/** How one existing spelling is used in its library. */
type TagUsage = Omit<ExistingTagDetail, 'name'>;

/** A tag an action added that its library did not have before. */
export interface CreatedTag {
    tag: string;
    library_ref: string | null;
}

export const MAX_SIMILAR_TAGS_REPORTED = 10;
const MAX_EXISTING_PER_TAG = 3;
// Keeps each IN (...) list well under SQLite's bound-parameter limit.
const NAME_QUERY_CHUNK = 500;

/**
 * The form two tag names share when they differ only in case, spacing,
 * hyphens/underscores, or a plural ending on the last word.
 */
export function similarTagKey(name: string): string {
    const words = canonicalTagForm(name).replace(/[-_\s]+/g, ' ').trim().split(' ');
    const last = words[words.length - 1];
    if (last.length > 3) {
        if (last.endsWith('ies')) {
            words[words.length - 1] = `${last.slice(0, -3)}y`;
        } else if (last.endsWith('s') && !/(ss|us|is)$/.test(last)) {
            words[words.length - 1] = last.slice(0, -1);
        }
    }
    return words.join(' ');
}

/** Which of `names` are on at least one item in the library. */
async function namesInLibrary(libraryID: number, names: string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (let start = 0; start < names.length; start += NAME_QUERY_CHUNK) {
        const chunk = names.slice(start, start + NAME_QUERY_CHUNK);
        await Zotero.DB.queryAsync(
            'SELECT DISTINCT t.name FROM tags t '
                + 'JOIN itemTags it USING (tagID) '
                + 'JOIN items i USING (itemID) '
                + `WHERE i.libraryID = ? AND t.name IN (${chunk.map(() => '?').join(', ')})`,
            [libraryID, ...chunk],
            { onRow: (row: any) => { found.add(row.getResultByIndex(0) as string); } },
        );
    }
    return found;
}

/**
 * Count distinct non-trashed items per spelling, omitting spellings with
 * no such items. As in `list_tags`, any manual use (`type = 0`) on those
 * items makes the spelling manual.
 */
async function tagUsageInLibrary(
    libraryID: number,
    names: string[],
): Promise<Map<string, TagUsage>> {
    const usage = new Map<string, TagUsage>();
    for (let start = 0; start < names.length; start += NAME_QUERY_CHUNK) {
        const chunk = names.slice(start, start + NAME_QUERY_CHUNK);
        await Zotero.DB.queryAsync(
            'SELECT t.name, COUNT(DISTINCT it.itemID), '
                + 'MAX(CASE WHEN it.type = 0 THEN 1 ELSE 0 END) FROM tags t '
                + 'JOIN itemTags it USING (tagID) '
                + 'JOIN items i USING (itemID) '
                + `WHERE i.libraryID = ? AND t.name IN (${chunk.map(() => '?').join(', ')}) `
                + 'AND i.itemID NOT IN (SELECT itemID FROM deletedItems) '
                + 'GROUP BY t.name',
            [libraryID, ...chunk],
            {
                onRow: (row: any) => {
                    usage.set(row.getResultByIndex(0) as string, {
                        items: Number(row.getResultByIndex(1)) || 0,
                        automatic: !(Number(row.getResultByIndex(2)) > 0),
                    });
                },
            },
        );
    }
    return usage;
}

/**
 * Pre-write snapshot for one library: which of the names to add already
 * exist there, the library's other spellings of each new one, and how each
 * of those spellings is used.
 *
 * The exact lookup is indexed and settles the common case (every name already
 * exists) without scanning. Otherwise the global `tags` table is scanned
 * without joins, keeping in memory only the names that share a key with a new
 * one, and those few are then checked against the library.
 */
export async function snapshotSimilarTags(
    libraryID: number,
    names: string[],
): Promise<{
    existing: Set<string>;
    similar: Map<string, string[]>;
    usage: Map<string, TagUsage>;
}> {
    const unique = [...new Set(names)];
    const existing = await namesInLibrary(libraryID, unique);
    const similar = new Map<string, string[]>();
    const usage = new Map<string, TagUsage>();
    const created = unique.filter(name => !existing.has(name));
    if (created.length === 0) return { existing, similar, usage };

    const createdNames = new Set(created);
    const keys = new Set(created.map(similarTagKey));
    const candidates: string[] = [];
    await Zotero.DB.queryAsync('SELECT name FROM tags', [], {
        onRow: (row: any) => {
            const name = row.getResultByIndex(0) as string;
            if (!createdNames.has(name) && keys.has(similarTagKey(name))) candidates.push(name);
        },
    });
    if (candidates.length === 0) return { existing, similar, usage };

    for (const [name, detail] of await tagUsageInLibrary(libraryID, candidates)) {
        const key = similarTagKey(name);
        similar.set(key, [...(similar.get(key) ?? []), name]);
        usage.set(name, detail);
    }
    return { existing, similar, usage };
}

export type SimilarTagSnapshot = Awaited<ReturnType<typeof snapshotSimilarTags>>;

export function recordLibraryTag(byLibrary: Map<number, Set<string>>, libraryID: number, tag: string): void {
    const tags = byLibrary.get(libraryID) ?? new Set<string>();
    tags.add(tag);
    byLibrary.set(libraryID, tags);
}

/**
 * The tags each library would gain, and a pre-write snapshot of each such
 * library. A library whose lookup fails has no snapshot, which `createdTags`
 * reads as "unknown" and `similarExistingTags` skips.
 */
export async function snapshotAddedTags(
    entries: Iterable<{ libraryID: number; addTags: readonly string[] }>,
): Promise<{ added: Map<number, Set<string>>; snapshots: Map<number, SimilarTagSnapshot> }> {
    const added = new Map<number, Set<string>>();
    for (const { libraryID, addTags } of entries) {
        for (const tag of addTags) recordLibraryTag(added, libraryID, tag);
    }
    const snapshots = new Map<number, SimilarTagSnapshot>();
    for (const [libraryID, tags] of added) {
        try {
            snapshots.set(libraryID, await snapshotSimilarTags(libraryID, [...tags]));
        } catch (error) {
            logger(`similarTags: lookup failed for library ${libraryID}: ${error}`, 1);
        }
    }
    return { added, snapshots };
}

/**
 * Tags the write added that did not exist in their library before it.
 *
 * `added` maps each library to the tags the write added to its items. Returns
 * undefined when a library's pre-write snapshot is missing (its lookup failed),
 * since which of its tags are new is then unknown.
 */
export function createdTags(
    added: Map<number, Set<string>>,
    snapshots: Map<number, { existing: Set<string> }>,
): CreatedTag[] | undefined {
    const report: CreatedTag[] = [];
    for (const [libraryID, tags] of added) {
        const snapshot = snapshots.get(libraryID);
        if (!snapshot) return undefined;
        const libraryRef = libraryRefForLibraryID(libraryID);
        for (const tag of tags) {
            if (!snapshot.existing.has(tag)) report.push({ tag, library_ref: libraryRef });
        }
    }
    return report;
}

/** Only on overflow, stably move imported-only matches behind other matches. */
function limitMatches<T>(matches: T[], limit: number, automaticOnly: (match: T) => boolean): T[] {
    if (matches.length <= limit) return matches;
    return matches.sort((a, b) => Number(automaticOnly(a)) - Number(automaticOnly(b))).slice(0, limit);
}

/**
 * Tags the write created that sit beside existing spellings in their library.
 *
 * `created` maps each library to the tags the write added to its items. A tag
 * counts only when it did not exist in that library before the write. Existing
 * spellings the same call removed are left out: removing one while adding the
 * other is a deliberate replacement. Legacy organize_items shares a single
 * removal list across libraries.
 */
export function similarExistingTags(
    created: Map<number, Set<string>>,
    snapshots: Map<number, {
        existing: Set<string>;
        similar: Map<string, string[]>;
        usage?: Map<string, TagUsage>;
    }>,
    removed: Map<number, Set<string>> | string[],
    phase: 'preview' | 'result' = 'result',
): SimilarExistingTag[] {
    const removals = Array.isArray(removed) ? new Set(removed) : removed;
    const report: SimilarExistingTag[] = [];
    for (const [libraryID, tags] of created) {
        const snapshot = snapshots.get(libraryID);
        if (!snapshot) continue;
        const removedNames = removals instanceof Set ? removals : removals.get(libraryID);
        for (const tag of tags) {
            if (snapshot.existing.has(tag)) continue;
            const matches = (snapshot.similar.get(similarTagKey(tag)) ?? [])
                .filter(name => name !== tag && !removedNames?.has(name));
            if (matches.length === 0) continue;
            const existing = limitMatches(matches, MAX_EXISTING_PER_TAG,
                name => snapshot.usage?.get(name)?.automatic === true);
            const details = existing.map(name => {
                const detail = snapshot.usage?.get(name);
                return detail ? { name, ...detail } : undefined;
            });
            report.push({
                tag,
                library_ref: libraryRefForLibraryID(libraryID),
                existing,
                ...(details.every(detail => detail !== undefined)
                    ? { existing_details: details as ExistingTagDetail[] }
                    : {}),
            });
        }
    }
    // Validation needs every conflict so the whole batch can be decided together.
    if (phase === 'preview') return report;
    return limitMatches(report, MAX_SIMILAR_TAGS_REPORTED,
        entry => entry.existing_details?.every(detail => detail.automatic) === true);
}
