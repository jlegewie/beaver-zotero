import React, { useId, useState } from 'react';
import {
    collectionReferenceKey,
} from '@beaver/agent-core/types/zotero';
import { normalizeBackendCollection } from '@beaver/agent-core/run-state/toolResultTypes';
import { itemTypeToIconName } from '@beaver/agent-core/types/citations';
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
import {
    AlertIcon,
    ArrowDownIcon,
    ArrowRightIcon,
    ArrowUpRightIcon,
    CSSIcon,
    CSSItemTypeIcon,
    Icon,
} from '../../icons/icons';
import {
    ITEM_TABLE_FOLD,
    collectionMoves,
    collectionNames,
    collectionRowId,
    isInactiveStatus,
    itemEditRowText,
    itemEditsDisplayStatus,
    itemsForCollection,
    moveLabel,
    outcomeLabel,
    partitionItemEditRows,
    quietOutcomeSummary,
    splitCollectionPath,
    tagShare,
    type ItemEditsDisplayStatus,
} from './itemEditsDisplay';

/**
 * Shared renderers for the item-edit views: one card per `edit_item_tags` /
 * `edit_item_collections` call, built only from the view model. The host
 * frames them with status and buttons; reveal clicks go through the
 * navigation host.
 */

interface ItemEditsCardProps<V extends ItemEditsView> {
    view: V;
    /** The host's live action status; wins over the status the view was built in. */
    status?: ItemEditsDisplayStatus | null;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function revealItem(item: ItemRowView): void {
    getHost().navigation?.revealInLibrary({
        library_id: item.library_id,
        zotero_key: item.zotero_key,
        library_ref: item.library_ref,
    });
}

function collectionReference(row: CollectionEditRowView) {
    const { collection } = row;
    return normalizeBackendCollection(collection, collection.library_id, collection.library_ref);
}

/** A compact `+name` / `−name` change mark inside an item row. */
const ChangeMark: React.FC<{ kind: 'add' | 'remove'; label: string }> = ({ kind, label }) => (
    <span className={`item-edit-mark item-edit-mark--${kind}`} title={`${kind === 'add' ? 'Adds' : 'Removes'} ${label}`}>
        <span aria-hidden="true" className="item-edit-mark__sign">{kind === 'add' ? '+' : '−'}</span>
        <span className="sr-only">{kind === 'add' ? 'adds ' : 'removes '}</span>
        <span className="item-edit-mark__label">{label}</span>
    </span>
);

/**
 * One item: its type icon, title and author-year, then the item's own
 * changes. The whole row is a button that reveals the item.
 */
const ItemEditRow: React.FC<{
    row: ItemEditRowView;
    /** Names for the row's change ids (collections); tag names show as they are. */
    names?: Map<string, string>;
    /** Hide the row's changes, when the surrounding group already says them. */
    showChanges?: boolean;
    onContextMenu?: (event: React.MouseEvent) => void;
}> = ({ row, names, showChanges = true, onContextMenu }) => {
    const { title, meta } = itemEditRowText(row.item);
    const label = outcomeLabel(row);
    const adds = showChanges ? row.add ?? [] : [];
    const removes = showChanges ? row.remove ?? [] : [];
    const name = (id: string) => names?.get(id) ?? id;
    return (
        <li className={`item-edit-row${row.outcome ? ' item-edit-row--quiet' : ''}`}>
            <button
                type="button"
                className="item-edit-row__button"
                onClick={() => revealItem(row.item)}
                onContextMenu={onContextMenu}
                title={row.error ? `${title}\n${row.error}` : `${title}\nShow in library`}
            >
                <span className="item-edit-row__icon" aria-hidden="true">
                    <CSSItemTypeIcon itemType={itemTypeToIconName(row.item.item_type ?? undefined, undefined)} className="scale-90" />
                </span>
                <span className="item-edit-row__body">
                    <span className="item-edit-row__headline">
                        <span className="item-edit-row__title" dir="auto">{title}</span>
                        {meta && <span className="item-edit-row__meta">{meta}</span>}
                        {label && (
                            <span className={`item-edit-row__outcome${row.outcome === 'failed' ? ' item-edit-row__outcome--failed' : ''}`}>
                                {label}
                            </span>
                        )}
                    </span>
                    {(adds.length > 0 || removes.length > 0) && (
                        <span className="item-edit-row__changes">
                            {adds.map((value) => <ChangeMark key={`+${value}`} kind="add" label={name(value)} />)}
                            {removes.map((value) => <ChangeMark key={`-${value}`} kind="remove" label={name(value)} />)}
                        </span>
                    )}
                    {row.outcome === 'failed' && row.error && (
                        <span className="item-edit-row__error">{row.error}</span>
                    )}
                </span>
            </button>
        </li>
    );
};

/** A list of item rows that folds after {@link ITEM_TABLE_FOLD}. */
const ItemEditList: React.FC<{
    rows: readonly ItemEditRowView[];
    label: string;
    names?: Map<string, string>;
    showChanges?: boolean;
    fold?: number;
}> = ({ rows, label, names, showChanges, fold = ITEM_TABLE_FOLD }) => {
    const [expanded, setExpanded] = useState(false);
    const { openItemMenu, itemMenu } = useItemContextMenu();
    const listId = useId();
    // Folding one row away saves nothing; show it instead.
    const folds = rows.length > fold + 1;
    const visible = folds && !expanded ? rows.slice(0, fold) : rows;
    const hidden = rows.length - visible.length;
    return (
        <>
            <ul className="item-edit-list" aria-label={label} id={listId}>
                {visible.map((row, index) => (
                    <ItemEditRow
                        key={`${row.item.library_ref ?? row.item.library_id}-${row.item.zotero_key}-${index}`}
                        row={row}
                        names={names}
                        showChanges={showChanges}
                        onContextMenu={(event) => openItemMenu(row.item, event)}
                    />
                ))}
            </ul>
            {folds && (
                <button
                    type="button"
                    className="item-edits-more"
                    aria-expanded={expanded}
                    aria-controls={listId}
                    onClick={() => setExpanded((value) => !value)}
                >
                    <Icon icon={expanded ? ArrowDownIcon : ArrowRightIcon} className="item-edits-more__icon" />
                    {expanded ? 'Show fewer' : `Show ${plural(hidden, 'more item')}`}
                </button>
            )}
            {itemMenu}
        </>
    );
};

/** Items left alone: a muted, collapsed disclosure at the foot of a card. */
const QuietItems: React.FC<{ rows: readonly ItemEditRowView[]; names?: Map<string, string> }> = ({ rows, names }) => {
    const [open, setOpen] = useState(false);
    const panelId = useId();
    if (rows.length === 0) return null;
    return (
        <div className="item-edits-quiet">
            <button
                type="button"
                className="item-edits-quiet__toggle"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setOpen((value) => !value)}
            >
                <Icon icon={open ? ArrowDownIcon : ArrowRightIcon} className="item-edits-more__icon" />
                {quietOutcomeSummary(rows)}
            </button>
            {open && (
                <div id={panelId}>
                    <ItemEditList rows={rows} label="Items left unchanged" names={names} />
                </div>
            )}
        </div>
    );
};

/** A section heading inside a card. */
const SectionLabel: React.FC<{ children: React.ReactNode; id?: string }> = ({ children, id }) => (
    <div className="item-edits-section-label" id={id}>{children}</div>
);

/**
 * A tag chip: `+name ×17`. The chip's fill shows the share of the card's items
 * that gain the tag, so a tag on most items stands out without reading the
 * numbers. A removal is outlined and struck through.
 */
const TagEditChip: React.FC<{
    tag: TagEditRowView;
    kind: 'add' | 'remove';
    itemCount: number;
    isApplied: boolean;
}> = ({ tag, kind, itemCount, isApplied }) => {
    const count = (kind === 'add' ? tag.added : tag.removed) ?? 0;
    const share = tagShare(count, itemCount);
    const showCount = itemCount > 1 && count > 0;
    const verb = kind === 'add'
        ? (isApplied ? 'Added to' : 'Adds to')
        : (isApplied ? 'Removed from' : 'Removes from');
    const description = `${verb} ${count} of ${plural(itemCount, 'item')}`;
    return (
        <li
            className={`item-edit-tag item-edit-tag--${kind}`}
            style={kind === 'add' ? { ['--item-edit-share' as string]: `${Math.round(share * 100)}%` } : undefined}
            title={`${tag.name}\n${description}`}
        >
            <span aria-hidden="true" className="item-edit-tag__sign">{kind === 'add' ? '+' : '−'}</span>
            <span className="item-edit-tag__name" dir="auto">{tag.name}</span>
            {showCount && <span className="item-edit-tag__count" aria-hidden="true">×{count}</span>}
            {kind === 'add' && tag.new && <span className="item-edit-badge">new</span>}
            <span className="sr-only">{`: ${description}${kind === 'add' && tag.new ? ', new tag' : ''}`}</span>
        </li>
    );
};

/** The `edit_item_tags` card: the tag summary, then the items and their tags. */
export const ItemTagEditsResultView: React.FC<ItemEditsCardProps<ItemTagEditsView>> = ({ view, status }) => {
    const displayStatus = itemEditsDisplayStatus(view.status, status);
    const isApplied = displayStatus === 'applied';
    const { changing, quiet } = partitionItemEditRows(view.items);
    const adds = view.tags.filter((tag) => (tag.added ?? 0) > 0);
    const removes = view.tags.filter((tag) => (tag.removed ?? 0) > 0);
    const similar = view.tags.filter((tag) => tag.new && (tag.similar_to?.length ?? 0) > 0);
    const tagsLabelId = useId();
    // One item: its row already says every tag, so the summary is the row.
    const showSummary = view.item_count > 1 || changing.length !== 1;
    return (
        <div className={`item-edits-card${isInactiveStatus(displayStatus) ? ' item-edits-card--inactive' : ''}`}>
            {showSummary && (adds.length > 0 || removes.length > 0) && (
                <section className="item-edits-section" aria-labelledby={tagsLabelId}>
                    <SectionLabel id={tagsLabelId}>Tags</SectionLabel>
                    <ul className="item-edit-tags">
                        {adds.map((tag) => (
                            <TagEditChip key={`+${tag.name}`} tag={tag} kind="add" itemCount={view.item_count} isApplied={isApplied} />
                        ))}
                        {removes.map((tag) => (
                            <TagEditChip key={`-${tag.name}`} tag={tag} kind="remove" itemCount={view.item_count} isApplied={isApplied} />
                        ))}
                    </ul>
                </section>
            )}
            {similar.length > 0 && (
                <ul className="item-edits-hints" aria-label="Similar existing tags">
                    {similar.map((tag) => (
                        <li key={tag.name} className="item-edits-hint">
                            <Icon icon={AlertIcon} className="item-edits-hint__icon" />
                            <span>
                                <span className="font-color-primary" dir="auto">{tag.name}</span>
                                {' is new · similar: '}
                                {tag.similar_to!.map((name, index) => (
                                    <React.Fragment key={name}>
                                        {index > 0 && ', '}
                                        <span className="font-color-primary" dir="auto">{name}</span>
                                    </React.Fragment>
                                ))}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
            {changing.length > 0 && (
                <section className="item-edits-section item-edits-section--items">
                    {showSummary && <SectionLabel>{plural(changing.length, 'item')}</SectionLabel>}
                    <ItemEditList rows={changing} label="Items and their tag changes" />
                </section>
            )}
            {changing.length === 0 && (
                <div className="item-edits-empty">
                    {isApplied ? 'No item needed a change.' : 'Every item already has these tags.'}
                </div>
            )}
            <QuietItems rows={quiet} />
        </div>
    );
};

/** One destination or source: its path, its counts, and its items on demand. */
const CollectionEditRow: React.FC<{
    row: CollectionEditRowView;
    view: ItemCollectionEditsView;
    names: Map<string, string>;
    moves: ReturnType<typeof collectionMoves>;
    isApplied: boolean;
    defaultOpen: boolean;
}> = ({ row, view, names, moves, isApplied, defaultOpen }) => {
    const [open, setOpen] = useState(defaultOpen);
    const { openCollectionMenu, itemMenu } = useItemContextMenu();
    const panelId = useId();
    const id = collectionRowId(row);
    const { parent, name } = splitCollectionPath(row);
    const ref = collectionReference(row);
    const added = row.added ?? 0;
    const removed = row.removed ?? 0;
    const move = moves.get(id);
    const moveText = added > 0
        ? moveLabel('from', move?.from ?? [], added)
        : moveLabel('to', move?.to ?? [], removed);
    const members = itemsForCollection(view, id);
    const counts = [
        added > 0 ? `${isApplied ? 'added' : 'adds'} ${plural(added, 'item')}` : null,
        removed > 0 ? `${isApplied ? 'removed' : 'removes'} ${plural(removed, 'item')}` : null,
    ].filter(Boolean).join(', ');
    return (
        <li className={`item-edit-collection${open ? ' item-edit-collection--open' : ''}`}>
            <div className="item-edit-collection__header">
                <button
                    type="button"
                    className="item-edit-collection__toggle"
                    aria-expanded={open}
                    aria-controls={panelId}
                    aria-label={`${row.path ?? name}: ${counts}${moveText ? `, ${moveText}` : ''}`}
                    onClick={() => setOpen((value) => !value)}
                    onContextMenu={ref ? (event) => openCollectionMenu(ref, event) : undefined}
                >
                    <Icon icon={open ? ArrowDownIcon : ArrowRightIcon} className="item-edit-collection__chevron" />
                    <span className="item-edit-collection__icon" aria-hidden="true">
                        <CSSIcon name="collection" className="icon-16 scale-90" />
                    </span>
                    <span className="item-edit-collection__text">
                        <span className="item-edit-collection__path" title={row.path ?? name}>
                            {parent && <span className="item-edit-collection__parent" dir="auto">{parent}</span>}
                            <span className="item-edit-collection__name" dir="auto">{name}</span>
                        </span>
                        {moveText && <span className="item-edit-collection__move">{moveText}</span>}
                    </span>
                    <span className="item-edit-collection__counts" aria-hidden="true">
                        {added > 0 && <span className="item-edit-count item-edit-count--add">+{added}</span>}
                        {removed > 0 && <span className="item-edit-count item-edit-count--remove">−{removed}</span>}
                    </span>
                </button>
                {ref && (
                    <button
                        type="button"
                        className="item-edit-collection__reveal"
                        onClick={() => getHost().navigation?.revealCollection(ref)}
                        aria-label={`Show ${name} in library`}
                        title="Show in library"
                    >
                        <Icon icon={ArrowUpRightIcon} />
                    </button>
                )}
            </div>
            {open && (
                <div className="item-edit-collection__items" id={panelId}>
                    {/* A collection that both gains and loses items says which list is which. */}
                    {members.added.length > 0 && members.removed.length > 0 && (
                        <div className="item-edit-collection__direction" aria-hidden="true">{isApplied ? 'Added' : 'Adding'}</div>
                    )}
                    {members.added.length > 0 && (
                        <ItemEditList
                            rows={members.added}
                            label={`Items added to ${name}`}
                            names={names}
                            showChanges={false}
                        />
                    )}
                    {members.added.length > 0 && members.removed.length > 0 && (
                        <div className="item-edit-collection__direction" aria-hidden="true">{isApplied ? 'Removed' : 'Removing'}</div>
                    )}
                    {members.removed.length > 0 && (
                        <ItemEditList
                            rows={members.removed}
                            label={`Items removed from ${name}`}
                            names={names}
                            showChanges={false}
                        />
                    )}
                </div>
            )}
            {itemMenu}
        </li>
    );
};

/** The `edit_item_collections` card: one row per collection, each expanding to its items. */
export const ItemCollectionEditsResultView: React.FC<ItemEditsCardProps<ItemCollectionEditsView>> = ({ view, status }) => {
    const displayStatus = itemEditsDisplayStatus(view.status, status);
    const isApplied = displayStatus === 'applied';
    const { quiet } = partitionItemEditRows(view.items);
    const names = collectionNames(view);
    const moves = collectionMoves(view);
    const labelId = useId();
    return (
        <div className={`item-edits-card${isInactiveStatus(displayStatus) ? ' item-edits-card--inactive' : ''}`}>
            {view.collections.length > 0 ? (
                <section className="item-edits-section item-edits-section--collections" aria-labelledby={labelId}>
                    <SectionLabel id={labelId}>{plural(view.collections.length, 'collection')}</SectionLabel>
                    <ul className="item-edit-collections">
                        {view.collections.map((row) => {
                            const ref = collectionReference(row);
                            return (
                                <CollectionEditRow
                                    key={ref ? collectionReferenceKey(ref) : collectionRowId(row)}
                                    row={row}
                                    view={view}
                                    names={names}
                                    moves={moves}
                                    isApplied={isApplied}
                                    defaultOpen={view.collections.length === 1}
                                />
                            );
                        })}
                    </ul>
                </section>
            ) : (
                <div className="item-edits-empty">
                    {isApplied ? 'No item needed a change.' : 'Every item is already where it should be.'}
                </div>
            )}
            <QuietItems rows={quiet} names={names} />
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
