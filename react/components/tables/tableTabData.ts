/**
 * What the table tab looks up in Zotero beyond the stored spec: the names and
 * kinds of the documents its rows read. Worked out when the table is shown
 * and whenever the library changes under it, never stored, and handed to the
 * shared surface as props. The table's updates are `useTableUpdates`.
 */

import React from 'react';
import type { TableSpec } from '@beaver/agent-core/layouts/table';
import { parseItemReference } from '@beaver/agent-core/identity/libraryRef';
import type { TableDocumentInfo } from '@beaver/agent-ui/layouts';
import { getReadableContentKind } from '../../../src/services/documentExtraction/attachmentResolution';
import { safeAttachmentFilename } from '../../../src/utils/attachmentFiles';
import { resolveLibraryRef } from '../../../src/utils/libraryIdentity';
import { loadItemDisplayData } from '../../../src/utils/zoteroDataLoading';

/** Every document id a row or its cells name, evidence and replaced answers included. */
export function tableDocumentIds(spec: TableSpec | null): string[] {
    const ids = new Set<string>();
    const add = (list?: string[]) => list?.forEach((id) => ids.add(id));
    for (const row of spec?.rows ?? []) {
        add(row.documents);
        for (const cell of Object.values(row.cells)) {
            add(cell.documents);
            cell.evidence?.forEach((entry) => ids.add(entry.document));
            if (cell.replaced) {
                add(cell.replaced.documents);
                cell.replaced.evidence?.forEach((entry) => ids.add(entry.document));
            }
        }
    }
    return [...ids].sort();
}

/**
 * A document's file name and kind, from the attachment's metadata (no file is
 * opened). Undefined for a document this device does not have. Local only:
 * the names render in the user's own tab, so an excluded library is looked up
 * like any other (exclusion is not a UI restriction).
 */
async function describeDocument(id: string): Promise<TableDocumentInfo | undefined> {
    const parsed = parseItemReference(id);
    const libraryID = parsed ? resolveLibraryRef(parsed) : null;
    if (!parsed || !libraryID) return undefined;
    const item = (await Zotero.Items.getByLibraryAndKeyAsync(libraryID, parsed.zotero_key)) as Zotero.Item | false;
    if (!item || !item.isAttachment()) return undefined;
    await loadItemDisplayData([item]);
    const kind = getReadableContentKind(item) ?? undefined;
    let title = '';
    try {
        title = item.getField('title', false, true) as string;
    } catch {
        title = '';
    }
    return { name: safeAttachmentFilename(item) || title || 'Document', ...(kind ? { kind } : {}) };
}

/** Calls `onChange` once a burst of item changes in Zotero settles. */
export function useLibraryChanges(enabled: boolean, types: _ZoteroTypes.Notifier.Type[], onChange: () => void): void {
    const callback = React.useRef(onChange);
    callback.current = onChange;
    const key = types.join(',');
    React.useEffect(() => {
        if (!enabled) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        // An app-lifetime registry: the observer leaves with the tab.
        const id = Zotero.Notifier.registerObserver(
            {
                notify: (event: string) => {
                    if (!['add', 'modify', 'delete', 'trash', 'remove', 'move', 'download'].includes(event)) return;
                    if (timer) clearTimeout(timer);
                    timer = setTimeout(() => callback.current(), 600);
                },
            },
            key.split(',') as _ZoteroTypes.Notifier.Type[],
            'beaver-table-tab-data',
        );
        return () => {
            if (timer) clearTimeout(timer);
            Zotero.Notifier.unregisterObserver(id);
        };
    }, [enabled, key]);
}

/** The table's documents, keyed by document id, as the shared surface reads them. */
export function useTableDocuments(spec: TableSpec | null): ReadonlyMap<string, TableDocumentInfo> {
    const ids = React.useMemo(() => tableDocumentIds(spec).join('\n'), [spec]);
    const [documents, setDocuments] = React.useState<ReadonlyMap<string, TableDocumentInfo>>(new Map());
    const [changed, setChanged] = React.useState(0);
    useLibraryChanges(!!ids, ['item'], () => setChanged((n) => n + 1));
    React.useEffect(() => {
        if (!ids) {
            setDocuments(new Map());
            return;
        }
        let live = true;
        void (async () => {
            const found = new Map<string, TableDocumentInfo>();
            for (const id of ids.split('\n')) {
                try {
                    const info = await describeDocument(id);
                    if (info) found.set(id, info);
                } catch {
                    // A document that cannot be looked up is shown without its name.
                }
            }
            if (live) setDocuments(found);
        })();
        return () => {
            live = false;
        };
    }, [ids, changed]);
    return documents;
}
