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
    const unknown = { kind: 'where_to_start', action_id: 'unknown' } as const;
    const followup = { kind: 'first_run_followup', card_kind: 'organize_library', followup_id: 'x' } as const;
    const fresh = { inLauncherChat: true, followupsClosed: false, homeSeen: false };

    it.each([
        ['a finished task', 'completed', started, 'follow-ups'],
        ['a finished task without follow-ups', 'completed', unknown, 'home-hint'],
        ['a stopped task', 'canceled', started, 'home-hint'],
        ['a failed task', 'error', started, null],
        ['a running task', 'in_progress', started, null],
        ['a finished follow-up', 'completed', followup, 'home-hint'],
        ['a stopped follow-up', 'canceled', followup, 'home-hint'],
        ['an answer to a typed message', 'completed', undefined, 'home-hint'],
        ['a stopped answer to a typed message', 'canceled', undefined, 'home-hint'],
        ['a failed answer to a typed message', 'error', undefined, null],
    ] as const)('%s', (_name, status, origin, expected) => {
        expect(getFirstRunGuidance({ status, origin }, fresh)).toBe(expected);
    });

    it('keeps the home hint after the user types past the follow-ups', () => {
        expect(getFirstRunGuidance({ status: 'completed', origin: started }, { ...fresh, followupsClosed: true })).toBe('home-hint');
    });

    it('drops the hint, not the follow-ups, once the user has seen the home screen', () => {
        const seen = { ...fresh, homeSeen: true };
        expect(getFirstRunGuidance({ status: 'completed', origin: started }, seen)).toBe('follow-ups');
        expect(getFirstRunGuidance({ status: 'completed', origin: started }, { ...seen, followupsClosed: true })).toBeNull();
        expect(getFirstRunGuidance({ status: 'completed', origin: followup }, seen)).toBeNull();
        expect(getFirstRunGuidance({ status: 'canceled', origin: started }, seen)).toBeNull();
    });

    it('shows nothing in an empty chat or one that did not start on the first page', () => {
        expect(getFirstRunGuidance(null, fresh)).toBeNull();
        expect(getFirstRunGuidance({ status: 'completed', origin: followup }, { ...fresh, inLauncherChat: false })).toBeNull();
        expect(getFirstRunGuidance({ status: 'completed', origin: undefined }, { ...fresh, inLauncherChat: false })).toBeNull();
    });
});
