import type { CardKind } from '@beaver/agent-core/types/librarySuggestions';
import { isRunFinished, type AgentRunStatus, type PromptOrigin } from '@beaver/agent-core/agents/types';

export interface FirstRunFollowup {
    id: string;
    title: string;
    /** A global skill to run with the prompt as its argument. */
    actionId?: string;
    prompt: string;
}

const FOUND_PAPERS: FirstRunFollowup[] = [
    {
        id: 'save_top_to_collection',
        title: 'Create a collection from the top results',
        prompt: 'Create a new Zotero collection for this search. Save the top five results from the answer above, or all of them if there are fewer. Reuse copies already in my library.',
    },
    {
        id: 'review_results',
        title: 'Write a literature review of these papers',
        actionId: 'builtin-collection-literature-review',
        prompt: 'Write a short literature review using only the papers you just found. Compare their findings and cite the papers in a Zotero note.',
    },
];

const FOLLOWUPS: Record<string, FirstRunFollowup[]> = {
    'builtin-find-papers': FOUND_PAPERS,
    'builtin-collection-literature-review': [
        {
            id: 'expand_review',
            title: 'Find more papers on this topic',
            actionId: 'builtin-find-papers',
            prompt: 'Find papers on the topic of this review that it does not already cover. Explain what each would add.',
        },
    ],
    'builtin-color-code': [
        {
            id: 'summarize_in_note',
            title: 'Summarize this paper in a note',
            prompt: 'Summarize the paper we just annotated in a Zotero note. Attach it to the paper if it has a parent item. Cite the highlighted passages for its question, methods, findings and limitations.',
        },
    ],
    'builtin-tidy-up': [
        {
            id: 'continue_next_batch',
            title: 'Continue organizing my library',
            actionId: 'builtin-tidy-up',
            prompt: 'Continue with the most useful task that remains from your summary, or the next step you suggested there. Tell me which one you chose. If nothing remains, show me what else needs attention before making more changes.',
        },
        {
            id: 'design_tag_vocabulary',
            title: 'Suggest a consistent set of tags',
            actionId: 'builtin-tidy-up',
            prompt: 'Propose a consistent set of tags based on my existing tags. Show which ones you would merge or rename and wait for my approval.',
        },
    ],
    // Older chats keep next steps that match the action that started them.
    'builtin-whats-new': FOUND_PAPERS,
    'builtin-start-project': [
        {
            id: 'project_overview_note',
            title: 'Write a literature review for this project',
            actionId: 'builtin-collection-literature-review',
            prompt: 'Write a short literature review of the papers in the project collection we just created. Save it as a note in that collection.',
        },
        {
            id: 'organize_into_sub_collections',
            title: 'Organize into subcollections',
            actionId: 'builtin-tidy-up',
            prompt: 'Organize only this project collection into a few topical subcollections.',
        },
        {
            id: 'discover_more_external',
            title: 'Find more papers for this project',
            actionId: 'builtin-find-papers',
            prompt: 'Find recent papers on this project’s topic that are missing from its collection.',
        },
    ],
};

export function getFollowupsForWhereToStart(actionId: string): FirstRunFollowup[] {
    return FOLLOWUPS[actionId] ?? [];
}

/**
 * What to show under the last answer of a chat started from the first-run page.
 * A finished task offers follow-ups, until the user closes them or types.
 * Otherwise, until the user has seen the home screen, a finished or stopped
 * answer keeps the hint on how to open it, also after a message the user typed.
 * A failed run has its own error card.
 */
export function getFirstRunGuidance(
    lastRun: { status: AgentRunStatus; origin?: PromptOrigin } | null,
    { inLauncherChat, followupsClosed, homeSeen }: {
        /** Whether any run in the chat was started from the first-run page. */
        inLauncherChat: boolean;
        followupsClosed: boolean;
        homeSeen: boolean;
    },
): 'follow-ups' | 'home-hint' | null {
    const origin = lastRun?.origin;
    if (!lastRun || !(inLauncherChat || origin?.kind === 'where_to_start')) return null;
    if (lastRun.status !== 'canceled' && !isRunFinished(lastRun)) return null;
    if (origin?.kind === 'where_to_start' && lastRun.status !== 'canceled' && !followupsClosed
        && getFollowupsForWhereToStart(origin.action_id).length > 0) return 'follow-ups';
    return homeSeen ? null : 'home-hint';
}

const CARD_KIND: Record<string, CardKind> = {
    'builtin-start-project': 'literature_review',
    'builtin-collection-literature-review': 'literature_review',
    'builtin-color-code': 'reading_assistant',
    'builtin-tidy-up': 'organize_library',
};

export function getWhereToStartCardKind(actionId: string): CardKind {
    return CARD_KIND[actionId] ?? 'discover_research';
}
