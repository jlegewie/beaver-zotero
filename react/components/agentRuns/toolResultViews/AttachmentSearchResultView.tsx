import { formatPdfPage } from '@beaver/agent-core/citations/pageDisplay';
import React, { useState } from 'react';
import { CSSItemTypeIcon, ArrowDownIcon, ArrowRightIcon, ExternalLinkIcon, Icon } from '../../icons/icons';
import { itemTypeToIconName, ContentKind } from '@beaver/agent-core/types/citations';
import {
    AttachmentSearchView,
    AttachmentSearchRowView,
    AttachmentMatchView,
} from '@beaver/agent-core/run-state/toolResultViews';
import { getHost } from '@beaver/agent-ui/host';
import { useItemContextMenu } from '@beaver/agent-ui/chat/useItemContextMenu';

/**
 * Shared renderer for the {@link AttachmentSearchView} view model
 * (find_in_attachments and fulltext_search).
 *
 * Each attachment renders as a header row with nested matches. Reveal/open and
 * match navigation route through the navigation host.
 */

/**
 * Word-token boundary shared with the backend tokenizer (Unicode letters,
 * digits, underscore).
 */
const TOKEN_RE = /[\p{L}\p{N}_]+/gu;

/** Leading context kept before the first hit when re-anchoring a preview. */
const PREVIEW_LEAD_CHARS = 20;

/** A phrase as lowercase word tokens, matched against consecutive snippet tokens. */
type Phrase = string[];

/** Half-open character range of one highlight within a snippet. */
type HighlightRange = [number, number];

function tokenizePhrase(text: string): Phrase {
    return Array.from(text.toLowerCase().matchAll(TOKEN_RE), (m) => m[0]);
}

/**
 * What to mark in previews. A producer that sends `highlight_phrases` owns
 * the decision (an empty list marks nothing); legacy producers omit it and
 * every query term is marked individually.
 */
function highlightPhrasesFor(view: AttachmentSearchView): Phrase[] {
    if (view.highlight_phrases == null) {
        return Array.from(new Set(tokenizePhrase(view.query)), (term) => [term]);
    }
    // Invalid explicit values must not invent query hits or break rendering.
    if (!Array.isArray(view.highlight_phrases)) return [];
    return view.highlight_phrases
        .filter((phrase): phrase is string => typeof phrase === 'string')
        .map(tokenizePhrase)
        .filter((phrase) => phrase.length > 0);
}

/** Merged character ranges where any phrase occurs as consecutive tokens. */
function phraseRanges(snippet: string, phrases: Phrase[]): HighlightRange[] {
    if (phrases.length === 0) return [];
    const tokens = Array.from(snippet.matchAll(TOKEN_RE), (m) => ({
        token: m[0].toLowerCase(),
        start: m.index,
        end: m.index + m[0].length,
    }));
    const ranges: HighlightRange[] = [];
    for (let i = 0; i < tokens.length; i++) {
        for (const phrase of phrases) {
            if (i + phrase.length > tokens.length) continue;
            let matches = true;
            for (let k = 0; k < phrase.length; k++) {
                // Allow word spacing and hyphenated compounds, but not punctuation
                // that can separate clauses or sentences.
                const gap = k > 0 ? snippet.slice(tokens[i + k - 1].end, tokens[i + k].start) : '';
                if (tokens[i + k].token !== phrase[k] || !/^[\s\-\u2010\u2011]*$/u.test(gap)) {
                    matches = false;
                    break;
                }
            }
            if (matches) ranges.push([tokens[i].start, tokens[i + phrase.length - 1].end]);
        }
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: HighlightRange[] = [];
    for (const range of ranges) {
        const last = merged[merged.length - 1];
        if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
        else merged.push([range[0], range[1]]);
    }
    return merged;
}

/** Move the first highlighted phrase toward the start of a long preview. */
function anchorSnippetOnMatch(snippet: string, phrases: Phrase[]): string {
    const first = phraseRanges(snippet, phrases)[0];
    if (!first) return snippet;
    const hit = first[0];
    if (hit <= PREVIEW_LEAD_CHARS) return snippet;
    let cut = hit - PREVIEW_LEAD_CHARS;
    const space = snippet.indexOf(' ', cut);
    if (space !== -1 && space < hit) cut = space + 1;
    return '… ' + snippet.slice(cut).replace(/^…\s*/, '');
}

/** Render a snippet with phrase hits highlighted. */
function highlightSnippet(snippet: string, phrases: Phrase[]): React.ReactNode {
    const ranges = phraseRanges(snippet, phrases);
    if (ranges.length === 0) return snippet;
    const nodes: React.ReactNode[] = [];
    let lastIndex = 0;
    let key = 0;
    for (const [start, end] of ranges) {
        if (start > lastIndex) nodes.push(snippet.slice(lastIndex, start));
        nodes.push(
            <mark
                key={key++}
                style={{
                    backgroundColor: 'var(--tag-yellow-tertiary)',
                    color: 'var(--fill-primary)',
                    borderRadius: '2px',
                }}
            >
                {snippet.slice(start, end)}
            </mark>
        );
        lastIndex = end;
    }
    if (lastIndex < snippet.length) nodes.push(snippet.slice(lastIndex));
    return nodes;
}

function pluralize(count: number, noun: string): string {
    if (count === 1) return `${count} ${noun}`;
    const plural = /(?:ch|sh|s|x|z)$/i.test(noun) ? `${noun}es` : `${noun}s`;
    return `${count} ${plural}`;
}

function matchPageText(row: AttachmentSearchRowView, match: AttachmentMatchView): string {
    // Snapshots are a continuous scroll view with no page model; any page
    // number on the wire is meaningless to the reader, so never label it.
    if (row.content_kind === 'snapshot') return '';
    if (row.content_kind === 'pdf') return formatPdfPage(match.page_number, match.page_label);
    const page = match.page_label ?? (match.page_number != null ? String(match.page_number) : null);
    return page ? `Page ${page}` : '';
}

/**
 * Match rows for an attachment. The backend omits `matches` entirely for
 * `no_matches`/`error` rows, so never assume it is an array.
 */
function rowMatches(row: AttachmentSearchRowView): AttachmentMatchView[] {
    return row.matches ?? [];
}

/**
 * Per-row search status. The backend omits `status` when it is the default
 * `'ok'` (only `no_matches`/`error` rows carry it on the wire), so a missing
 * value means a successful search — never compare `row.status` to `'ok'`
 * directly or matched rows render as empty.
 */
function rowStatus(row: AttachmentSearchRowView): 'ok' | 'no_matches' | 'error' {
    return row.status ?? 'ok';
}

/** Whether the attachment contributes match rows to the primary list. */
function hasMatchRows(row: AttachmentSearchRowView): boolean {
    return rowStatus(row) === 'ok' && rowMatches(row).length > 0;
}

function attachmentStatusText(row: AttachmentSearchRowView): string {
    switch (rowStatus(row)) {
        case 'error':
            return 'search error';
        case 'no_matches':
            return 'no matches';
        default:
            return row.match_count === 1 ? '1 match' : `${row.match_count} matches`;
    }
}

/** Icon name for an attachment-search result row. */
function iconFor(row: AttachmentSearchRowView): string {
    return itemTypeToIconName(row.item_type ?? 'attachment', row.content_kind as ContentKind);
}

/** Status pill on the attachment header row. */
const StatusBadge: React.FC<{ text: string; variant: 'match' | 'muted' }> = ({ text, variant }) => (
    <span
        className="text-xs px-2 py-05 rounded-md whitespace-nowrap"
        style={variant === 'match'
            ? {
                backgroundColor: 'var(--tag-blue-quinary)',
                border: '1px solid var(--tag-blue-tertiary)',
                color: 'var(--tag-blue)',
            }
            : {
                backgroundColor: 'var(--fill-quinary)',
                color: 'var(--fill-secondary)',
            }}
    >
        {text}
    </span>
);

export const AttachmentSearchResultView: React.FC<{ view: AttachmentSearchView }> = ({ view }) => {
    const phrases = React.useMemo(() => highlightPhrasesFor(view), [view]);
    const [hoveredKey, setHoveredKey] = useState<string | null>(null);
    const [showNoMatches, setShowNoMatches] = useState(false);
    const { openItemMenu, itemMenu } = useItemContextMenu();

    const attachments = view.attachments;

    if (attachments.length === 0) {
        return (
            <div className="p-3 text-sm font-color-secondary">
                No matches found
            </div>
        );
    }

    const handleAttachmentClick = (row: AttachmentSearchRowView) => {
        if (row.is_external) {
            getHost().navigation?.launchExternalFile(row.zotero_key);
            return;
        }
        getHost().navigation?.revealInLibrary({
            library_id: row.library_id,
            zotero_key: row.zotero_key,
            library_ref: row.library_ref,
        });
    };

    const handleMatchClick = (
        row: AttachmentSearchRowView,
        match: AttachmentMatchView,
        e: React.MouseEvent,
    ) => {
        // External files open in the OS viewer (no in-reader navigation).
        if (row.is_external) {
            getHost().navigation?.launchExternalFile(row.zotero_key);
            return;
        }
        getHost().navigation?.navigateToAttachmentMatch({
            library_id: row.library_id,
            zotero_key: row.zotero_key,
            library_ref: row.library_ref,
            content_kind: row.content_kind,
            page_number: match.page_number,
            page_label: match.page_label,
            target: match.target,
            snippet: match.snippet,
            ownerDocument: e.currentTarget.ownerDocument,
        });
    };

    const renderAttachment = (row: AttachmentSearchRowView) => {
        const attKey = `${row.library_id}-${row.zotero_key}`;
        const isHovered = hoveredKey === attKey;
        const title = row.is_external ? 'Click to open the file' : 'Click to reveal in Zotero';
        return (
            <React.Fragment key={attKey}>
                <div
                    className={`display-flex flex-row gap-1 items-start min-w-0 px-15 py-15 cursor-pointer transition-colors duration-150 ${isHovered ? 'bg-quinary' : ''}`}
                    onClick={() => handleAttachmentClick(row)}
                    // The item menu is for library attachments; match rows stay click-only.
                    onContextMenu={row.is_external ? undefined : (event) => openItemMenu(row, event)}
                    onMouseEnter={() => setHoveredKey(attKey)}
                    onMouseLeave={() => setHoveredKey(null)}
                    title={title}
                >
                    <span className="scale-75" style={{ marginTop: '-2px' }}>
                        <CSSItemTypeIcon itemType={iconFor(row)} />
                    </span>
                    <div className="truncate text-sm font-color-primary">
                        {row.display_name}
                    </div>
                    {row.is_external && (
                        <Icon
                            icon={ExternalLinkIcon}
                            size={12}
                            className="font-color-primary scale-85"
                            style={{ marginTop: '2px' }}
                        />
                    )}
                    <div className="flex-1" />
                    <StatusBadge
                        text={attachmentStatusText(row)}
                        variant={hasMatchRows(row) ? 'match' : 'muted'}
                    />
                </div>
                {rowStatus(row) === 'error' && row.error && (
                    <div className="display-flex flex-row min-w-0 ml-3 border-left-quarternary">
                        <div className="text-sm font-color-secondary px-25 py-2">
                            {row.error}
                        </div>
                    </div>
                )}
                {rowStatus(row) === 'ok' && rowMatches(row).length > 0 && (
                    <div className="display-flex flex-col min-w-0 ml-3 border-left-quarternary">
                        {rowMatches(row).map((match, index) => {
                            const matchKey = `${attKey}-m${index}`;
                            const matchHovered = hoveredKey === matchKey;
                            const pageText = matchPageText(row, match);
                            return (
                                <div
                                    key={matchKey}
                                    className={`display-flex flex-row items-baseline gap-2 min-w-0 px-25 py-2 rounded-sm transition user-select-none cursor-pointer ${matchHovered ? 'bg-quinary' : ''}`}
                                    onClick={(e) => handleMatchClick(row, match, e)}
                                    onMouseEnter={() => setHoveredKey(matchKey)}
                                    onMouseLeave={() => setHoveredKey(null)}
                                >
                                    <div className="text-sm truncate min-w-0 flex-1 font-color-secondary">
                                        &ldquo;{highlightSnippet(anchorSnippetOnMatch(match.snippet, phrases), phrases)}&rdquo;
                                    </div>
                                    {pageText && (
                                        <div className="text-sm font-color-secondary whitespace-nowrap">
                                            {pageText}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </React.Fragment>
        );
    };

    const positive = attachments.filter(hasMatchRows);
    const negative = attachments.filter((row) => !hasMatchRows(row));
    // Show negative rows directly when they are the whole result.
    const collapseNegative = positive.length > 0 && negative.length > 0;
    const errorCount = negative.filter((row) => rowStatus(row) === 'error').length;
    const toggleHovered = hoveredKey === '__no-matches-toggle';
    const toggleLabel = `${showNoMatches ? 'Hide' : 'Show'} ${pluralize(negative.length, 'document')} without matches`
        + (errorCount > 0 ? ` (${errorCount} could not be searched)` : '');

    const returnedMatches = attachments.reduce((sum, row) => sum + rowMatches(row).length, 0);
    const documentsWithMatches = attachments.filter((row) => rowMatches(row).length > 0).length;
    const footerText = returnedMatches === view.total_matches
        ? `${pluralize(view.total_matches, 'match')} found across ${pluralize(documentsWithMatches, 'document')}`
        : `Showing ${returnedMatches} of ${view.total_matches} matches across ${pluralize(documentsWithMatches, 'document')}`;

    return (
        <div className="display-flex flex-col min-w-0">
            {(collapseNegative ? positive : attachments).map(renderAttachment)}
            {collapseNegative && (
                <>
                    <div
                        className={`display-flex flex-row gap-1 items-center min-w-0 px-15 py-15 cursor-pointer transition-colors duration-150 ${toggleHovered ? 'bg-quinary' : ''}`}
                        onClick={() => setShowNoMatches((v) => !v)}
                        onMouseEnter={() => setHoveredKey('__no-matches-toggle')}
                        onMouseLeave={() => setHoveredKey(null)}
                    >
                        <Icon icon={showNoMatches ? ArrowDownIcon : ArrowRightIcon} size={12} />
                        <div className="text-sm font-color-secondary">
                            {toggleLabel}
                        </div>
                    </div>
                    {showNoMatches && negative.map(renderAttachment)}
                </>
            )}
            {view.total_matches > 0 && (
                <div className="display-flex flex-row px-15 py-2">
                    <div className="flex-1" />
                    <div className="text-sm font-color-secondary">
                        {footerText}
                    </div>
                </div>
            )}
            {itemMenu}
        </div>
    );
};

export default AttachmentSearchResultView;
