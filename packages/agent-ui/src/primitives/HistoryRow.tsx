import React, { useCallback, useEffect, useRef, useState } from 'react';
import Icon from '../icons/Icon';
import MoreHorizontalIcon from '../icons/MoreHorizontalIcon';
import Spinner from '../icons/Spinner';
import ContextMenu, { MenuItem, MenuPosition } from './ContextMenu';
import { isImeKeyEvent } from './ime';

/**
 * How much a history row shows: one line with a right-aligned meta such as the
 * age (`compact`), one line whose surrounding list carries the dates (`nav`),
 * or two lines with details under the title (`detailed`).
 */
export type HistoryRowDensity = 'compact' | 'nav' | 'detailed';

/** One action shown as an icon button on the row (`quickActions`). */
export interface HistoryRowAction {
    label: string;
    /** Include the row name for assistive technology without lengthening the tooltip. */
    ariaLabel?: string;
    icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
    onClick: React.MouseEventHandler<HTMLButtonElement>;
    disabled?: boolean;
    /** In flight: a spinner in place of the icon, and unavailable. */
    loading?: boolean;
    /** Turns red on hover, like the menu's destructive entries. */
    danger?: boolean;
}

export interface HistoryRowProps {
    density: HistoryRowDensity;
    /** The plain title: the tooltip, the rename field's start value and the default accessible name. */
    name: string;
    /** What the title shows, when it differs from `name` (a search highlight). */
    nameContent?: React.ReactNode;
    /** Accessible name of the row's open button; defaults to `name`. */
    ariaLabel?: string;
    /** Shown right after the title and kept whole while it truncates (a status dot, a count). */
    markers?: React.ReactNode;
    /** Right-aligned at rest (an age, a count); the actions take its place on hover. */
    meta?: React.ReactNode;
    /** The second line of a `detailed` row. */
    secondary?: React.ReactNode;
    /** The chat or table open in this surface. */
    current?: boolean;
    expanded?: boolean;
    onOpen: (event: React.MouseEvent<HTMLButtonElement>) => void;
    /** The row's full menu, built when it opens (right-click, the ⋯ button, the context-menu key). */
    menuItems?: () => MenuItem[];
    /** Accessible name of the ⋯ button. */
    menuLabel?: string;
    /**
     * Icon buttons in place of the ⋯ button that opens `menuItems`; right-click
     * opens the menu either way.
     */
    quickActions?: HistoryRowAction[];
    /** Offer the full menu beside the quick actions. */
    showMore?: boolean;
    /** An action on the row is in flight: the actions give way to a spinner and the menu is unavailable. */
    busy?: boolean;
    /** While set, the title is an inline rename field. */
    rename?: Omit<RenameFieldProps, 'name' | 'ariaLabel'> | null;
    /** Double-clicking the title starts a rename. */
    onStartRename?: () => void;
    /** Extra attributes on the row element, such as `data-thread-id`. */
    rowAttributes?: Record<string, string | undefined>;
    /** Receives the row element (e.g. to load details once it is in view). */
    rowRef?: (element: HTMLDivElement | null) => void;
    className?: string;
}

/** Width of one action button and the gap between two, in px (kept in step with the sheet). */
const ACTION_SIZE = 24;
const ACTION_GAP = 2;
/** Space kept between the title and a hovered row's actions. */
const ACTION_INSET = 4;

interface RenameFieldProps {
    /** A grouped list keeps the draft and caret when a row changes groups. */
    field?: {
        draft: string;
        ref: (input: HTMLInputElement | null) => void;
        track: (input: HTMLInputElement) => void;
    };
    name: string;
    ariaLabel: string;
    onCommit: (name: string) => void;
    onCancel: () => void;
}

/**
 * The inline rename field: Enter or leaving the field saves, Escape cancels.
 * An unchanged or empty name cancels. Keys an IME is composing with are left
 * to the IME.
 */
const HistoryRenameField: React.FC<RenameFieldProps> = ({ name, ariaLabel, onCommit, onCancel, field }) => {
    const [draft, setDraft] = useState(field?.draft ?? name);
    const inputRef = useRef<HTMLInputElement | null>(null);
    // Enter and Escape end the edit; the blur that follows must not end it again.
    const doneRef = useRef(false);

    useEffect(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
    }, []);

    const finish = (commit: boolean) => {
        if (doneRef.current) return;
        doneRef.current = true;
        const next = draft.trim();
        if (commit && next && next !== name) onCommit(next);
        else onCancel();
    };

    return (
        <input
            ref={field?.ref ?? inputRef}
            type="text"
            className="history-row-rename"
            value={draft}
            aria-label={ariaLabel}
            dir="auto"
            onChange={e => {
                field?.track(e.currentTarget);
                setDraft(e.target.value);
            }}
            onSelect={e => field?.track(e.currentTarget)}
            onBlur={e => {
                if (!field) return finish(true);
                // A row moving to another group remounts its field there.
                const input = e.currentTarget;
                input.ownerDocument.defaultView?.setTimeout(() => {
                    if (input.isConnected) finish(true);
                }, 0);
            }}
            onClick={e => e.stopPropagation()}
            onKeyDown={e => {
                e.stopPropagation();
                if (isImeKeyEvent(e.nativeEvent)) return;
                if (e.key === 'Enter') { e.preventDefault(); finish(true); }
                else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
            }}
        />
    );
};

/**
 * One chat or table in a history list. The title opens it; the actions sit
 * at the right edge and appear while the row is hovered or focused or its
 * menu is open, taking the place of the right-aligned meta. At rest the
 * title uses the full width; while the actions show, it gives way to them,
 * and a truncated title scrolls slowly to its end so it can be read whole.
 * Right-click opens the row's menu at the pointer.
 */
const HistoryRow: React.FC<HistoryRowProps> = ({
    density,
    name,
    nameContent,
    ariaLabel,
    markers,
    meta,
    secondary,
    current = false,
    expanded,
    onOpen,
    menuItems,
    menuLabel,
    quickActions,
    showMore = false,
    busy = false,
    rename,
    onStartRename,
    rowAttributes,
    rowRef: onRowElement,
    className,
}) => {
    const [menuOpen, setMenuOpen] = useState(false);
    const [menuPosition, setMenuPosition] = useState<MenuPosition>({ x: 0, y: 0 });
    const menuButtonRef = useRef<HTMLButtonElement | null>(null);
    const rowRef = useRef<HTMLDivElement | null>(null);
    const nameRef = useRef<HTMLSpanElement | null>(null);
    // Stable, so React does not detach and reattach the row on every render.
    const setRowElement = useCallback((element: HTMLDivElement | null) => {
        rowRef.current = element;
        onRowElement?.(element);
    }, [onRowElement]);

    const menuAvailable = !!menuItems && !busy;
    const showMenuButton = menuAvailable && (!quickActions || showMore);
    const actionCount = busy ? 1 : (quickActions?.length ?? 0) + Number(showMenuButton);
    const actionsWidth = actionCount ? actionCount * ACTION_SIZE + (actionCount - 1) * ACTION_GAP + ACTION_INSET : 0;

    /** Opens the menu under the ⋯ button, or at the row's right edge when there is none. */
    const openMenuAtAnchor = () => {
        const anchor = menuButtonRef.current ?? rowRef.current;
        const rect = anchor?.getBoundingClientRect();
        if (!rect) return;
        // Under the pointer, which is on the button's right half.
        setMenuPosition({ x: (menuButtonRef.current ? rect.left : rect.right - ACTION_SIZE) - 6, y: rect.bottom + 5 });
        setMenuOpen(true);
    };

    /**
     * Right-click anywhere on the row opens its menu at the pointer, in place
     * of the native context menu. A context menu event with no pointer
     * position hangs from the anchor instead. (On macOS, Zotero re-dispatches
     * a keyboard-invoked one at the focused element's corner, which then
     * counts as a pointer position.)
     */
    const handleContextMenu = (e: React.MouseEvent) => {
        if (!menuAvailable || rename) return;
        e.preventDefault();
        e.stopPropagation();
        // The open menu is a child of the row; a right-click on it must not
        // drag the menu under the pointer.
        if ((e.target as Element).closest('[role="menu"]')) return;
        if (e.clientX === 0 && e.clientY === 0) {
            openMenuAtAnchor();
            return;
        }
        setMenuPosition({ x: e.clientX, y: e.clientY });
        setMenuOpen(true);
    };

    // A truncated title scrolls to its end while the row is hovered. The
    // distance is measured on enter, once the hovered row has made room for
    // its actions, and handed to the sheet, which animates it at a fixed pace.
    const handleRowEnter = () => {
        const el = nameRef.current;
        if (!el) return;
        const overflow = el.scrollWidth - el.clientWidth;
        if (overflow <= 0) return;
        // Past the fade at the title's end, so its last characters are legible.
        const distance = overflow + 14;
        el.style.setProperty('--history-row-name-overflow', `${distance}px`);
        el.style.setProperty('--history-row-name-scroll-duration', `${Math.max(1.5, distance / 30)}s`);
        el.classList.add('history-row-name-scrolling');
    };
    const handleRowLeave = () => {
        nameRef.current?.classList.remove('history-row-name-scrolling');
    };

    const classes = [
        'history-row',
        `history-row-${density}`,
        current ? 'history-row-current' : '',
        menuOpen ? 'history-row-menu-open' : '',
        rename ? 'history-row-editing' : '',
        className ?? '',
    ].filter(Boolean).join(' ');

    const titleLine = (
        <span className="history-row-line">
            {rename ? (
                <HistoryRenameField name={name} ariaLabel="Name" {...rename} />
            ) : (
                <span className="history-row-name" ref={nameRef}>
                    <span className="history-row-name-text" dir="auto">{nameContent ?? name}</span>
                </span>
            )}
            {markers && <span className="history-row-markers">{markers}</span>}
            {meta && !rename && <span className="history-row-meta">{meta}</span>}
        </span>
    );
    const secondaryLine = secondary && <span className="history-row-secondary">{secondary}</span>;

    return (
        <div
            ref={setRowElement}
            className={classes}
            style={{ '--history-row-actions-width': `${actionsWidth}px` } as React.CSSProperties}
            onMouseEnter={handleRowEnter}
            onMouseLeave={handleRowLeave}
            onContextMenu={handleContextMenu}
            {...rowAttributes}
        >
            {rename ? (
                <div className="history-row-main">
                    {titleLine}
                    {secondaryLine}
                </div>
            ) : (
                <button
                    type="button"
                    className="history-row-main"
                    aria-expanded={expanded}
                    aria-current={current ? 'page' : undefined}
                    aria-label={ariaLabel && ariaLabel !== name ? ariaLabel : undefined}
                    title={name}
                    onClick={onOpen}
                    onDoubleClick={onStartRename}
                >
                    {titleLine}
                    {secondaryLine}
                </button>
            )}
            {!rename && actionCount > 0 && (
                <div className="history-row-actions">
                    {busy ? (
                        <span className="history-row-spinner" role="status" aria-label="Working"><Spinner size={12} /></span>
                    ) : quickActions?.map(action => (
                        <button
                            key={action.label}
                            type="button"
                            className={`history-row-action${action.danger ? ' history-row-action-danger' : ''}`}
                            aria-label={action.ariaLabel ?? action.label}
                            title={action.label}
                            disabled={action.disabled || action.loading}
                            onClick={e => { e.stopPropagation(); action.onClick(e); }}
                        >
                            {action.loading ? <Spinner size={12} /> : <Icon icon={action.icon} />}
                        </button>
                    ))}
                    {showMenuButton && (
                        <button
                            type="button"
                            ref={menuButtonRef}
                            className="history-row-action"
                            aria-label={menuLabel ?? `Actions for ${name}`}
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            onClick={e => {
                                e.stopPropagation();
                                openMenuAtAnchor();
                                // The menu takes focus; the button must not keep its focus ring.
                                menuButtonRef.current?.blur();
                            }}
                        >
                            <Icon icon={MoreHorizontalIcon} />
                        </button>
                    )}
                </div>
            )}
            {/* Outside the actions, whose hover-only opacity and pointer
                events must not apply to the menu. The menu handles its keys
                on the document, so it closes once focus leaves it. */}
            {menuItems && menuOpen && (
                <div
                    style={{ display: 'contents' }}
                    onBlur={e => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setMenuOpen(false);
                    }}
                >
                    <ContextMenu
                        menuItems={menuItems()}
                        isOpen={menuOpen}
                        onClose={() => setMenuOpen(false)}
                        position={menuPosition}
                        useFixedPosition={true}
                    />
                </div>
            )}
        </div>
    );
};

export default HistoryRow;
