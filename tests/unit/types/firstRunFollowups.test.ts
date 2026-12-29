import { describe, it, expect } from 'vitest';
import { BUILTIN_ACTIONS } from '../../../react/types/builtinActions';
import { getFollowupsForWhereToStart, getWhereToStartCardKind } from '../../../react/types/firstRunFollowups';

describe('guided next steps', () => {
    it.each([
        ['builtin-find-papers', 'discover_research', ['save_top_to_collection', 'review_results']],
        ['builtin-collection-literature-review', 'literature_review', ['expand_review']],
        ['builtin-color-code', 'reading_assistant', ['summarize_in_note']],
        ['builtin-tidy-up', 'organize_library', ['continue_next_batch', 'design_tag_vocabulary']],
        ['builtin-start-project', 'literature_review', ['project_overview_note', 'organize_into_sub_collections', 'discover_more_external']],
    ] as const)('keeps %s follow-ups in the original conversation', (id, cardKind, expected) => {
        expect(getWhereToStartCardKind(id)).toBe(cardKind);
        const steps = getFollowupsForWhereToStart(id);
        expect(steps.map(step => step.id)).toEqual(expected);
        for (const step of steps) {
            if (!step.actionId) continue;
            // A follow-up has no new selection and sends the built-in prompt directly.
            const action = BUILTIN_ACTIONS.find(candidate => candidate.id === step.actionId);
            expect(action?.targets).toContain('global');
            expect(action?.locked).toBe(true);
            expect(action?.text).not.toMatch(/\{\{\w+\}\}/);
        }
    });

    it('preserves older discovery chats and ignores unknown actions', () => {
        expect(getFollowupsForWhereToStart('builtin-whats-new')).toEqual(getFollowupsForWhereToStart('builtin-find-papers'));
        expect(getWhereToStartCardKind('builtin-whats-new')).toBe('discover_research');
        expect(getFollowupsForWhereToStart('unknown')).toEqual([]);
    });
});
