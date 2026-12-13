import React, { useState } from 'react';
import type { AgentAction } from '../../../agents/agentActions';
import {
    importItemDisplayJson,
    itemJsonDisplay,
    type ImportItemProposedData,
    type ImportItemResultData,
    type ZoteroCreatorJson,
    type ZoteroItemJson,
} from '@beaver/agent-core/types/itemImport';
import {
    ArrowDownIcon,
    ArrowRightIcon,
    ArrowUpRightIcon,
    CancelCircleIcon,
    CSSIcon,
    CSSItemTypeIcon,
    FileIcon,
    Icon,
    MoreHorizontalIcon,
    TagIcon,
} from '../../../components/icons/icons';
import MenuButton from '@beaver/agent-ui/primitives/MenuButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { useItemContextMenu } from '@beaver/agent-ui/chat/useItemContextMenu';
import { revealSource } from '../../../utils/sourceUtils';
import { selectCollection, selectLibrary } from '../../../utils/selectItem';
import { usePdfFetchStatus } from '../../../hooks/useBackgroundTasks';
import { enrichmentNote, importFileIconName, importSourceBadge, importSourceDetail } from '../../../utils/importItemDisplay';
import { fullTextRowLabel, shortenActionError } from './agentActionViewHelpers';
import { resolveLibraryRef } from '../../../../src/utils/libraryIdentity';

type ActionStatus = 'pending' | 'applied' | 'rejected' | 'undone' | 'error' | 'awaiting';

const WEB_CONTENT_TYPES = new Set(['webpage', 'blogPost', 'forumPost', 'newspaperArticle', 'magazineArticle', 'encyclopediaArticle', 'presentation']);

/** Fields the details view shows elsewhere, or that only describe the lookup. */
const HIDDEN_FIELDS = new Set(['title', 'abstractNote', 'extra', 'accessDate', 'dateAdded', 'dateModified', 'libraryCatalog', 'rights']);

/** Abstracts longer than this start clamped. */
const LONG_ABSTRACT = 400;

interface ImportItemsPreviewProps {
    /** `import_item` actions of one `create_items` call. */
    actions: AgentAction[];
    /** Batch status of the card; a declined batch strikes every row. */
    status?: ActionStatus;
    /**
     * Whether the `create_items` call is still open. Rows show a running PDF
     * fetch or snapshot only then: Beaver stops following them once it returns.
     */
    isCallOpen?: boolean;
    /** Full text of each created item by Zotero key, from the call's return. */
    fullTextByKey?: ReadonlyMap<string, string | null>;
}

/** Shared frame for the status chips in an import row so they line up in height, padding and type size. */
const CHIP_CLASS = 'display-flex items-center gap-1 text-xs px-15 rounded-md whitespace-nowrap';
const CHIP_STYLE: React.CSSProperties = { border: '1px solid var(--fill-quinary)', lineHeight: '1.5' };

const Badge: React.FC<{ label: string; caution?: boolean; tooltip?: string }> = ({ label, caution, tooltip }) => {
    const badge = (
        <span
            className={`${CHIP_CLASS} ${caution ? 'font-color-orange' : 'font-color-secondary'}`}
            style={CHIP_STYLE}
        >
            {label}
        </span>
    );
    return tooltip ? <Tooltip content={tooltip} singleLine={tooltip.length < 70}>{badge}</Tooltip> : badge;
};

/** Zotero's localized label for a field, item type or creator type; the raw name if Zotero has none. */
function localized(kind: 'field' | 'itemType' | 'creatorType', name: string): string {
    try {
        const label = kind === 'field'
            ? Zotero.ItemFields.getLocalizedString(name)
            : kind === 'itemType'
                ? Zotero.ItemTypes.getLocalizedString(name)
                : Zotero.CreatorTypes.getLocalizedString(name);
        if (label) return label;
    } catch {
        // Unknown to this Zotero version: fall through to the raw name.
    }
    return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
}

/** The item's fields in Zotero's order for its type, then any others. */
function orderedFields(json: ZoteroItemJson): Array<[string, string]> {
    const values = new Map<string, string>();
    for (const [name, value] of Object.entries(json)) {
        if (HIDDEN_FIELDS.has(name) || ['itemType', 'creators', 'tags', 'notes', 'collections', 'relations'].includes(name)) continue;
        const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
        if (text) values.set(name, text);
    }
    if (values.get('journalAbbreviation') === values.get('publicationTitle')) values.delete('journalAbbreviation');
    let order: string[] = [];
    try {
        const typeID = Zotero.ItemTypes.getID(json.itemType);
        order = typeID ? Zotero.ItemFields.getItemTypeFields(typeID).map((id: number) => Zotero.ItemFields.getName(id) as string) : [];
    } catch {
        order = [];
    }
    const known = order.filter((name) => values.has(name));
    const rest = Array.from(values.keys()).filter((name) => !known.includes(name));
    return [...known, ...rest].map((name) => [name, values.get(name)!]);
}

function creatorName(creator: ZoteroCreatorJson): string {
    return creator.name?.trim() || [creator.firstName, creator.lastName].filter(Boolean).join(' ').trim();
}

/** Creators grouped by role, in order of first appearance: [["Author", "A; B"], ["Editor", "C"]]. */
function creatorRows(creators: ZoteroCreatorJson[] | undefined): Array<[string, string]> {
    const groups = new Map<string, string[]>();
    for (const creator of creators ?? []) {
        const name = creatorName(creator);
        if (!name) continue;
        const role = creator.creatorType || 'author';
        groups.set(role, [...(groups.get(role) ?? []), name]);
    }
    return Array.from(groups.entries()).map(([role, names]) => [localized('creatorType', role), names.join('; ')]);
}

function openUrl(url: string) {
    try {
        Zotero.launchURL(url);
    } catch {
        // Nothing to open with.
    }
}

const FieldValue: React.FC<{ name: string; value: string }> = ({ name, value }) => {
    const href = name === 'url' && /^https?:\/\//i.test(value)
        ? value
        : name === 'DOI' ? `https://doi.org/${value.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')}` : null;
    if (!href) return <>{value}</>;
    return (
        <button type="button" className="import-item-link" onClick={() => openUrl(href)}>
            {value}
        </button>
    );
};

/** Everything known about one import: its fields, abstract, source, file and notes. */
const ImportItemDetails: React.FC<{
    data: ImportItemProposedData;
    json: ZoteroItemJson | undefined;
    fileStatus: string | null;
}> = ({ data, json, fileStatus }) => {
    const rows: Array<[string, React.ReactNode]> = [];
    if (json) {
        rows.push([localized('field', 'itemType'), localized('itemType', json.itemType)]);
        for (const [label, names] of creatorRows(json.creators)) rows.push([label, names]);
        for (const [name, value] of orderedFields(json)) {
            rows.push([localized('field', name), <FieldValue key={name} name={name} value={value} />]);
        }
    }
    const source = [importSourceDetail(data), data.resolution?.translator].filter(Boolean).join(' · ');
    if (source) rows.push(['Source', source]);
    if (data.file) rows.push(['File', [data.file.filename ?? 'File', fileStatus].filter(Boolean).join(' · ')]);
    const abstract = typeof json?.abstractNote === 'string' ? json.abstractNote.trim() : '';
    const enrichment = enrichmentNote(data);
    const warnings = data.warnings ?? [];
    const [fullAbstract, setFullAbstract] = useState(false);
    const clampAbstract = abstract.length > LONG_ABSTRACT && !fullAbstract;

    return (
        <div className="import-item-details">
            {rows.length > 0 && (
                <div className="import-item-fields">
                    {rows.map(([label, value], index) => (
                        <React.Fragment key={index}>
                            <div className="import-item-field-label">{label}</div>
                            <div className="import-item-field-value">{value}</div>
                        </React.Fragment>
                    ))}
                </div>
            )}
            {abstract && (
                <div className="display-flex flex-col gap-05">
                    <div className="import-item-section-label">
                        Abstract{enrichment ? <span className="font-color-tertiary"> · {enrichment}</span> : null}
                    </div>
                    <div className={`import-item-abstract${clampAbstract ? ' import-item-abstract-clamped' : ''}`}>{abstract}</div>
                    {abstract.length > LONG_ABSTRACT && (
                        <button type="button" className="import-item-link text-sm" onClick={() => setFullAbstract((value) => !value)}>
                            {fullAbstract ? 'Show less' : 'Show more'}
                        </button>
                    )}
                </div>
            )}
            {warnings.length > 0 && (
                <div className="display-flex flex-col gap-05">
                    <div className="import-item-section-label">Notes</div>
                    <ul className="import-item-notes">
                        {warnings.map((warning, index) => <li key={index}>{warning}</li>)}
                    </ul>
                </div>
            )}
        </div>
    );
};

/** One `import_item` row; a component so it can subscribe to its background task. */
const ImportItemRow: React.FC<{
    action: AgentAction;
    cardStatus?: ActionStatus;
    isCallOpen: boolean;
    /** The item's full text from the call's return; undefined when it does not say. */
    fullText: string | null | undefined;
}> = ({ action, cardStatus, isCallOpen, fullText }) => {
    const data = action.proposed_data as ImportItemProposedData;
    const result = action.result_data as ImportItemResultData | undefined;
    const status = action.status as ActionStatus;
    const [expanded, setExpanded] = useState(false);
    const { openItemMenu, itemMenu } = useItemContextMenu();

    const applied = status === 'applied' && !!result?.zotero_key;
    const followsFetch = applied && isCallOpen;
    const attachmentTask = usePdfFetchStatus(followsFetch ? result?.library_id : undefined, followsFetch ? result?.zotero_key : undefined);
    const fetching = followsFetch && attachmentTask.isLoading;
    const createdRef = applied ? { library_id: result!.library_id, zotero_key: result!.zotero_key, library_ref: result!.library_ref } : null;

    const json = importItemDisplayJson(data);
    const display = json ? itemJsonDisplay(json) : null;
    const badge = importSourceBadge(data);
    const file = data?.file;
    const isWeb = !!display && WEB_CONTENT_TYPES.has(display.itemType);
    const errorCode = (action.error_details as any)?.error_code;
    const alreadyInLibrary = status === 'error' && errorCode === 'already_in_library';
    const failed = status === 'error' && !alreadyInLibrary;
    const errorText = status === 'error' && action.error_message
        ? (alreadyInLibrary ? 'Already in your library' : shortenActionError(action.error_message))
        : null;
    const notDone = status === 'error' || status === 'rejected' || status === 'undone';
    // A library attachment is moved under the new item, not copied. Its status is
    // only in the details: on the row, the file line under the item says enough.
    const fileStatus = !file
        ? null
        : file.attachment
            ? (status === 'applied' ? null : notDone ? 'stays standalone' : 'moves under the new item')
            : status === 'applied'
                ? (file.mode === 'link' ? 'linked' : 'attached')
                : notDone
                    ? 'not attached'
                    : (file.mode === 'link' ? 'will be linked' : 'will be attached');

    const meta = display
        ? isWeb
            ? [display.venue ?? display.site, display.year].filter(Boolean).join(' · ')
            : [display.creatorsSummary, display.year, display.venue].filter(Boolean).join(' · ')
        : '';

    const struck = status === 'rejected' || status === 'undone' || cardStatus === 'rejected' || cardStatus === 'undone';
    const textClass = (defaultClass: string = 'font-color-primary') => (struck ? 'font-color-tertiary line-through' : defaultClass);

    const toggle = () => setExpanded((value) => !value);
    const onHeaderClick = (event: React.MouseEvent<HTMLDivElement>) => {
        // Selecting text in the row should not toggle it.
        const selection = event.currentTarget.ownerDocument.defaultView?.getSelection();
        if (selection && !selection.isCollapsed) return;
        toggle();
    };

    const showFullText = applied && !file && fullText !== undefined;

    return (
        <div onContextMenu={createdRef ? (event) => openItemMenu(createdRef, event) : undefined}>
            {itemMenu}
            <div className="import-item-header display-flex flex-row items-start gap-2" onClick={onHeaderClick}>
                <div className="import-item-icon">
                    {failed
                        ? <Icon icon={CancelCircleIcon} className="font-color-red" />
                        : display
                            ? <CSSItemTypeIcon itemType={display.itemType} className="scale-85" />
                            : <Icon icon={FileIcon} className="font-color-secondary scale-85" />}
                </div>

                <div className="display-flex flex-col gap-1 flex-1 min-w-0">
                    <div className={textClass()}>
                        {display?.title ?? file?.filename ?? 'Untitled item'}
                        {createdRef && (
                            <>
                                {'\u00A0'}
                                <Tooltip content="Reveal in Zotero" singleLine>
                                    <span
                                        className="import-item-reveal"
                                        role="button"
                                        aria-label="Reveal in Zotero"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            revealSource(createdRef, data.collection_ids?.[0] ?? data.collection_keys?.[0]);
                                        }}
                                    >
                                        <Icon icon={ArrowUpRightIcon} />
                                    </span>
                                </Tooltip>
                            </>
                        )}
                    </div>
                    {meta && (
                        <div className="display-flex flex-row items-center gap-15 min-w-0">
                            {meta && <span className={`${textClass('font-color-secondary')} truncate`}>{meta}</span>}
                        </div>
                    )}
                    {file && !failed && (
                        <Tooltip content={file.path ?? file.filename ?? ''} singleLine>
                            <span className="display-flex items-center gap-1 text-base font-color-secondary truncate" style={{ maxWidth: '100%' }}>
                                {/* Kept whole: a long file name would otherwise squeeze the icon. */}
                                <CSSItemTypeIcon itemType={importFileIconName(file)} className="flex-none" />
                                <span className="truncate min-w-0">{file.filename ?? 'File'}</span>
                                {/* The status stays whole; a long file name is what gets cut. */}
                                {fileStatus && !file.attachment && <span className="flex-none">· {fileStatus}</span>}
                            </span>
                        </Tooltip>
                    )}
                    {errorText && <div className="font-color-secondary text-sm">{errorText}</div>}
                    {(showFullText || fetching || badge) && (
                        <div className="display-flex flex-row flex-wrap items-center gap-1 min-w-0">
                            {showFullText && (
                                <span className={`${CHIP_CLASS} bg-chip font-color-secondary`} style={CHIP_STYLE}>
                                    {fullTextRowLabel(fullText)}
                                </span>
                            )}
                            {fetching && (
                                <div className={`${CHIP_CLASS} font-color-secondary`} style={CHIP_STYLE}>
                                    <Spinner size={10} />
                                    <span>{attachmentTask.kind === 'snapshot' ? 'Saving snapshot…' : 'Getting PDF…'}</span>
                                </div>
                            )}
                            {badge && (
                                <span className="display-flex flex-shrink-0">
                                    <Badge label={badge.label} caution={badge.caution} tooltip={badge.tooltip} />
                                </span>
                            )}
                        </div>
                    )}
                </div>

                <div className="flex-shrink-0" onClick={(event) => event.stopPropagation()}>
                    <button
                        type="button"
                        className="import-item-toggle"
                        aria-expanded={expanded}
                        aria-label={expanded ? 'Hide details' : 'Show details'}
                        onClick={toggle}
                    >
                        <Icon icon={ArrowDownIcon} style={{ transform: expanded ? 'rotate(180deg)' : undefined }} />
                    </button>
                </div>
            </div>
            {expanded && (
                <ImportItemDetails data={data} json={json} fileStatus={fileStatus} />
            )}
        </div>
    );
};

export interface Destination {
    library: Zotero.Library | null;
    libraryName: string;
    /** The target collections; a single one comes with its parent path. */
    path: Zotero.Collection[];
    others: Zotero.Collection[];
    tags: string[];
}

/** Where the items go: library, collections (looked up locally) and tags. */
export function destinationOf(data: ImportItemProposedData | undefined): Destination | null {
    if (!data) return null;
    const libraryId = resolveLibraryRef({ library_ref: data.library_ref, library_id: data.library_id });
    const library = libraryId ? ((Zotero.Libraries.get(libraryId) as Zotero.Library | false) || null) : null;
    const libraryName = data.library_name ?? (library as any)?.name;
    const collections = (data.collection_keys ?? [])
        .map((key) => {
            if (!libraryId) return null;
            try {
                return (Zotero.Collections.getByLibraryAndKey(libraryId, key) as Zotero.Collection | false) || null;
            } catch {
                return null;
            }
        })
        .filter((collection): collection is Zotero.Collection => !!collection);
    const tags = (data.tags ?? []).filter(Boolean);
    if (!libraryName && !collections.length && !tags.length) return null;

    const path: Zotero.Collection[] = [];
    let others: Zotero.Collection[] = [];
    if (collections.length === 1) {
        // Keep every parent available in the menu, even for deeply nested targets.
        const seen = new Set<string>();
        for (let current: Zotero.Collection | null = collections[0]; current && !seen.has(current.key);) {
            seen.add(current.key);
            path.unshift(current);
            current = current.parentID ? ((Zotero.Collections.get(current.parentID) as Zotero.Collection | false) || null) : null;
        }
    } else {
        others = collections;
    }
    return { library, libraryName: libraryName ?? 'Library', path, others, tags };
}

/** "Group › Collection › Subcollection", for a place too small for the bar. */
export function destinationLabel({ libraryName, path, others }: Destination, compact = false): string {
    if (compact && path.length > 2) return `${libraryName} › … › ${path[path.length - 1].name}`;
    return [libraryName, ...[...path, ...others].map((collection) => collection.name)].join(' › ');
}

const Crumb: React.FC<{ icon: string; label: string; iconOnly?: boolean; title?: string; onClick?: () => void }> = ({ icon, label, iconOnly, title, onClick }) => (
    <button type="button" className="import-crumb" aria-label={label} title={title ?? label} onClick={onClick} disabled={!onClick}>
        <CSSIcon name={icon} className="icon-16 import-crumb-icon" />
        {!iconOnly && <span className="truncate">{label}</span>}
    </button>
);

const CrumbSeparator: React.FC = () => (
    <Icon icon={ArrowRightIcon} className="import-crumb-separator" aria-hidden />
);

/** Folders hidden from the compact path still reveal their collections in Zotero. */
const CollectionMenu: React.FC<{ collections: Zotero.Collection[]; parents?: boolean }> = ({ collections, parents }) => {
    const label = parents ? 'Parent collections' : 'Other collections';
    return (
        <MenuButton
            variant="ghost-secondary"
            icon={parents ? MoreHorizontalIcon : undefined}
            buttonLabel={parents ? undefined : `+${collections.length}`}
            align={parents ? 'start' : 'end'}
            ariaLabel={label}
            menuKey={collections.map((collection) => collection.key).join('/')}
            tooltipContent={label}
            menuItems={collections.map((collection) => ({
                label: collection.name,
                onClick: () => { void selectCollection(collection); },
            }))}
        />
    );
};

/** The tool preview includes tags here. The import card shows them after the PDF status. */
export const DestinationBar: React.FC<{ destination: Destination; compact?: boolean }> = ({ destination, compact }) => {
    const { library, libraryName, path, others, tags } = destination;
    const parents = compact ? path.slice(0, -1) : [];
    // Show at most eight collections inline in the tool preview.
    const visible = path.slice(compact ? -1 : -8);
    const extra = compact ? others.slice(1) : [];
    const isGroup = (library as any)?.libraryType === 'group';
    return (
        <div className="import-destination">
            <div className="import-crumbs">
                <Crumb
                    icon={isGroup ? 'library-group' : 'library'}
                    label={libraryName}
                    iconOnly={compact && (path.length > 0 || others.length > 0)}
                    onClick={library ? () => { void selectLibrary(library); } : undefined}
                />
                {parents.length > 0 && (
                    <>
                        <CrumbSeparator />
                        <CollectionMenu collections={parents} parents />
                    </>
                )}
                {visible.map((collection) => (
                    <React.Fragment key={collection.key}>
                        <CrumbSeparator />
                        <Crumb
                            icon="collection"
                            label={collection.name}
                            title={compact ? destinationLabel(destination) : undefined}
                            onClick={() => { void selectCollection(collection); }}
                        />
                    </React.Fragment>
                ))}
                {others.length > 0 && <CrumbSeparator />}
                {(compact ? others.slice(0, 1) : others).map((collection) => (
                    <Crumb key={collection.key} icon="collection" label={collection.name} onClick={() => { void selectCollection(collection); }} />
                ))}
                {extra.length > 0 && <CollectionMenu collections={extra} />}
            </div>
            {!compact && tags.length > 0 && (
                <div className="import-destination-tags">
                    {tags.map((tag) => (
                        <span key={tag} className="import-tag" title={`Tag: ${tag}`}>
                            {/* <CSSIcon name="tag" className="icon-16 import-tag-icon" /> */}
                            <Icon icon={TagIcon} className="scale-90 mr-020" />
                            <span className="truncate">{tag}</span>
                        </span>
                    ))}
                </div>
            )}
        </div>
    );
};

/**
 * Approval card and run view for `import_item` actions (create_items v2).
 * Rows render the item JSON the user is approving: what gets written.
 */
export const ImportItemsPreview: React.FC<ImportItemsPreviewProps> = ({ actions, status, isCallOpen = false, fullTextByKey }) => {
    // Citation imports name no destination: they go wherever the user is when clicking.
    const destination = destinationOf(actions[0]?.proposed_data as ImportItemProposedData | undefined);
    return (
        <div className="import-items-preview px-3 py-2">
            {destination && <DestinationBar destination={destination} />}
            <div className="display-flex flex-col gap-3">
                {actions.map((action) => (
                    <ImportItemRow
                        key={action.id}
                        action={action}
                        cardStatus={status}
                        isCallOpen={isCallOpen}
                        fullText={action.result_data?.zotero_key ? fullTextByKey?.get(action.result_data.zotero_key) : undefined}
                    />
                ))}
            </div>
        </div>
    );
};

export default ImportItemsPreview;
