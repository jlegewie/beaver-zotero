import { formatAnnotationPage } from '@beaver/agent-ui/utils/pageLabels';
import React from 'react';
import { ZoteroIcon, ZOTERO_ICONS } from '../../icons/ZoteroIcon';
import { AnnotationTooltip, getAnnotationTooltipIcon, getAnnotationTypeLabel } from '../AnnotationTooltip';
import { AnnotationRowView } from '@beaver/agent-core/run-state/toolResultViews';
import { getHost } from '@beaver/agent-ui/host';

/**
 * Shared, client-agnostic annotation row rendered from an {@link AnnotationRowView}.
 *
 * Used by both the standalone annotation list (get_annotations / find_annotations)
 * and the annotation rows an item list can contain (get_metadata). The row opens
 * the annotation through the navigation host.
 *
 * The tooltip shows the type, page, and a body of `text`/`comment`. Those fields
 * carry a bounded preview, not the full annotation body.
 */

/** Variant for source context vs. inline page label. */
export type AnnotationRowVariant = 'compact' | 'with-parent';

/** Annotation glyph by type (Zotero skin icons). */
function annotationGlyph(type: string | null | undefined): string {
    switch (type) {
        case 'highlight':
            return ZOTERO_ICONS.ANNOTATE_HIGHLIGHT;
        case 'underline':
            return ZOTERO_ICONS.ANNOTATE_UNDERLINE;
        case 'image':
            return ZOTERO_ICONS.ANNOTATE_AREA;
        case 'text':
            return ZOTERO_ICONS.ANNOTATE_TEXT;
        case 'note':
        default:
            return ZOTERO_ICONS.ANNOTATION;
    }
}

interface AnnotationResultRowProps {
    row: AnnotationRowView;
    variant: AnnotationRowVariant;
    isHovered: boolean;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    /** Right-click handler, typically `useItemContextMenu().openItemMenu` bound to the row. */
    onContextMenu?: (event: React.MouseEvent) => void;
    footerLabel?: string;
}

export const AnnotationResultRow: React.FC<AnnotationResultRowProps> = ({
    row,
    variant,
    isHovered,
    onMouseEnter,
    onMouseLeave,
    onContextMenu,
    footerLabel = 'Click to view in Zotero Reader',
}) => {
    const placeholder = row.annotation_type
        ? `${row.annotation_type.charAt(0).toUpperCase()}${row.annotation_type.slice(1)} annotation`
        : 'Annotation';
    const primary = row.text || row.comment || placeholder;
    const hasText = Boolean(row.text);
    const pageText = formatAnnotationPage(row);
    const tooltipBody = [row.text, row.comment].filter(Boolean).join('\n\n');

    const handleClick = () => {
        getHost().navigation?.openAnnotation({
            library_id: row.library_id,
            zotero_key: row.zotero_key,
            library_ref: row.library_ref,
        });
    };

    const node = (
        <div
            className={`display-flex flex-row items-start gap-25 p-2 ml-1 cursor-pointer rounded-sm transition user-select-none ${isHovered ? 'bg-quinary' : ''}`}
            onClick={handleClick}
            onContextMenu={onContextMenu}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
        >
            <ZoteroIcon
                icon={annotationGlyph(row.annotation_type)}
                size={14}
                color={row.color ?? undefined}
                className="flex-shrink-0 mt-020"
            />
            <div className="display-flex flex-col flex-1 min-w-0 gap-05">
                {variant === 'with-parent' ? (
                    <>
                        <div
                            className={`text-base truncate min-w-0 font-color-primary`}
                        >
                            {primary}
                        </div>
                        {(row.source_display_name || pageText) && (
                            <div className="font-color-secondary text-sm display-flex min-w-0">
                                {row.source_display_name && <span className="truncate min-w-0">{row.source_display_name}</span>}
                                {pageText && (
                                    <span className="flex-shrink-0 truncate" style={{ maxWidth: '50%' }}>
                                        {row.source_display_name && ', '}{pageText}
                                    </span>
                                )}
                            </div>
                        )}
                    </>
                ) : (
                    <div className="display-flex flex-row items-baseline gap-2 min-w-0">
                        <div
                            className={`text-base truncate min-w-0 flex-1 ${
                                hasText || row.comment ? 'font-color-secondary' : 'font-color-tertiary italic'
                            }`}
                        >
                            {primary}
                        </div>
                        {pageText && (
                            <div className="font-color-tertiary text-base flex-shrink-0 truncate" style={{ maxWidth: '50%' }}>
                                {pageText}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );

    return (
        <AnnotationTooltip
            typeLabel={getAnnotationTypeLabel(row.annotation_type ?? undefined)}
            pageDisplay={pageText}
            body={tooltipBody || primary}
            footerLabel={footerLabel}
            typeIcon={getAnnotationTooltipIcon(row.annotation_type ?? undefined)}
            stayOpenOnAnchorClick
        >
            {node}
        </AnnotationTooltip>
    );
};

export default AnnotationResultRow;
