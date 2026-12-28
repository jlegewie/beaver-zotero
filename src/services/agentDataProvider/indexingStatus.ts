import { logger } from '@beaver/agent-core/platform/logger';
import type { IndexingStatus, LibrarySummary } from '@beaver/agent-core/protocol/agentProtocol';
import type { BeaverDB } from '../database';
import { EmbeddingIndexer } from '../embeddingIndexer';
import type { EmbeddingIndexState } from '../instanceEmbeddingIndex';

/** Probe only libraries in the same live, permitted snapshot returned to the agent. */
async function allUpToDate(libraries: LibrarySummary[]): Promise<boolean> {
    try {
        const db = Zotero.Beaver?.db as BeaverDB | undefined;
        if (!db) return false;
        const indexer = new EmbeddingIndexer(db);
        for (const { library_id } of libraries) {
            const check = await indexer.shouldRunFullDiff(library_id);
            if (check.needsDiff) {
                logger(`indexing_status: library ${library_id} not complete: ${check.reason}`, 4);
                return false;
            }
        }
        return true;
    } catch (err) {
        logger(`indexing_status: state probe failed: ${err}`, 2);
        return false;
    }
}

/** Shared by a Zotero prompt and a live provider listing. Unknown scope can only report observed progress. */
export async function getIndexingStatus(
    libraries: LibrarySummary[] | undefined,
    state: EmbeddingIndexState | undefined,
): Promise<IndexingStatus | undefined> {
    if (!state || libraries?.length === 0) return undefined;
    const { phase, totalItems, indexedItems, failedItems } = state;
    if (!libraries && phase !== 'incremental' && !(totalItems > indexedItems)) return undefined;
    const complete = phase === 'incremental' || (!!libraries && await allUpToDate(libraries));
    return {
        is_complete: complete,
        ...(!complete && totalItems > 0 && {
            percent_complete: Math.min(100, Math.max(0, Math.round(indexedItems / totalItems * 100))),
            total_items: totalItems,
            ...(totalItems > indexedItems && { items_pending: totalItems - indexedItems }),
        }),
        ...(failedItems > 0 && { items_failed: failedItems }),
    };
}
