import { staleReason } from '@beaver/agent-core/layouts/table';
import { checkTableAccess } from '../../artifacts/artifactProvider';
import { handleDuplicatesRequest } from '../../duplicates/discovery';
import { isTableAttachment, readTable } from '../../artifacts/tableItemIdentity';
import { isLibrarySearchable } from '../../agentDataProvider/utils';
import { getSelectedCollections, getSelectedLibraryIds } from '../../../utils/zoteroSelection';
import { libraryRefForLibraryID, modelObjectId, modelObjectIdFromReference } from '../../../utils/libraryIdentity';
import { captureReaderActionLocation } from '../../../runtime/readerActionLocation';
import { selectedTableTabItemID } from '../../../ui/tableTabContextPane';
import { tableRow } from './attachments';
import { checkedRef } from './documents';
import { generateRequestId, mcpError } from './utils';

export async function handleFindDuplicates(args: any) {
    const response = await handleDuplicatesRequest({
        event: 'duplicates_request', request_id: generateRequestId(), mode: 'find',
        ...args, library: args.library == null ? null : String(args.library),
    });
    if (response.error) return mcpError(response.error);
    const { total_count, has_more, next_offset, snapshot_id } = response;
    const groups = response.groups.map(({ members, differing_fields, ...group }) => ({
        ...group, differing_fields,
        members: members.map(({ fields, children, zotero_key, library_ref, ...member }) => ({
            ...member, fields: Object.fromEntries(differing_fields.map(field => [field, fields[field]])),
        })),
    }));
    return { groups, total_count, has_more, next_offset, snapshot_id };
}

export async function handleReadTable({ item_id, offset = 0, limit = 20, include_evidence }: any) {
    try {
        const ref = checkedRef(item_id, 'item_id');
        const { spec, version } = await readTable({ libraryID: ref.library_id, key: ref.zotero_key });
        // References can occur in Markdown and source metadata as well as row identities.
        checkTableAccess(spec);
        const columns = spec.columns.map(({ id, header, description, role }) => ({ id, header, description, role }));
        const rows = [];
        let size = 0;
        for (const row of spec.rows.slice(offset, offset + limit)) {
            const id = row.ref?.kind === 'item' ? row.ref.library_ref + '-' + row.ref.zotero_key : undefined;
            const cells = Object.fromEntries(Object.entries(row.cells).map(([key, cell]) => {
                const status = { outcome: cell.outcome, stale_reason: staleReason(row, cell) };
                if (cell.outcome === 'failed') return [key, { ...status, error: cell.error }];
                if (cell.outcome === 'cleared') return [key, status];
                const citations = cell.evidence?.map(e => {
                    return { attachment_id: e.document, loc: e.locator, pages: e.cited_pages ?? (e.page == null ? undefined : [{ page_number: e.page + 1 }]),
                        ...(include_evidence && { quote: e.quote, context: e.context }) };
                });
                return [key, { ...status, answer: cell.value, citations,
                    ...(include_evidence && { reasoning: cell.reasoning }) }];
            }));
            const entry = { row_id: row.id, item_id: id, cells, failure: row.failure };
            size += JSON.stringify(entry).length;
            if (rows.length && size > 40000) break;
            rows.push(entry);
        }
        const next = offset + rows.length;
        const has_more = next < spec.rows.length;
        return { ...tableRow(modelObjectIdFromReference(ref), spec.title), version, description: spec.description,
            columns, rows, total_count: spec.rows.length, has_more, next_offset: has_more ? next : null };
    } catch (error) { return mcpError(error); }
}

async function contextItems(ids: number[]) {
    const accessible = ids.filter(id => {
        const ref = Zotero.Items.getLibraryAndKeyFromID(id);
        return ref && isLibrarySearchable(ref.libraryID);
    });
    if (!accessible.length) return { selected_items: [] };
    const items = (await Zotero.Items.getAsync(accessible.slice(0, 100)))
        .filter(item => item && isLibrarySearchable(item.libraryID));
    await Zotero.Items.loadDataTypes(items, ['itemData', 'creators']);
    const notes = items.filter(item => item.isNote());
    if (notes.length) await Zotero.Items.loadDataTypes(notes, ['note']);
    const selected_items = items.map(item => {
        const item_id = modelObjectId(item.libraryID, item.key);
        const title = item.isNote() ? item.getNoteTitle() : item.getDisplayTitle();
        if (isTableAttachment(item)) return tableRow(item_id, title);
        return { item_id, title, item_type: item.itemType, ...(item.isAttachment() && { attachment_id: item_id }),
            ...(item.isNote() && { note_id: item_id }) };
    });
    return { selected_items, total_selected: accessible.length };
}

export async function handleGetContext() {
    // Detached readers have their own window and no selected tab. Ignore
    // background readers when the user has switched back to the library.
    const recent = Services.wm.getMostRecentWindow('') as (Window & { reader?: _ZoteroTypes.ReaderInstance }) | null;
    const detached = recent?.closed ? undefined : recent?.reader;
    const win = detached ? recent : Services.wm.getMostRecentWindow('navigator:browser') as Window | null;
    if (!win || win.closed) return { view: 'none' };
    const tabs = win.Zotero_Tabs;
    const tab = tabs?._tabs?.find((t: { id: string }) => t.id === tabs.selectedID);
    const reader = detached ?? (tab && Zotero.Reader.getByTabID(tab.id));
    const table = selectedTableTabItemID(win);
    const id = table ?? reader?.itemID ?? tab?.data?.itemID;
    if (id) {
        const [item] = (await contextItems([id])).selected_items;
        if (!item) return { view: 'none' };
        if (item.item_type === 'table') return { view: 'table', table: item };
        if (item.item_type === 'note') return { view: 'note_editor', note: item };
        return { view: 'file_reader', attachment: item, page: captureReaderActionLocation(reader)?.currentPage };
    }
    const pane = win.ZoteroPane;
    const libraries = getSelectedLibraryIds(pane).filter(isLibrarySearchable).map(libraryRefForLibraryID);
    const selected_collections = getSelectedCollections(pane).filter(c => isLibrarySearchable(c.libraryID))
        .map(c => ({ collection_key: c.key, library: libraryRefForLibraryID(c.libraryID), name: c.name }));
    const selection = pane?.getSelectedItems(true) ?? [];
    return { view: 'library', libraries, selected_collections, ...await contextItems(selection) };
}
