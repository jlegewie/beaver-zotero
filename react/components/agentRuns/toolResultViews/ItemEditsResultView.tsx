import React, { useState } from 'react';
import { collectionReferenceKey } from '@beaver/agent-core/types/zotero';
import { normalizeBackendCollection } from '@beaver/agent-core/run-state/toolResultTypes';
import type {
    CollectionEditRowView,
    ItemCollectionEditsView,
    ItemEditRowView,
    ItemEditsView,
    ItemRowView,
    ItemTagEditsView,
    TagEditRowView,
} from '@beaver/agent-core/run-state/toolResultViews';
import { getHost } from '@beaver/agent-ui/host';
import { useItemContextMenu } from '@beaver/agent-ui/chat/useItemContextMenu';
import { AlertIcon, ArrowRightIcon, ArrowUpRightIcon, CSSIcon, Icon, TagIcon } from '../../icons/icons';
import { ItemRow } from './ItemListResultView';
import {
    ITEM_LIST_FOLD,
    OPEN_ALL_LIMIT,
    TAG_SUMMARY_FOLD,
    collectionMoves,
    collectionRowId,
    groupCollectionRows,
    isInactiveStatus,
    itemEditsDisplayStatus,
    itemRowForDisplay,
    itemsForCollection,
    moveLabel,
    outcomeLabel,
    partitionItemEditRows,
    problemSummary,
    splitCollectionPath,
    tagCardRemoves,
    tagSummaryGroups,
    type ItemEditsDisplayStatus,
} from './itemEditsDisplay';

/**
 * Shared renderers for the item-edit views: one card per `edit_item_tags` /
 * `edit_item_collections` call, built only from the view model. The host
 * frames them with status and buttons.
 *
 * Both cards are lists of rows separated by hairlines. A target row (a
 * collection, the new tags, the problem items) has a chevron, an icon, a name
 * and signed counts, and opens to its items. Items use the app's standard
 * item row. A tag card sums up its tags as chips in labelled groups (new,
 * existing, removed), then lists its papers directly, each with its tags as a
 * line of text.
 */

interface ItemEditsCardProps<V extends ItemEditsView> {
    view: V;
    /** The host's live action status; wins over the status the view was built in. */
    status?: ItemEditsDisplayStatus | null;
}

type OpenItemMenu = (item: ItemRowView, event: React.MouseEvent) => void;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function cardClassName(status: ItemEditsDisplayStatus): string {
    return `item-edits-card${isInactiveStatus(status) ? ' item-edits-card--inactive' : ''}`;
}

function collectionReference(row: CollectionEditRowView) {
    const { collection } = row;
    return normalizeBackendCollection(collection, collection.library_id, collection.library_ref);
}

/** `+16` in green and `−2` in red. */
const SignedCounts: React.FC<{ added?: number; removed?: number }> = ({ added = 0, removed = 0 }) => (
    <span className="item-edit-counts" aria-hidden="true">
        {added > 0 && <span className="item-edit-add">+{added}</span>}
        {removed > 0 && <span className="item-edit-remove">−{removed}</span>}
    </span>
);

/**
 * A row that stands for a group of items: chevron, icon, name, an optional
 * second line and signed counts. With `onToggle` the whole row opens it (the
 * toggle button stretches over the row); without, it is a static line.
 */
const TargetRow: React.FC<{
    icon: React.ReactNode;
    name: string;
    /** Inline after the name: a badge, a legend, a reveal button. */
    after?: React.ReactNode;
    sub?: React.ReactNode;
    counts?: React.ReactNode;
    /** Spoken after the name: the counts and the move. */
    srLabel?: string;
    warn?: boolean;
    open?: boolean;
    onToggle?: () => void;
    onContextMenu?: (event: React.MouseEvent) => void;
    children?: React.ReactNode;
}> = ({ icon, name, after, sub, counts, srLabel, warn, open = false, onToggle, onContextMenu, children }) => {
    const panelId = React.useId();
    const label = (
        <>
            <span className="item-edit-target__name" dir="auto">{name}</span>
            {srLabel && <span className="sr-only">{srLabel}</span>}
        </>
    );
    return (
        <li className={`item-edit-target${open ? ' item-edit-target--open' : ''}${warn ? ' item-edit-target--warn' : ''}`}>
            <div
                className={`item-edit-target__header${onToggle ? ' item-edit-target__header--interactive' : ''}`}
                onContextMenu={onContextMenu}
            >
                <span className="item-edit-target__chevron" aria-hidden="true">
                    {onToggle && <Icon icon={ArrowRightIcon} />}
                </span>
                <span className="item-edit-target__icon" aria-hidden="true">{icon}</span>
                <span className="item-edit-target__main">
                    <span className="item-edit-target__line">
                        {onToggle ? (
                            <button
                                type="button"
                                className="item-edit-target__toggle"
                                aria-expanded={open}
                                aria-controls={panelId}
                                onClick={onToggle}
                                title={name}
                            >
                                {label}
                            </button>
                        ) : (
                            <span className="item-edit-target__label" title={name}>{label}</span>
                        )}
                        {after}
                    </span>
                    {sub}
                </span>
                {counts}
            </div>
            {onToggle && open && (
                <div className="item-edit-target__panel" id={panelId}>{children}</div>
            )}
        </li>
    );
};

/**
 * One item in the app's standard item row. A top-level item (a tag card's
 * paper) puts its icon in the target rows' icon column; a nested one (inside
 * an opened row) puts it under the target's name.
 */
const EditItem: React.FC<{
    row: ItemEditRowView;
    nested?: boolean;
    details?: React.ReactNode;
    onContextMenu: OpenItemMenu;
}> = ({ row, nested, details, onContextMenu }) => {
    const [hovered, setHovered] = useState(false);
    const outcome = outcomeLabel(row);
    return (
        <li className={`item-edit-item${nested ? ' item-edit-item--nested' : ''}`}>
            <ItemRow
                row={itemRowForDisplay(row.item)}
                label={outcome ?? undefined}
                details={details ?? (row.error ? <div className="item-edit-reason">{row.error}</div> : undefined)}
                onContextMenu={(event) => onContextMenu(row.item, event)}
                isHovered={hovered}
                onMouseEnter={() => setHovered(true)}
                onMouseLeave={() => setHovered(false)}
            />
        </li>
    );
};

/** Nested item rows inside an opened target row. */
const NestedItems: React.FC<{ rows: readonly ItemEditRowView[]; label: string; onContextMenu: OpenItemMenu }> = ({ rows, label, onContextMenu }) => (
    <ul className="item-edit-items" aria-label={label}>
        {rows.map((row, index) => (
            <EditItem
                key={`${row.item.library_ref ?? row.item.library_id}-${row.item.zotero_key}-${index}`}
                row={row}
                nested
                onContextMenu={onContextMenu}
            />
        ))}
    </ul>
);

/** The closing row for items that were not found or failed; it opens on a failure. */
const ProblemRow: React.FC<{ rows: readonly ItemEditRowView[]; onContextMenu: OpenItemMenu }> = ({ rows, onContextMenu }) => {
    const [open, setOpen] = useState(() => rows.some((row) => row.outcome === 'failed'));
    if (rows.length === 0) return null;
    return (
        <TargetRow
            warn
            icon={<Icon icon={AlertIcon} />}
            name={problemSummary(rows)}
            open={open}
            onToggle={() => setOpen((value) => !value)}
        >
            <NestedItems rows={rows} label="Items not changed" onContextMenu={onContextMenu} />
        </TargetRow>
    );
};

/** One collection: its name, its move, its counts, and its items on demand. */
const CollectionEditRow: React.FC<{
    row: CollectionEditRowView;
    view: ItemCollectionEditsView;
    moves: ReturnType<typeof collectionMoves>;
    isApplied: boolean;
    defaultOpen: boolean;
    openItemMenu: OpenItemMenu;
    openCollectionMenu: ReturnType<typeof useItemContextMenu>['openCollectionMenu'];
}> = ({ row, view, moves, isApplied, defaultOpen, openItemMenu, openCollectionMenu }) => {
    const [open, setOpen] = useState(defaultOpen);
    const id = collectionRowId(row);
    const { name } = splitCollectionPath(row);
    const ref = collectionReference(row);
    const added = row.added ?? 0;
    const removed = row.removed ?? 0;
    const move = moves.get(id);
    const moveText = added > 0
        ? moveLabel('from', move?.from ?? [], added)
        : moveLabel('to', move?.to ?? [], removed);
    const srLabel = [
        added > 0 ? `${isApplied ? 'added' : 'adds'} ${plural(added, 'item')}` : null,
        removed > 0 ? `${isApplied ? 'removed' : 'removes'} ${plural(removed, 'item')}` : null,
    ].filter(Boolean).join(', ');
    const reveal = () => { if (ref) getHost().navigation?.revealCollection(ref); };
    const members = open ? itemsForCollection(view, id) : null;
    const both = Boolean(members && members.added.length > 0 && members.removed.length > 0);
    return (
        <TargetRow
            icon={<CSSIcon name="collection" className="icon-16 scale-90" />}
            name={name}
            after={ref && (
                <button
                    type="button"
                    className="item-edit-target__reveal"
                    onClick={reveal}
                    aria-label={`Show ${name} in library`}
                    title="Show in library"
                >
                    <Icon icon={ArrowUpRightIcon} />
                </button>
            )}
            sub={moveText && <span className="item-edit-target__sub">{moveText}</span>}
            counts={<SignedCounts added={added} removed={removed} />}
            srLabel={`: ${srLabel}`}
            open={open}
            onToggle={() => setOpen((value) => !value)}
            onContextMenu={ref ? (event) => openCollectionMenu(ref, event) : undefined}
        >
            {members && (
                <>
                    {both && <div className="item-edit-direction">{isApplied ? 'Added' : 'Adding'}</div>}
                    {members.added.length > 0 && (
                        <NestedItems rows={members.added} label={`Items added to ${name}`} onContextMenu={openItemMenu} />
                    )}
                    {both && <div className="item-edit-direction">{isApplied ? 'Removed' : 'Removing'}</div>}
                    {members.removed.length > 0 && (
                        <NestedItems rows={members.removed} label={`Items removed from ${name}`} onContextMenu={openItemMenu} />
                    )}
                    {ref && (
                        <div className="item-edit-panel-foot">
                            <button type="button" className="item-edit-link" onClick={reveal}>
                                Show in library
                                <Icon icon={ArrowUpRightIcon} />
                            </button>
                        </div>
                    )}
                </>
            )}
        </TargetRow>
    );
};

/** The `edit_item_collections` card: collections under their parent, each opening to its items. */
export const ItemCollectionEditsResultView: React.FC<ItemEditsCardProps<ItemCollectionEditsView>> = ({ view, status }) => {
    const displayStatus = itemEditsDisplayStatus(view.status, status);
    const isApplied = displayStatus === 'applied';
    const { changing, problems } = partitionItemEditRows(view.items);
    const moves = collectionMoves(view);
    const { openItemMenu, openCollectionMenu, itemMenu } = useItemContextMenu();
    // A small card opens everything, so nothing has to be clicked to see the whole change.
    const openAll = view.collections.length === 1 || changing.length <= OPEN_ALL_LIMIT;
    const renderRow = (row: CollectionEditRowView) => {
        const ref = collectionReference(row);
        return (
            <CollectionEditRow
                key={ref ? collectionReferenceKey(ref) : collectionRowId(row)}
                row={row}
                view={view}
                moves={moves}
                isApplied={isApplied}
                defaultOpen={openAll}
                openItemMenu={openItemMenu}
                openCollectionMenu={openCollectionMenu}
            />
        );
    };
    return (
        <div className={cardClassName(displayStatus)}>
            {changing.length === 0 && (
                <div className="item-edits-empty">
                    {isApplied ? 'No item needed a change.' : 'Every item is already where it should be.'}
                </div>
            )}
            <ul className="item-edit-rows">
                {changing.length > 0 && groupCollectionRows(view.collections).map((group) => (
                    group.parent ? (
                        <li key={group.key} className="item-edit-group">
                            <div className="item-edit-parent" title={group.parent}>
                                <span className="item-edit-parent__icon" aria-hidden="true">
                                    <CSSIcon name="collection" className="icon-16 scale-90" />
                                </span>
                                <span className="item-edit-parent__name" dir="auto">{group.parent}</span>
                            </div>
                            <ul className="item-edit-rows item-edit-rows--nested">{group.rows.map(renderRow)}</ul>
                        </li>
                    ) : renderRow(group.rows[0])
                ))}
                <ProblemRow rows={problems} onContextMenu={openItemMenu} />
            </ul>
            {itemMenu}
        </div>
    );
};

/** One tag as a chip, with its item count on hover and a warning sign when it is a near-duplicate. */
const SummaryTag: React.FC<{ tag: TagEditRowView; kind: 'added' | 'removed'; isApplied: boolean }> = ({ tag, kind, isApplied }) => {
    const count = (kind === 'added' ? tag.added : tag.removed) ?? 0;
    const verb = kind === 'added' ? (isApplied ? 'Added to' : 'Adds to') : (isApplied ? 'Removed from' : 'Removes from');
    const similar = tag.similar_to ?? [];
    const warning = similar.length > 0
        ? `Similar to the existing ${similar.length === 1 ? 'tag' : 'tags'} ${similar.map((name) => `“${name}”`).join(', ')}`
        : null;
    return (
        <span className="item-edit-chip" title={[`${verb} ${plural(count, 'item')}`, warning].filter(Boolean).join('\n')}>
            <span className="item-edit-chip__name" dir="auto">{tag.name}</span>
            {warning && (
                <>
                    <Icon icon={AlertIcon} className="item-edit-chip__warn" aria-hidden="true" />
                    <span className="sr-only">{` (${warning})`}</span>
                </>
            )}
        </span>
    );
};

/** One labelled group of the summary: "New", "Existing" or "Removed", then its tags as chips. */
const SummaryLine: React.FC<{
    label: string;
    tags: readonly TagEditRowView[];
    kind: 'added' | 'removed';
    isApplied: boolean;
}> = ({ label, tags, kind, isApplied }) => {
    const [expanded, setExpanded] = useState(false);
    if (tags.length === 0) return null;
    // Folding one tag away saves nothing; show it instead.
    const folds = tags.length > TAG_SUMMARY_FOLD + 1;
    const visible = folds && !expanded ? tags.slice(0, TAG_SUMMARY_FOLD) : tags;
    return (
        <>
            <dt className="item-edit-summary__label">{label}</dt>
            <dd className={`item-edit-summary__tags${kind === 'removed' ? ' item-edit-summary__tags--removed' : ''}`}>
                {visible.map((tag) => (
                    <SummaryTag key={tag.name} tag={tag} kind={kind} isApplied={isApplied} />
                ))}
                {folds && (
                    <button
                        type="button"
                        className="item-edit-chip item-edit-chip--more"
                        aria-expanded={expanded}
                        onClick={() => setExpanded((value) => !value)}
                    >
                        {expanded ? 'Show fewer' : `+${tags.length - visible.length} more`}
                    </button>
                )}
            </dd>
        </>
    );
};

/** The card's tags in labelled groups of chips: the new ones, the existing ones, and the removed ones. */
const TagSummary: React.FC<{ view: ItemTagEditsView; isApplied: boolean }> = ({ view, isApplied }) => {
    const { created, existing, removed } = tagSummaryGroups(view);
    if (created.length + existing.length + removed.length === 0) return null;
    return (
        <li className="item-edit-summary">
            <dl className="item-edit-summary__grid">
                <SummaryLine label="New" tags={created} kind="added" isApplied={isApplied} />
                <SummaryLine label="Existing" tags={existing} kind="added" isApplied={isApplied} />
                <SummaryLine label="Removed" tags={removed} kind="removed" isApplied={isApplied} />
            </dl>
        </li>
    );
};

/**
 * A paper's tag changes as one line of text: after a tag icon, or, on a card
 * that also removes tags, as "+ added − removed".
 */
const TagChanges: React.FC<{ row: ItemEditRowView; signed: boolean; isApplied: boolean }> = ({ row, signed, isApplied }) => {
    const added = row.add ?? [];
    const removed = row.remove ?? [];
    if (added.length === 0 && removed.length === 0) return null;
    return (
        <div className="item-edit-change">
            {!signed && <Icon icon={TagIcon} className="item-edit-change__icon" aria-hidden="true" />}
            {added.length > 0 && (
                <span className="item-edit-change__part">
                    {signed && <span className="item-edit-change__sign item-edit-add" aria-hidden="true">+</span>}
                    <span className="sr-only">{isApplied ? 'added: ' : 'adds: '}</span>
                    <span dir="auto">{added.join(', ')}</span>
                </span>
            )}
            {removed.length > 0 && (
                <span className="item-edit-change__part">
                    <span className="item-edit-change__sign item-edit-remove" aria-hidden="true">−</span>
                    <span className="sr-only">{isApplied ? 'removed: ' : 'removes: '}</span>
                    <span className="item-edit-change__removed" dir="auto">{removed.join(', ')}</span>
                </span>
            )}
        </div>
    );
};

/** The `edit_item_tags` card: its tags in labelled groups, then each paper with its tags. */
export const ItemTagEditsResultView: React.FC<ItemEditsCardProps<ItemTagEditsView>> = ({ view, status }) => {
    const displayStatus = itemEditsDisplayStatus(view.status, status);
    const isApplied = displayStatus === 'applied';
    const { changing, problems } = partitionItemEditRows(view.items);
    const { openItemMenu, itemMenu } = useItemContextMenu();
    const [expanded, setExpanded] = useState(false);
    const signed = tagCardRemoves(view);
    // Folding one row away saves nothing; show it instead.
    const folds = changing.length > ITEM_LIST_FOLD + 1;
    const visible = folds && !expanded ? changing.slice(0, ITEM_LIST_FOLD) : changing;
    return (
        <div className={`${cardClassName(displayStatus)} item-edits-card--papers`}>
            {changing.length === 0 && (
                <div className="item-edits-empty">
                    {isApplied ? 'No item needed a change.' : 'Every item already has these tags.'}
                </div>
            )}
            <ul className="item-edit-rows" aria-label="Items and their tag changes">
                {changing.length > 0 && <TagSummary view={view} isApplied={isApplied} />}
                {visible.map((row, index) => (
                    <EditItem
                        key={`${row.item.library_ref ?? row.item.library_id}-${row.item.zotero_key}-${index}`}
                        row={row}
                        details={<TagChanges row={row} signed={signed} isApplied={isApplied} />}
                        onContextMenu={openItemMenu}
                    />
                ))}
                {folds && (
                    <li>
                        <button
                            type="button"
                            className={`item-edit-fold${expanded ? ' item-edit-fold--open' : ''}`}
                            aria-expanded={expanded}
                            onClick={() => setExpanded((value) => !value)}
                        >
                            <span className="item-edit-target__chevron" aria-hidden="true"><Icon icon={ArrowRightIcon} /></span>
                            {expanded ? 'Show fewer items' : `Show ${plural(changing.length - visible.length, 'more item')}`}
                        </button>
                    </li>
                )}
                <ProblemRow rows={problems} onContextMenu={openItemMenu} />
            </ul>
            {itemMenu}
        </div>
    );
};

/** Either item-edit card, by view type. */
export const ItemEditsResultView: React.FC<ItemEditsCardProps<ItemEditsView>> = ({ view, status }) => (
    view.view_type === 'item_tag_edits'
        ? <ItemTagEditsResultView view={view} status={status} />
        : <ItemCollectionEditsResultView view={view} status={status} />
);

export default ItemEditsResultView;
