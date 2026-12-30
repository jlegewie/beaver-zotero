import React from 'react';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { FileIcon, FileViewIcon, Icon, PinIcon } from '../icons';
import { getHost } from '../host';
import type { MenuItem } from '../primitives/ContextMenu';
import { truncateText } from '../utils/stringUtils';
import { ChipButton } from './ChipButton';
import { ChipRemovableIcon } from './ChipRemovableIcon';
import { ChipWithPopup, type ChipPopupAction, type ChipPopupContent, type ChipPopupSubtitle } from './ChipPopup';
import { useRemoveContextMenu } from './useRemoveContextMenu';

/** Omit on read-only history chips. */
export interface ChipRemoveConfig {
    onRemove: () => void;
    /** Omitted when there is nothing else to remove. */
    onRemoveAll?: () => void;
}

/**
 * Shared chip body. `remove` adds the hover "x" and the Remove context menu;
 * `itemRef` adds the host's item menu (show in library, open, show file) and
 * `menuItems` fixed entries for objects that are not items.
 */
export function ChipShell({
    icon,
    label,
    trailing,
    popup,
    onClick,
    remove,
    itemRef,
    menuItems,
    className = '',
    ariaLabel,
    invalid = false,
}: {
    icon: React.ReactNode;
    label: string;
    trailing?: React.ReactNode;
    popup?: ChipPopupContent | null;
    onClick?: () => void;
    remove?: ChipRemoveConfig;
    itemRef?: ZoteroItemReference;
    menuItems?: MenuItem[];
    /** Marks a source that cannot be used: red outline and label. */
    invalid?: boolean;
    className?: string;
    ariaLabel?: string;
}) {
    const { isRemoveMenuOpen, contextMenuHandlers, removeHandlers, removeMenu } = useRemoveContextMenu({
        onRemove: () => remove?.onRemove(),
        onRemoveAll: remove?.onRemoveAll,
        canEdit: Boolean(remove),
        itemRef,
        extraMenuItems: menuItems,
    });

    const button = (
        <ChipButton onClick={onClick} className={invalid ? 'border-red' : className} aria-label={ariaLabel} {...contextMenuHandlers}>
            {remove ? (
                <ChipRemovableIcon
                    normalIcon={icon}
                    removeHandlers={removeHandlers}
                    removeMenuOpen={isRemoveMenuOpen}
                />
            ) : (
                icon
            )}
            <span className={`truncate${invalid ? ' font-color-red' : ''}`} dir="auto">{label}</span>
            {trailing}
        </ChipButton>
    );

    return (
        <>
            {popup ? (
                <ChipWithPopup popup={popup} suppressed={isRemoveMenuOpen}>
                    {button}
                </ChipWithPopup>
            ) : (
                button
            )}
            {removeMenu}
        </>
    );
}

function compactQuoteSource(source: string): string {
    const limit = 40;
    if (source.length <= limit) return source;
    const year = source.match(/ \d{4}$/)?.[0] ?? '';
    return source.slice(0, limit - year.length).trimEnd() + '…' + year;
}

/** A transient selection can be kept. A saved excerpt may have no navigation target. */
export function QuoteChip({ text, source, page, locator, onAttach, open, remove }: {
    text: string;
    source: string;
    page?: string | number | null;
    locator?: string;
    onAttach?: () => void;
    open?: { label: string; onClick: () => void };
    remove?: ChipRemoveConfig;
}) {
    const passage = text.trim().replace(/\s+/g, ' ');
    const excerpt = truncateText(passage, 22);
    const pageLabel = locator ? `(${locator})` : page ? `(p.${page})` : '';
    const heading = onAttach ? 'Text Selection' : `From ${compactQuoteSource(source)}`;
    const pageSuffix = pageLabel ? ` ${pageLabel}` : '';
    const icon = <span className="quote-glyph" aria-hidden="true">“</span>;
    const action = onAttach
        ? { icon: PinIcon, label: 'Click to keep this quote' }
        : open && { icon: FileViewIcon, label: open.label };
    return (
        <ChipShell
            className={onAttach ? 'quote-chip live-quote' : 'quote-chip'}
            ariaLabel={`${onAttach ? 'Keep selection' : open?.label ?? 'Quote'}, ${excerpt}, ${source}${pageSuffix}`}
            icon={icon}
            label={excerpt}
            trailing={pageLabel && <span className="whitespace-nowrap">{pageLabel}</span>}
            popup={{
                icon,
                title: heading + pageSuffix,
                subtitle: { text: truncateText(passage, 160) },
                action,
            }}
            onClick={onAttach ?? open?.onClick}
            menuItems={open && [{ ...open, icon: FileViewIcon }]}
            remove={remove}
        />
    );
}

/** Render supplied paper metadata without fetching the source or validating access. */
export function PaperChip({ label, iconName = 'document', subtitle, itemRef, action, remove, menuItems }: {
    label: string;
    iconName?: string;
    subtitle?: ChipPopupSubtitle | null;
    itemRef?: ZoteroItemReference;
    action?: ChipPopupAction & { onClick: () => void };
    remove?: ChipRemoveConfig;
    menuItems?: MenuItem[];
}) {
    const icon = (className?: string) => getHost().components?.itemTypeIcon({ itemType: iconName, className })
        ?? <Icon icon={FileIcon} className={className} />;
    return (
        <ChipShell
            icon={<span className="scale-80">{icon()}</span>}
            label={truncateText(label, 30)}
            popup={{ icon: icon('scale-90'), title: label, subtitle, action }}
            onClick={action?.onClick}
            itemRef={itemRef}
            remove={remove}
            menuItems={menuItems}
        />
    );
}
