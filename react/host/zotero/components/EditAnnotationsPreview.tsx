import { formatAnnotationPage } from '@beaver/agent-ui/utils/pageLabels';
import React, { useCallback, useMemo } from 'react';
import type {
    AnnotationEditGroup,
    AnnotationPreviewSnapshot,
    AnnotationRelocation,
    EditAnnotationsPatch,
} from '@beaver/agent-core/types/agentActions/editAnnotations';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { logger } from '@beaver/agent-core/platform/logger';
import { ZoteroIcon, ZOTERO_ICONS } from '../../../components/icons/ZoteroIcon';
import { navigateToAnnotation } from '../../../utils/readerUtils';
import {
    BEAVER_ANNOTATION_COLORS,
    ZOTERO_ANNOTATION_PALETTE_COLORS,
} from '../../../../src/constants/annotations';
import { resolveItemReference } from '../../../../src/utils/libraryIdentity';
import { truncateText } from '@beaver/agent-ui/utils/stringUtils';
import { TagPill } from '../../../components/agentRuns/TagPill';
import {
    AnnotationTooltip,
    getAnnotationTooltipIcon,
} from '../../../components/agentRuns/AnnotationTooltip';
import type { ActionStatus } from './agentActionViewHelpers';
import { useItemContextMenu } from '@beaver/agent-ui/chat/useItemContextMenu';

/** One edit and the annotations it applies to, in wire order. */
export interface EditGroupView {
    key: string;
    changes?: EditAnnotationsPatch;
    relocation?: AnnotationRelocation;
    rows: AnnotationPreviewSnapshot[];
}

const MAX_COMMENT_TOOLTIP_PREVIEW = 180;
const MAX_COMMENT_PILL_PREVIEW = 40;
/** Short enough that a move chip stays one compact pill. */
const MAX_RELOCATION_CHIP = 24;

function plural(count: number): string {
    return count === 1 ? '' : 's';
}

function isNote(snapshot: AnnotationPreviewSnapshot): boolean {
    return snapshot.annotation_type === 'note';
}

function snapshotComment(snapshot: AnnotationPreviewSnapshot): string {
    return typeof snapshot.comment === 'string' ? snapshot.comment : '';
}

/** Sticky-note hover copy, preferring the comment this edit will apply. */
export function noteTooltipComment(
    snapshot: AnnotationPreviewSnapshot,
    changes: EditAnnotationsPatch | undefined,
): string {
    const comment = changes?.comment ?? snapshotComment(snapshot);
    return truncateText(comment.trim(), MAX_COMMENT_TOOLTIP_PREVIEW);
}

/** Proposed comment copy kept short enough for the compact change pill. */
export function commentPillPreview(comment: string): string {
    return truncateText(comment.trim(), MAX_COMMENT_PILL_PREVIEW);
}

function snapshotTags(snapshot: AnnotationPreviewSnapshot): string[] {
    return Array.isArray(snapshot.tags)
        ? snapshot.tags.filter((tag): tag is string => typeof tag === 'string')
        : [];
}

export function annotationTagDelta(
    snapshot: AnnotationPreviewSnapshot,
    changes: EditAnnotationsPatch | undefined,
): { added: string[]; removed: string[] } {
    const existing = snapshotTags(snapshot);
    return {
        removed: (changes?.remove_tags ?? []).filter((tag) =>
            existing.includes(tag),
        ),
        added: (changes?.add_tags ?? []).filter(
            (tag) => !existing.includes(tag),
        ),
    };
}

/**
 * What the row shows as its title: a highlight is identified by the text it
 * covers, a sticky note by what it says.
 */
function rowTitle(snapshot: AnnotationPreviewSnapshot): string {
    const comment = snapshotComment(snapshot);
    const text = isNote(snapshot) ? comment : snapshot.text;
    return (typeof text === 'string' ? text : comment).trim();
}

function referenceKey(ref: {
    library_id: number;
    library_ref?: string;
    zotero_key: string;
}): string {
    return `${ref.library_ref ?? ref.library_id}-${ref.zotero_key}`;
}

/**
 * Use the same destination as the move itself, even if both shapes are present.
 */
function relocationPageDisplay(
    relocation: AnnotationRelocation,
    snapshot?: AnnotationPreviewSnapshot,
    inline = false,
): string | null {
    const first = !(snapshot && isNote(snapshot)) && relocation.content_kind === 'pdf' ? relocation.page_locations?.[0] : undefined;
    const index = relocation.content_kind === 'pdf'
        ? first?.page_idx ?? relocation.note_position?.page_index
        : undefined;
    const page = relocation.content_kind === 'pdf'
        ? formatAnnotationPage({
            page_number: index == null ? null : index + 1,
            printed_page_label: snapshot?.destination_printed_page_label,
        })
        : formatAnnotationPage({ page_label: relocation.page_label ?? undefined });
    return (inline ? page.replace(/^Page /, 'page ') : page) || null;
}

/**
 * Where a move puts the annotation, for the compact change chip.
 *
 * Prefer a heavily truncated destination quote — page alone is a weak signal
 * for same-page sentence moves. Fall back to the page label, then a generic
 * phrase, when the destination has no text (sticky notes).
 */
function relocationTarget(relocation: AnnotationRelocation, snapshot?: AnnotationPreviewSnapshot): string {
    const text = (relocation.text ?? '').trim();
    if (text) return `“${truncateText(text, MAX_RELOCATION_CHIP)}”`;
    return relocationPageDisplay(relocation, snapshot, true) ?? 'a new position';
}

/**
 * What the row and hover show for one annotation in a group.
 *
 * A relocating highlight shows the destination text and page — that is what
 * Apply will land. Only the destination can supply its page label or index.
 */
function rowDisplay(
    snapshot: AnnotationPreviewSnapshot,
    relocation: AnnotationRelocation | undefined,
): { title: string; page: string | null } {
    const note = isNote(snapshot);
    const destText = (relocation?.text ?? '').trim();
    const title =
        !note && destText ? destText : rowTitle(snapshot);
    const page = relocation
        ? relocationPageDisplay(relocation, snapshot)
        : formatAnnotationPage(snapshot) || null;
    return { title, page };
}

/** Colour swatch shown next to a colour name. */
const Swatch: React.FC<{ color: string }> = ({ color }) => (
    <span
        className="inline-block rounded-sm border-quinary shrink-0"
        style={{ width: 10, height: 10, backgroundColor: color }}
    />
);

const CHANGE_CHIP_CLASS =
    'inline-flex items-center gap-1 text-xs px-2 py-05 rounded-md bg-chip font-color-secondary border-quinary';

/** Compact change label shown above the annotations it applies to. */
const ChangeChip: React.FC<{
    children: React.ReactNode;
    style?: React.CSSProperties;
}> = ({ children, style }) => (
    <span className={CHANGE_CHIP_CLASS} style={style}>
        {children}
    </span>
);

/**
 * The edit itself, stated once above the annotations it applies to.
 *
 * A group can carry several changes at once (recolour plus retag, say), so each
 * one is a compact chip rather than a full-width line.
 */
const ChangeDescription: React.FC<{
    changes?: EditAnnotationsPatch;
    relocation?: AnnotationRelocation;
    snapshot?: AnnotationPreviewSnapshot;
}> = ({ changes, relocation, snapshot }) => {
    const chips: React.ReactNode[] = [];

    if (changes?.color != null) {
        chips.push(
            <ChangeChip key="color">
                <span>Color →</span>
                <Swatch color={ZOTERO_ANNOTATION_PALETTE_COLORS[changes.color]} />
                <span>{changes.color}</span>
            </ChangeChip>,
        );
    }

    if (changes?.comment != null) {
        const comment = changes.comment.trim();
        chips.push(
            <ChangeChip
                key="comment"
                style={{ overflowWrap: 'anywhere' }}
            >
                {comment
                    ? `Comment → “${commentPillPreview(comment)}”`
                    : 'Comment cleared'}
            </ChangeChip>,
        );
    }

    const removeTags = changes?.remove_tags ?? [];
    for (const tag of removeTags) {
        chips.push(<TagPill key={`remove-${tag}`} name={tag} strike />);
    }

    const addTags = changes?.add_tags ?? [];
    for (const tag of addTags) {
        chips.push(<TagPill key={`add-${tag}`} name={tag} />);
    }

    if (relocation) {
        chips.push(
            <ChangeChip key="move">{`Move → ${relocationTarget(relocation, snapshot)}`}</ChangeChip>,
        );
    }

    if (!chips.length) return <ChangeChip>No changes</ChangeChip>;
    return (
        <div className="display-flex flex-row flex-wrap gap-1">
            {chips}
        </div>
    );
};

/**
 * What the whole action adds up to, for a batch whose groups do different
 * things. Annotations are counted once even when several groups touch them,
 * and only changes that actually land on an annotation are named — a tag verb
 * that is a no-op for every target is not part of the net effect.
 */
export function netSummary(
    groups: EditGroupView[],
): string | null {
    const touched = new Set<string>();
    const aspects: string[] = [];
    const note = (aspect: string) => {
        if (!aspects.includes(aspect)) aspects.push(aspect);
    };

    for (const group of groups) {
        for (const snapshot of group.rows) {
            touched.add(referenceKey(snapshot));
            if (group.changes?.color != null) note('recolored');
            if (group.changes?.comment != null) note('comment updated');
            const { added, removed } = annotationTagDelta(
                snapshot,
                group.changes,
            );
            if (added.length || removed.length) note('tags updated');
            if (group.relocation) note('moved');
        }
    }

    if (!touched.size) return null;
    const count = `${touched.size} annotation${plural(touched.size)}`;
    return aspects.length ? `${count}: ${aspects.join(', ')}` : count;
}

/**
 * Approval and history card for annotation edits.
 *
 * Laid out per edit rather than per annotation: the group is what the user is
 * approving, so each one states its change once and lists the annotations it
 * lands on, with a net line when a batch does several different things.
 */
export const EditAnnotationsPreview: React.FC<{
    actionData: Record<string, any>;
    currentValue?: { annotations?: AnnotationPreviewSnapshot[] };
    resultData?: {
        before?: AnnotationPreviewSnapshot[];
        skipped?: Array<{ annotation_id: string; reason: string }>;
    };
    status: ActionStatus | 'awaiting';
}> = ({ actionData, currentValue, resultData, status }) => {
    // The result's list supersedes the proposal's: it is the same validation
    // skips plus anything execution dropped when it re-resolved the batch.
    const skipped: Array<{ annotation_id: string; reason: string }> =
        (Array.isArray(resultData?.skipped) ? resultData.skipped : null) ??
        (Array.isArray(actionData.skipped) ? actionData.skipped : []);

    // Where the annotations' pre-change state comes from, in order of how
    // closely it matches what ran: the execution result, the validation pass
    // behind the open approval, and the previews validation persisted on the
    // proposal — the last of which is all a rejected or undone card has, since
    // resolving an action clears its result data. Nothing is read back from
    // Zotero at render time, so a history card keeps showing the state the
    // action was taken against however the annotation is edited later.
    const snapshots: AnnotationPreviewSnapshot[] =
        resultData?.before ??
        currentValue?.annotations ??
        actionData.annotation_previews ??
        [];

    const groups: EditGroupView[] = useMemo(() => {
        const byKey = new Map(
            snapshots.map((snapshot) => [referenceKey(snapshot), snapshot]),
        );
        // The destination belongs to the proposal, including when source
        // details come from the completed action's undo snapshot.
        for (const preview of actionData.annotation_previews ?? []) {
            const snapshot = byKey.get(referenceKey(preview));
            if (snapshot && preview.destination_printed_page_label) {
                byKey.set(referenceKey(preview), {
                    ...snapshot, destination_printed_page_label: preview.destination_printed_page_label,
                });
            }
        }
        const rowsFor = (refs: ZoteroItemReference[] | undefined) =>
            (refs ?? [])
                .map((ref) => byKey.get(referenceKey(ref)))
                .filter((snapshot): snapshot is AnnotationPreviewSnapshot =>
                    Boolean(snapshot),
                );

        return ((actionData.edits ?? []) as AnnotationEditGroup[]).map(
            (group, index) => ({
                key: `edit-${index}`,
                changes: group.changes,
                relocation: group.relocation,
                rows: rowsFor(group.annotation_refs),
            }),
        );
    }, [actionData, snapshots]);

    const { openItemMenu, itemMenu } = useItemContextMenu();
    const handleClick = useCallback(
        async (snapshot: AnnotationPreviewSnapshot) => {
            try {
                const resolved = await resolveItemReference(snapshot);
                if (resolved.status === 'found')
                    await navigateToAnnotation(resolved.item);
            } catch (error) {
                logger(`EditAnnotationsPreview: navigation failed: ${error}`, 1);
            }
        },
        [],
    );

    const isDimmed = status === 'rejected' || status === 'undone';
    return (
        <div className="edit-annotations-preview overflow-hidden">
            {itemMenu}
            <div className="display-flex flex-col px-3 py-2 gap-25">
                {groups.map((group) => (
                    <div
                        key={group.key}
                        className="display-flex flex-col gap-1"
                    >
                        <ChangeDescription
                            changes={group.changes}
                            relocation={group.relocation}
                            snapshot={group.rows[0]}
                        />

                        {group.rows.length > 0 && (
                            <div className="edit-annotations-preview-list rounded-md border-quinary overflow-hidden">
                                {group.rows.map((snapshot, rowIndex) => {
                                    const note = isNote(snapshot);
                                    const { title, page } = rowDisplay(
                                        snapshot,
                                        group.relocation,
                                    );
                                    return (
                                        <AnnotationTooltip
                                            key={`${group.key}-${referenceKey(snapshot)}`}
                                            typeLabel={
                                                note
                                                    ? 'Sticky Note'
                                                    : 'Highlight Annotation'
                                            }
                                            pageDisplay={page}
                                            body={
                                                note
                                                    ? noteTooltipComment(
                                                          snapshot,
                                                          group.changes,
                                                      )
                                                    : title
                                            }
                                            footerLabel="Click to view in Zotero Reader"
                                            typeIcon={getAnnotationTooltipIcon(
                                                note ? 'note' : 'highlight',
                                            )}
                                            stayOpenOnAnchorClick
                                        >
                                            <div
                                                className={`edit-annotations-preview-row display-flex flex-row items-center gap-2 px-25 py-2 cursor-pointer ${
                                                    rowIndex > 0
                                                        ? 'border-top-quinary'
                                                        : ''
                                                } ${isDimmed ? 'opacity-60' : ''}`}
                                                onClick={() => handleClick(snapshot)}
                                                onContextMenu={(event) => openItemMenu(snapshot, event)}
                                            >
                                                <ZoteroIcon
                                                    icon={
                                                        note
                                                            ? ZOTERO_ICONS.ANNOTATION
                                                            : ZOTERO_ICONS.ANNOTATE_HIGHLIGHT
                                                    }
                                                    size={14}
                                                    color={
                                                        snapshot.color ||
                                                        BEAVER_ANNOTATION_COLORS.yellow
                                                    }
                                                />
                                                <div className="display-flex flex-row min-w-0 flex-1 justify-between gap-3">
                                                    <div className="truncate">
                                                        {title ||
                                                            (note
                                                                ? 'Sticky note'
                                                                : 'Highlight')}
                                                    </div>
                                                    {page && (
                                                        <div className="font-color-tertiary whitespace-nowrap">
                                                            {page}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        </AnnotationTooltip>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                ))}

                {skipped.length > 0 && (
                    <div className="text-sm font-color-tertiary">
                        {`${skipped.length} annotation${plural(skipped.length)} skipped: ${skipped[0].reason}`}
                        {skipped.length > 1 ? ` (+${skipped.length - 1} more)` : ''}
                    </div>
                )}
            </div>
        </div>
    );
};

export default EditAnnotationsPreview;
