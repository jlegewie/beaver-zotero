import { useEffect, useMemo, useState } from 'react';
import { atom, useAtomValue } from 'jotai';
import { logger } from '@beaver/agent-core/platform/logger';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { withTimeout } from '../../../../../src/services/itemImport/zoteroApis';
import { itemDoi } from '../../../../../src/services/pdfRecovery/itemPage';
import { isFileSyncEnabledForLibrary } from '../../../../../src/services/documentExtraction/fileDownload';
import { attachmentDocumentType, safeFileExists } from '../../../../../src/utils/attachmentFiles';
import { resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { getTasksForItem } from '../../../../runtime/backgroundTasks';
import type { ImportedPdfs } from './importCardRows';
import { useItemsRevision } from './useItemsRevision';

/** One item's PDF or EPUB, as the library has it now. */
export interface ItemPdf {
    /** The id of its PDF attachment, when it has one. */
    attachmentId?: number;
    attachmentKey?: string;
    /** An existing file may be unavailable here. An inconclusive read also blocks recovery. */
    problem?: 'unknown' | 'linked' | 'local';
    checkedAt?: number;
    hasDoi?: boolean;
    /** A PDF download for it is running. */
    fetching: boolean;
}

/** A user-initiated retry refreshes the popup and card together. */
export const importCheckRevisionAtom = atom(0);

type Candidates = Map<string, ZoteroItemReference>;
type Presence = 'trashed' | 'missing' | 'unknown' | { item: Zotero.Item; ref: ZoteroItemReference };

export interface ImportedPdfsRead {
    summary?: ImportedPdfs;
    byItem: Map<string, ItemPdf>;
    presence: Map<string, Presence>;
}

async function findPresent(ref: ZoteroItemReference): Promise<Presence> {
    const libraryId = resolveLibraryRef(ref);
    if (!libraryId) return 'unknown';
    const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, ref.zotero_key);
    if (item && item.deleted) return 'trashed';
    if (!item || !item.isRegularItem()) return 'missing';
    return { item, ref: { ...ref, library_id: libraryId } };
}

async function readPdf({ item, ref }: Extract<Presence, object>): Promise<ItemPdf> {
    const checkedAt = Date.now();
    await Zotero.Items.loadDataTypes([item], ['itemData', 'childItems']);
    // Zotero 7 reads the attachment objects synchronously from the cache.
    await Zotero.Items.getAsync(item.getAttachments());
    const attachments = await item.getBestAttachments();
    const files = attachments.filter(file => !file.deleted && attachmentDocumentType(file));
    // Prefer a local copy. Opening a stored file uses Zotero's own on-demand
    // download, independent of the preference for automated agent reads.
    let remote: Zotero.Item | undefined;
    let uncertain = false;
    for (const file of files) {
        try {
            if (await safeFileExists(file)) return { attachmentId: file.id, attachmentKey: file.key, fetching: false, checkedAt };
            if (!remote && file.isStoredFileAttachment() && file.getFilePath() && isFileSyncEnabledForLibrary(ref.library_id)) remote = file;
        } catch {
            // Another copy may still open even when this file's path cannot be checked.
            uncertain = true;
        }
    }
    if (remote) return { attachmentId: remote.id, attachmentKey: remote.key, fetching: false, checkedAt };
    if (uncertain) return { problem: 'unknown', fetching: false };
    if (files.length) return { problem: files[0].isStoredFileAttachment() ? 'local' : 'linked', fetching: false, checkedAt };
    const fetching = getTasksForItem(ref.library_id, ref.zotero_key)
        .some((task) => task.type === 'pdf_fetch' && (task.status === 'pending' || task.status === 'running'));
    return { fetching, checkedAt, hasDoi: !!itemDoi(item) };
}

function itemKey(ref: ZoteroItemReference) {
    return `${resolveLibraryRef(ref)}-${ref.library_ref}-${ref.zotero_key}`;
}

/** Inspect specific items and their attachments. The citation matcher chooses the item. */
export function useImportedPdfs(candidates: Candidates, includePdfs: boolean): ImportedPdfsRead | null {
    const signature = JSON.stringify([...candidates].map(([id, ref]) => [id, itemKey(ref)]));
    const stable = useMemo(() => candidates, [signature]);
    const keys = useMemo(() => [...stable.values()].map((ref) => ref.zotero_key), [stable]);
    const revision = useItemsRevision(keys);
    const retry = useAtomValue(importCheckRevisionAtom);
    const [result, setResult] = useState<{ candidates: Candidates; read: ImportedPdfsRead } | null>(null);

    useEffect(() => {
        if (!stable.size) {
            setResult(null);
            return;
        }
        let cancelled = false;
        const read = async () => {
            const presence = new Map<string, Presence>();
            await Promise.all([...stable].map(async ([id, ref]) => {
                const match = await withTimeout(findPresent(ref), 15_000, 'Zotero item').catch(() => 'unknown' as const);
                presence.set(id, match);
            }));
            if (cancelled) return;
            // Keep verified labels and the tray stable while checking again.
            // Rows with a problem show progress until the new check settles.
            setResult((last) => ({
                candidates: stable,
                read: {
                    presence,
                    byItem: new Map([...(last?.read.byItem ?? [])].filter(([, pdf]) => !pdf.problem)),
                    summary: last?.candidates === stable && [...presence].every(([id, value]) =>
                        (typeof value === 'object') === (typeof last.read.presence.get(id) === 'object')) ? last.read.summary : undefined,
                },
            }));
            if (!includePdfs) return;
            const byItem = new Map<string, ItemPdf>();
            const summary: ImportedPdfs = { items: 0, withPdf: 0, fetching: false };
            let complete = true;
            for (const match of presence.values()) {
                if (cancelled) return;
                if (typeof match === 'string') continue;
                const key = `${match.ref.library_id}-${match.ref.zotero_key}`;
                try {
                    const pdf = await withTimeout(readPdf(match), 15_000, 'Zotero PDF');
                    byItem.set(key, pdf);
                    summary.items++;
                    if (pdf.problem === 'unknown') complete = false;
                    else if (pdf.attachmentId != null || pdf.problem) summary.withPdf++;
                    if (pdf.fetching) summary.fetching = true;
                } catch {
                    byItem.set(key, { problem: 'unknown', fetching: false });
                    complete = false;
                    logger('Could not read an imported item’s attachments', 2);
                }
            }
            if (!cancelled) setResult({ candidates: stable, read: { presence, byItem, summary: complete ? summary : undefined } });
        };
        void read();
        return () => { cancelled = true; };
    }, [stable, revision, retry, includePdfs]);
    return useMemo(() => {
        if (!result || !stable.size) return null;
        if (result.candidates === stable) return result.read;
        // Keep unaffected rows interactive while a new import is being checked.
        const presence = new Map<string, Presence>();
        for (const [id, ref] of stable) {
            const previous = result.read.presence.get(id);
            const old = result.candidates.get(id);
            if (previous && old && itemKey(old) === itemKey(ref)) presence.set(id, previous);
        }
        return { presence, byItem: result.read.byItem };
    }, [stable, result]);
}
