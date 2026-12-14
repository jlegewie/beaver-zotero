import { useEffect, useMemo, useState } from 'react';
import { atom, useAtomValue } from 'jotai';
import { logger } from '@beaver/agent-core/platform/logger';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { withTimeout } from '../../../../../src/services/itemImport/zoteroApis';
import { attachmentDocumentType } from '../../../../../src/utils/attachmentFiles';
import { resolveLibraryRef } from '../../../../../src/utils/libraryIdentity';
import { getTasksForItem } from '../../../../runtime/backgroundTasks';
import type { ImportedPdfs } from './importCardRows';
import { useItemsRevision } from './useItemsRevision';

/** One item's PDF or EPUB, as the library has it now. */
export interface ItemPdf {
    /** The id of its PDF attachment, when it has one. */
    attachmentId?: number;
    attachmentKey?: string;
    /** A PDF download for it is running. */
    fetching: boolean;
}

/** A user-initiated retry refreshes the popup and card together. */
export const importCheckRevisionAtom = atom(0);

type Candidates = Map<string, ZoteroItemReference>;
type Presence = 'trashed' | 'missing' | 'unknown' | { item: Zotero.Item; ref: ZoteroItemReference };

interface ImportedPdfsRead {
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
    await Zotero.Items.loadDataTypes([item], ['itemData', 'childItems']);
    await Zotero.Items.getAsync(item.getAttachments());
    const file = (await item.getBestAttachments()).find(attachment => !attachment.deleted && attachmentDocumentType(attachment));
    const fetching = !file && getTasksForItem(ref.library_id, ref.zotero_key)
        .some((task) => task.type === 'pdf_fetch' && (task.status === 'pending' || task.status === 'running'));
    return { attachmentId: file?.id, attachmentKey: file?.key, fetching };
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
            // Publish eligibility separately, retaining the previous PDF labels on refresh.
            setResult((last) => ({
                candidates: stable,
                read: {
                    presence,
                    byItem: last?.read.byItem ?? new Map(),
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
                try {
                    const pdf = await withTimeout(readPdf(match), 15_000, 'Zotero PDF');
                    byItem.set(`${match.ref.library_id}-${match.ref.zotero_key}`, pdf);
                    summary.items++;
                    if (pdf.attachmentId != null) summary.withPdf++;
                    if (pdf.fetching) summary.fetching = true;
                } catch {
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
