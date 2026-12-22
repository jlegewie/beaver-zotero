import React, { useState } from 'react';
import { CSSItemTypeIcon, Icon, TableIcon } from '../../icons/icons';
import { truncateText } from '@beaver/agent-ui/utils/stringUtils';
import { itemTypeToIconName, ContentKind } from '@beaver/agent-core/types/citations';
import {
    ItemListView,
    ItemRowView,
    WebPageRowView,
    isAnnotationRow,
    isItemRow,
    isWebPageRow,
} from '@beaver/agent-core/run-state/toolResultViews';
import { getHost } from '@beaver/agent-ui/host';
import { useItemContextMenu } from '@beaver/agent-ui/chat/useItemContextMenu';
import { EXTERNAL_LIBRARY_ID } from '../../../../src/services/externalFiles';
import { AnnotationResultRow } from './AnnotationResultRow';
import { WebPageRowLayout } from '../../externalReferences/WebPageListItem';

/**
 * Shared renderer for hydrated item, annotation and web page rows.
 *
 * Each item row pairs its item-type icon (in a rounded tile) with a two-line
 * title/subtitle block; clicking reveals the item in the host library and
 * right-clicking opens the host's item menu. Rows are separated by a hairline
 * divider.
 */

/** Right-aligned labels are capped so they never crowd out the primary text. */
const LABEL_MAX_LENGTH = 24;

/** A Beaver table row (`item_type: "table"`): opened in its table view, not revealed. */
function isTableRow(row: ItemRowView): boolean {
    return row.item_type === 'table';
}

/** Whether a click opens the row's table; otherwise it reveals the item like any other row. */
function opensTable(row: ItemRowView): boolean {
    return isTableRow(row) && !!row.library_ref && !!getHost().navigation?.openTable;
}

/**
 * Activate an item row through the host. External-file rows (`library_id ===
 * EXTERNAL_LIBRARY_ID`, `zotero_key` holding the ext key) open the local copy in
 * the OS viewer; table rows open the table beside the clicked surface; every
 * other row reveals the item in the library pane. The host methods surface a
 * warning popup when the target is gone — a missing local copy or a deleted
 * library item — so the render layer only routes by the row's hydrated library
 * identity.
 */
function activateRow(row: ItemRowView, origin: Window | null): void {
    if (row.library_id === EXTERNAL_LIBRARY_ID) {
        getHost().navigation?.launchExternalFile(row.zotero_key);
        return;
    }
    if (opensTable(row)) {
        void getHost().navigation!.openTable!(`${row.library_ref}-${row.zotero_key}`, origin).catch(() => {});
        return;
    }
    getHost().navigation?.revealInLibrary({
        library_id: row.library_id,
        zotero_key: row.zotero_key,
        library_ref: row.library_ref,
    });
}

/**
 * The second line of an item row, split so only the parent bibliographic
 * identity is italicized.
 *
 * `prefix` (e.g. "Attached to ") renders in normal style; `text` is the body.
 * `italic` is true only when `text` is parent-item information ("Smith 2004.
 * Title"), so the relationship prefix and the standalone/external labels stay
 * upright.
 */
interface RowSubtitle {
    prefix: string | null;
    text: string;
    italic: boolean;
}

/**
 * Build the second-line content for an item row.
 *
 * Child-item rows whose headline is the item itself — attachment-headline (A)
 * rows (`item_type === "attachment"` with no `attachment_label`, so
 * `display_name` is the file's own name) and note (N) rows — describe their
 * parent relationship on the second line: "Attached to <parent bib>" when a
 * parent subtitle is present (the parent bib italicized), else a "Standalone …"
 * / "External file" label when there is none. Every other row (regular items,
 * and parent-centric (P) attachment rows that already headline the parent and
 * carry an `attachment_label`) renders `subtitle` as-is.
 */
function rowSubtitle(row: ItemRowView): RowSubtitle | null {
    if (isTableRow(row)) return { prefix: null, text: 'Table', italic: false };
    const isAttachmentHeadline = row.item_type === 'attachment' && !row.attachment_label;
    const isNote = row.item_type === 'note';
    if (!isAttachmentHeadline && !isNote) {
        return row.subtitle ? { prefix: null, text: row.subtitle, italic: false } : null;
    }
    if (row.subtitle) return { prefix: 'Attached to ', text: row.subtitle, italic: true };
    if (isNote) return { prefix: null, text: 'Standalone note', italic: false };
    const label = row.library_id === EXTERNAL_LIBRARY_ID ? 'External file' : 'Standalone attachment';
    return { prefix: null, text: label, italic: false };
}

interface RowEventProps {
    isHovered: boolean;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
}

/**
 * Optional trailing control per item row (a retry icon, for instance). Rendered
 * inside the clickable row, so the control must stop propagation itself if its
 * click should not also reveal the item.
 */
export type ItemRowAction = (row: ItemRowView) => React.ReactNode;

/**
 * One item row: type icon, `display_name`, then the subtitle. Also used by
 * cards that list items with more to say about each (`details` under the
 * subtitle, `label` in place of the location label at the right of line 1).
 */
export const ItemRow: React.FC<{
    row: ItemRowView;
    action?: ItemRowAction;
    onContextMenu?: (event: React.MouseEvent) => void;
    details?: React.ReactNode;
    label?: React.ReactNode;
} & RowEventProps> = ({
    row,
    action,
    onContextMenu,
    details,
    label,
    isHovered,
    onMouseEnter,
    onMouseLeave,
}) => {
    const iconType = itemTypeToIconName(
        row.item_type ?? undefined,
        (row.content_kind ?? undefined) as ContentKind | undefined,
    );
    const faded = row.status === 'error';
    const subtitle = rowSubtitle(row);
    const hasSecondLine = Boolean(subtitle) || Boolean(row.attachment_label);
    const isExternal = row.library_id === EXTERNAL_LIBRARY_ID;
    const isTable = isTableRow(row);
    const opensTableOnClick = opensTable(row);

    return (
        <div
            className={`display-flex flex-row items-start gap-25 p-2 cursor-pointer transition-colors ${isHovered ? 'bg-quinary' : ''} ${faded ? 'opacity-50' : ''}`}
            onClick={(event) => activateRow(row, event.currentTarget.ownerDocument?.defaultView ?? null)}
            onContextMenu={onContextMenu}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
            title={isExternal ? 'Click to open the file' : opensTableOnClick ? 'Click to open the table' : 'Click to reveal in Zotero'}
        >
            <div
                className="display-flex items-center justify-center flex-shrink-0 rounded-md ml-05 mt-010"
            >
                {isTable
                    ? <Icon icon={TableIcon} size={14} className="font-color-secondary" />
                    : <CSSItemTypeIcon itemType={iconType} className="scale-90" />}
            </div>
            <div className="display-flex flex-col flex-1 gap-05 min-w-0 font-color-primary">
                <div className="display-flex flex-row items-center gap-2 min-w-0">
                    <div className="truncate font-color-primary" style={{ fontSize: '0.925rem' }}>
                        {row.display_name}
                    </div>
                    {label ? (
                        <>
                            <div className="flex-1" />
                            <div className="text-sm font-color-secondary" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                                {label}
                            </div>
                        </>
                    ) : row.location_label && row.content_kind !== 'snapshot' && (
                        <>
                            <div className="flex-1" />
                            <div className="text-sm font-color-tertiary" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                                {truncateText(row.location_label, LABEL_MAX_LENGTH)}
                            </div>
                        </>
                    )}
                </div>
                {hasSecondLine && (
                    <div className="display-flex flex-row items-center gap-2 min-w-0">
                        {subtitle && (
                            <div className="truncate text-sm font-color-secondary">
                                {subtitle.prefix}
                                {subtitle.italic ? (
                                    <span className="font-italic">{subtitle.text}</span>
                                ) : (
                                    subtitle.text
                                )}
                            </div>
                        )}
                        {/* {row.attachment_label && (
                            <>
                                <div className="flex-1" />
                                <div className="text-sm font-color-tertiary" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                                    {truncateText(row.attachment_label, LABEL_MAX_LENGTH)}
                                </div>
                            </>
                        )} */}
                    </div>
                )}
                {details}
            </div>
            {action && (
                <div className="flex-shrink-0 display-flex items-center" style={{ alignSelf: 'center' }}>
                    {action(row)}
                </div>
            )}
        </div>
    );
};

/** A web page the tool read: its title and site; the click opens the page in the browser. */
const WebPageRow: React.FC<{ row: WebPageRowView; siteIcons?: Record<string, string> | null } & RowEventProps> = ({ row, siteIcons, ...events }) => (
    <WebPageRowLayout
        title={row.display_name}
        meta={row.site && row.site !== row.display_name ? row.site : null}
        url={row.url}
        icon={row.icon_host ? siteIcons?.[row.icon_host] : null}
        faded={row.status === 'error'}
        {...events}
    />
);

/** A stable key for a row: its library object, or its web page. */
function rowKey(row: ItemListView['items'][number], index: number): string {
    return isWebPageRow(row) ? `${row.kind}-${row.web_id}-${index}` : `${row.kind}-${row.library_id}-${row.zotero_key}-${index}`;
}

export const ItemListResultView: React.FC<{ view: ItemListView; rowAction?: ItemRowAction }> = ({ view, rowAction }) => {
    const [hoveredKey, setHoveredKey] = useState<string | null>(null);
    const { openItemMenu, itemMenu } = useItemContextMenu();

    if (view.items.length === 0) {
        return (
            <div className="p-3 text-sm font-color-tertiary">
                No items found
            </div>
        );
    }

    return (
        <div className="display-flex flex-col min-w-0">
            {view.items.map((row, index) => {
                const key = rowKey(row, index);
                const rowEvents: RowEventProps = {
                    isHovered: hoveredKey === key,
                    onMouseEnter: () => setHoveredKey(key),
                    onMouseLeave: () => setHoveredKey(null),
                };
                const isLast = index === view.items.length - 1;
                return (
                    <div key={key} className={isLast ? '' : 'border-bottom-quinary'}>
                        {isItemRow(row) ? (
                            <ItemRow
                                row={row}
                                action={rowAction}
                                // External files have no library entry to reveal or open.
                                onContextMenu={row.library_id === EXTERNAL_LIBRARY_ID ? undefined : (event) => openItemMenu(row, event)}
                                {...rowEvents}
                            />
                        ) : isAnnotationRow(row) ? (
                            <AnnotationResultRow
                                row={row}
                                variant="with-parent"
                                onContextMenu={(event) => openItemMenu(row, event)}
                                {...rowEvents}
                            />
                        ) : isWebPageRow(row) ? (
                            <WebPageRow row={row} siteIcons={view.site_icons} {...rowEvents} />
                        ) : null}
                    </div>
                );
            })}
            {itemMenu}
        </div>
    );
};

export default ItemListResultView;
