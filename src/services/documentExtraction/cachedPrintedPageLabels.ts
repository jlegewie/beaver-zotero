import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { isPdfDocument } from '../../utils/attachmentFiles';
import { getParentItemAsync } from '../../utils/zoteroDataLoading';
import { resolveLibraryRef } from '../../utils/libraryIdentity';
import type { PageLabels } from '../documentCache';
import { makeRemoteFilePath } from '../documentFileIdentity';
import { isRemoteAccessAvailable } from './attachmentSource';
import { printedPageLabelsFromMetadata } from './pageLabels';

type Source = Zotero.Item | ZoteroItemReference;

// Optional display metadata shares one time budget across the entire request.
const LOOKUP_BUDGET_MS = 250;

/** One source-validated metadata lookup per attachment for the lifetime of a request. */
export function createPrintedPageLookup(signal?: AbortSignal) {
    let deadline: number | undefined;
    const expired = () => signal?.aborted || (deadline !== undefined && Date.now() >= deadline);
    const byAttachment = new Map<string, Promise<PageLabels | null>>();
    return async (source: Source): Promise<PageLabels | null> => {
        if (!Zotero.Beaver?.documentCache) return null;
        const libraryId = 'libraryID' in source ? source.libraryID : resolveLibraryRef(source);
        if (!libraryId) return null;
        const key = 'libraryID' in source ? source.key : source.zotero_key;
        const id = `${libraryId}-${key}`;
        let pending = byAttachment.get(id);
        if (!pending) {
            if (expired()) return null;
            deadline ??= Date.now() + LOOKUP_BUDGET_MS;
            const remaining = deadline - Date.now();
            pending = new Promise<PageLabels | null>(resolve => {
                const stop = () => finish(null);
                const timer = setTimeout(stop, remaining);
                function finish(labels: PageLabels | null) {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', stop);
                    resolve(expired() ? null : labels);
                }
                signal?.addEventListener('abort', stop, { once: true });
                cachedLabels(source, libraryId, key, expired).then(finish, stop);
            });
            byAttachment.set(id, pending);
        }
        return pending;
    };
}

export type PrintedPageLookup = ReturnType<typeof createPrintedPageLookup>;

/** Do not fetch a document or open a cached extraction to enrich page references. */
async function cachedLabels(
    source: Source, libraryId: number, zoteroKey: string, expired: () => boolean,
): Promise<PageLabels | null> {
    const attachment = 'libraryID' in source ? source : await Zotero.Items.getByLibraryAndKeyAsync(libraryId, zoteroKey);
    if (expired() || !attachment || !isPdfDocument(attachment)) return null;
    // Path resolution updates attachment state on the bibliographic parent.
    if (attachment.parentID) await getParentItemAsync(attachment);
    if (expired()) return null;
    const path = await attachment.getFilePathAsync()
        || (isRemoteAccessAvailable(attachment) && makeRemoteFilePath(attachment));
    if (expired() || !path) return null;
    const record = await Zotero.Beaver?.documentCache?.getMetadata(
        { libraryId, zoteroKey }, path, { keepOtherSource: true },
    );
    return record?.contentKind && record.contentKind !== 'pdf' ? null : printedPageLabelsFromMetadata(record);
}
