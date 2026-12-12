import { useEffect, useMemo, useState } from 'react';
import { logger } from '@beaver/agent-core/platform/logger';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { isPdfDocument } from '../../../../../src/utils/attachmentFiles';
import { resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { getTasksForItem } from '../../../../runtime/backgroundTasks';
import type { ImportedPdfs } from './importCardRows';
import { useItemsRevision } from './useItemsRevision';

/** One item's PDF, as the library has it now. */
export interface ItemPdf {
    /** The id of its PDF attachment, when it has one. */
    attachmentId?: number;
    /** A PDF download for it is running. */
    fetching: boolean;
}

export interface ImportedPdfsRead {
    /** The card's count, for its second line. Absent while the items changed and are read again. */
    summary?: ImportedPdfs;
    /** Each item found in the library, by `${libraryId}-${itemKey}`. */
    byItem: Map<string, ItemPdf>;
}

async function readImportedPdfs(refs: ZoteroItemReference[]): Promise<ImportedPdfsRead> {
    const summary: ImportedPdfs = { items: 0, withPdf: 0, fetching: false };
    const byItem = new Map<string, ItemPdf>();
    for (const ref of refs) {
        const libraryId = resolveLibraryRef(ref);
        if (libraryId == null) continue;
        const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, ref.zotero_key);
        if (!item || item.deleted || !item.isRegularItem()) continue;
        // `itemData`: Zotero's ranking prefers the attachment from the item's own URL.
        await Zotero.Items.loadDataTypes([item], ['itemData', 'childItems']);
        summary.items += 1;
        // Zotero 7 ranks attachments from the item cache, which a library not opened yet lacks.
        await Zotero.Items.getAsync(item.getAttachments());
        // Zotero's best PDF, so a supplement listed first does not stand for the article.
        const pdf = (await item.getBestAttachments()).find((attachment) => !attachment.deleted && isPdfDocument(attachment));
        const fetching = !pdf && getTasksForItem(libraryId, ref.zotero_key)
            .some((task) => task.type === 'pdf_fetch' && (task.status === 'pending' || task.status === 'running'));
        if (pdf) summary.withPdf += 1;
        if (fetching) summary.fetching = true;
        byItem.set(`${libraryId}-${ref.zotero_key}`, { attachmentId: pdf?.id, fetching });
    }
    return { summary, byItem };
}

/**
 * Whether the items an answer imported (or found already in the library) have
 * a PDF, as the library has them now: read again when one of them or its
 * attachments changes, or a PDF download for one of them changes state. Null
 * until first read, and when there are no items.
 */
export function useImportedPdfs(refs: ZoteroItemReference[]): ImportedPdfsRead | null {
    // Kept identical while the items are the same, so a re-render does not re-read the library.
    const signature = refs.map((ref) => `${ref.library_ref ?? ref.library_id}:${ref.zotero_key}`).join(',');
    const stableRefs = useMemo(() => refs, [signature]);
    const keys = useMemo(() => stableRefs.map((ref) => ref.zotero_key), [stableRefs]);
    const revision = useItemsRevision(keys);
    const [pdfs, setPdfs] = useState<{ read: ImportedPdfsRead; signature: string } | null>(null);

    useEffect(() => {
        if (stableRefs.length === 0) {
            setPdfs(null);
            return;
        }
        let cancelled = false;
        readImportedPdfs(stableRefs)
            .then((read) => { if (!cancelled) setPdfs({ read, signature }); })
            .catch((error) => logger(`useImportedPdfs: ${error}`, 2));
        return () => { cancelled = true; };
    }, [stableRefs, revision]);

    return useMemo(() => {
        if (stableRefs.length === 0 || !pdfs) return null;
        // A read of other items still lets their rows show their PDFs, but its count is not this set's.
        return pdfs.signature === signature ? pdfs.read : { byItem: pdfs.read.byItem };
    }, [stableRefs, pdfs, signature]);
}
