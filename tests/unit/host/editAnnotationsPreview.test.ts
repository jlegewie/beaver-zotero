import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { toAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { renderToStaticMarkup } from 'react-dom/server';
import {
    EditAnnotationsPreview,
    annotationTagDelta,
    commentPillPreview,
    netSummary,
    noteTooltipComment,
    type EditGroupView,
} from '../../../react/host/zotero/components/EditAnnotationsPreview';
import {
    DeleteAnnotationsPreview,
    deleteAnnotationRow,
    deleteAnnotationSnapshots,
} from '../../../react/host/zotero/components/DeleteAnnotationsPreview';

vi.mock('../../../react/components/agentRuns/AnnotationTooltip', () => ({
    AnnotationTooltip: ({ children, pageDisplay }: { children: React.ReactNode; pageDisplay: string }) =>
        React.createElement('div', { title: pageDisplay }, children),
    getAnnotationTooltipIcon: vi.fn(),
    getAnnotationTypeLabel: vi.fn(),
}));

const snapshot = (key: string, tags: string[] = []) =>
    ({
        annotation_id: `u-${key}`,
        library_id: 1,
        library_ref: 'u',
        zotero_key: key,
        color: '#ffd400',
        comment: '',
        tags,
    }) as any;

describe('EditAnnotationsPreview', () => {
    it.each([['note', 7], ['highlight', 3]] as const)('uses the %s destination in the chip, row and tooltip', (type, page) => {
        const preview = { ...snapshot('AAAAAAA1'), annotation_type: type, page_label: 'old' };
        const relocation = {
            content_kind: 'pdf', page_label: 'native', note_position: { page_index: 6 },
            page_locations: [{ page_idx: 2, page_label: 'declared' }],
        };
        const html = renderToStaticMarkup(React.createElement(EditAnnotationsPreview, {
            actionData: { edits: [{ annotation_refs: [preview], relocation }], annotation_previews: [preview] },
            status: 'pending',
        }));
        expect(html).toContain(`Move → PDF p.${page}`);
        expect(html).toContain(`title="PDF p.${page}"`);
        expect(html).toContain(`>PDF p.${page}<`);
        expect(html).not.toMatch(/Page (?:-|old|PDF)/);
    });

    it('keeps the destination print on a completed move with a different source label', () => {
        const before = { ...snapshot('AAAAAAA1'), annotation_type: 'note', page_number: 1, printed_page_label: 'iv' };
        const relocation = {
            content_kind: 'pdf', page_label: 'native', note_position: { page_index: 6, side: 'right' },
            attachment_ref: snapshot('ATTACH01'), loc_raw: 'page7',
        };
        const action = toAgentAction({
            action_type: 'edit_annotations', status: 'applied',
            proposed_data: {
                edits: [{ annotation_refs: [before], relocation }],
                annotation_previews: [{ ...before, destination_printed_page_label: 'A-3' }],
            },
            result_data: { before: [before] },
        }) as any;
        expect(action.proposed_data.edits[0].relocation).not.toHaveProperty('destination_printed_page_label');
        expect(action.result_data.before[0]).toMatchObject({ page_number: 1, printed_page_label: 'iv' });
        const html = renderToStaticMarkup(React.createElement(EditAnnotationsPreview, {
            actionData: action.proposed_data, resultData: action.result_data, status: action.status,
        }));
        expect(html).toContain('Move → page A-3');
        expect(html).toContain('title="Page A-3"');
        expect(html).not.toMatch(/Page (?:iv|native)|PDF p.7/);
    });

    it.each(['rejected', 'undone', 'applied'])('keeps normalized delete labels when %s', status => {
        const row = { ...snapshot('AAAAAAA1'), annotation_type: 'highlight', page_number: 3, page_label: 'native' };
        for (const printed of ['v', undefined]) {
            const preview = { ...row, printed_page_label: printed };
            const action = toAgentAction({
                action_type: 'edit_annotations', status,
                proposed_data: { operation: 'delete', annotation_refs: [row], annotation_previews: [preview] },
                result_data: status === 'applied' ? { before: [preview] } : undefined,
            }) as any;
            const html = renderToStaticMarkup(React.createElement(DeleteAnnotationsPreview, {
                actionData: action.proposed_data, resultData: action.result_data, status: action.status,
            }));
            expect(html).toContain(printed ? 'Page v' : 'PDF p.3');
            expect(html).not.toContain('native');
        }
    });

    it('hides an unnumbered snapshot without a physical index', () => {
        const preview = { ...snapshot('AAAAAAA1'), page_label: '-' };
        const html = renderToStaticMarkup(React.createElement(EditAnnotationsPreview, {
            actionData: { edits: [{ annotation_refs: [preview] }], annotation_previews: [preview] },
            status: 'pending',
        }));
        expect(html).not.toMatch(/Page -|PDF p\./);
    });

    describe('note tooltip comment', () => {
        it('prefers and truncates the proposed comment', () => {
            const oldComment = 'Old comment';
            const newComment = 'N'.repeat(200);

            expect(
                noteTooltipComment(
                    { ...snapshot('AAAAAAA1'), comment: oldComment },
                    { comment: newComment },
                ),
            ).toBe(`${'N'.repeat(180)}...`);
        });

        it('falls back to the existing comment when none is proposed', () => {
            expect(
                noteTooltipComment(
                    { ...snapshot('AAAAAAA1'), comment: 'Existing comment' },
                    { color: 'blue' },
                ),
            ).toBe('Existing comment');
        });

        it('uses an explicitly cleared comment instead of the old one', () => {
            expect(
                noteTooltipComment(
                    { ...snapshot('AAAAAAA1'), comment: 'Existing comment' },
                    { comment: '' },
                ),
            ).toBe('');
        });
    });

    it('uses a shorter preview for the comment change pill', () => {
        expect(commentPillPreview('N'.repeat(200))).toBe(
            `${'N'.repeat(40)}...`,
        );
    });

    it('treats missing legacy snapshot tags as an empty tag set', () => {
        expect(
            annotationTagDelta(
                {
                    annotation_id: 'u-AAAAAAA1',
                    library_id: 1,
                    library_ref: 'u',
                    zotero_key: 'AAAAAAA1',
                    color: '',
                    comment: '',
                } as any,
                { add_tags: ['new'], remove_tags: ['old'] },
            ),
        ).toEqual({ added: ['new'], removed: [] });
    });

    describe('netSummary', () => {
        it('counts an annotation once across the groups that touch it', () => {
            const groups: EditGroupView[] = [
                {
                    key: 'edit-0',
                    changes: { color: 'blue' },
                    rows: [snapshot('AAAAAAA1'), snapshot('AAAAAAA2')],
                },
                {
                    key: 'edit-1',
                    changes: { add_tags: ['read'] },
                    rows: [snapshot('AAAAAAA2')],
                },
            ];

            expect(netSummary(groups)).toBe(
                '2 annotations: recolored, tags updated',
            );
        });

        it('omits a tag verb that changes nothing on any target', () => {
            const groups: EditGroupView[] = [
                {
                    key: 'edit-0',
                    changes: { comment: 'note' },
                    rows: [snapshot('AAAAAAA1')],
                },
                {
                    key: 'edit-1',
                    changes: { add_tags: ['read'] },
                    rows: [snapshot('AAAAAAA2', ['read'])],
                },
            ];

            expect(netSummary(groups)).toBe(
                '2 annotations: comment updated',
            );
        });

        it('returns nothing when no annotation could be resolved', () => {
            expect(netSummary([{ key: 'edit-0', rows: [] }])).toBe(null);
        });
    });

    describe('delete preview rows', () => {
        it('keeps the action target order and drops missing previews', () => {
            const first = snapshot('AAAAAAA1');
            const second = snapshot('AAAAAAA2');

            expect(
                deleteAnnotationSnapshots(
                    [
                        {
                            library_id: 1,
                            library_ref: 'u',
                            zotero_key: 'AAAAAAA2',
                        },
                        {
                            library_id: 1,
                            library_ref: 'u',
                            zotero_key: 'MISSING1',
                        },
                        {
                            library_id: 1,
                            library_ref: 'u',
                            zotero_key: 'AAAAAAA1',
                        },
                    ],
                    [first, second],
                ),
            ).toEqual([second, first]);
        });

        it('adapts a persisted snapshot to the shared annotation row', () => {
            const preview = {
                ...snapshot('AAAAAAA1', ['read']),
                annotation_type: 'highlight',
                text: 'Highlighted passage',
                comment: 'A comment',
                page_label: '4',
            };

            expect(deleteAnnotationRow(preview)).toEqual({
                kind: 'annotation',
                library_id: 1,
                zotero_key: 'AAAAAAA1',
                library_ref: 'u',
                annotation_type: 'highlight',
                text: 'Highlighted passage',
                comment: 'A comment',
                color: '#ffd400',
                page_label: '4',
                tags: ['read'],
            });
        });

        it.each(['4', '-'])('renders the compact annotation list for page label %s', pageLabel => {
            const preview = {
                ...snapshot('AAAAAAA1'),
                annotation_type: 'highlight',
                text: 'Highlighted passage',
                page_label: pageLabel,
            };
            const markup = renderToStaticMarkup(
                React.createElement(DeleteAnnotationsPreview, {
                    actionData: {
                        operation: 'delete',
                        annotation_refs: [preview],
                        annotation_previews: [preview],
                    },
                    status: 'pending',
                }),
            );

            expect(markup).toContain('Highlighted passage');
            if (pageLabel === '4') expect(markup).toContain('Page 4');
            expect(markup).not.toContain('Page -');
            expect(preview.page_label).toBe(pageLabel);
            expect(markup).not.toContain('Move to trash');
            expect(markup).not.toContain('edit-annotations-preview-list');
            expect(markup).not.toContain('text-decoration');
        });
    });
});
