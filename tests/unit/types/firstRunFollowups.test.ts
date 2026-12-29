import { describe, it, expect } from 'vitest';
import { BUILTIN_ACTIONS } from '../../../react/types/builtinActions';
import { getFirstRunGuidance, getFollowupsForWhereToStart, getWhereToStartCardKind } from '../../../react/types/firstRunFollowups';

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

describe('first-run guidance under an answer', () => {
    const started = { kind: 'where_to_start', action_id: 'builtin-tidy-up' } as const;
    const followup = { kind: 'first_run_followup', card_kind: 'organize_library', followup_id: 'x' } as const;
    const typed = { kind: 'home_action', action_id: 'builtin-tidy-up' } as const;

    it.each([
        ['a finished task', 'completed', started, false, 'follow-ups'],
        ['a stopped task', 'canceled', started, false, 'home-hint'],
        ['a failed task', 'error', started, false, null],
        ['a running task', 'in_progress', started, false, null],
        ['a finished follow-up', 'completed', followup, true, 'home-hint'],
        ['a stopped follow-up', 'canceled', followup, true, 'home-hint'],
        ['a follow-up outside a launcher chat', 'completed', followup, false, null],
        ['a home-screen run', 'canceled', typed, true, null],
        ['a typed message', 'canceled', undefined, true, null],
    ] as const)('%s', (_name, status, origin, inLauncherChat, expected) => {
        expect(getFirstRunGuidance({ status, origin }, inLauncherChat)).toBe(expected);
    });

    it('shows nothing in an empty chat', () => {
        expect(getFirstRunGuidance(null, false)).toBeNull();
    });
});
