/**
 * "Where should we start?" — a static, local-only first-action launcher.
 */
import { atom, type Getter } from 'jotai';
import type { Action, ActionCategory, ActionTargetType } from '@beaver/agent-core/types/actions';
import { agentItemFilterAsync } from '../../src/utils/agentItemSupport';
import { filterDocumentAttachments, isPdfDocument } from '../../src/utils/attachmentFiles';
import { SignalItem } from '@beaver/agent-core/types/librarySuggestions';
import { getActiveItems, getRecentItems, toSignalItem } from '../../src/utils/librarySignals';
import { libraryItemCountAtom, SMALL_LIBRARY_THRESHOLD } from './zoteroContext';
import { canLeaveComposer, currentReaderAttachmentAtom, currentMessageItemsAtom } from './messageComposition';
import { openFeatureCreditTasksAtom } from './featureCredits';
import { allLibrariesExcludedAtom, searchableLibraryIdsAtom } from './profile';
import { actionsAtom, markActionUsedAtom } from './actions';
import { markFirstRunCompleteAtom, firstRunPreviewAtom } from './firstRun';
import { newThreadAtom } from './threads';
import { sendWSMessageAtom } from './agentRunAtoms';
import { isWebSearchAllowedAtom, isWebSearchEnabledAtom } from './ui';
import { selectBeaverModelAtom } from './models';
import { allowActionStartAtom } from './plusToolsGate';
import { getWhereToStartCardKind, type FirstRunFollowup } from '../types/firstRunFollowups';
import { ensurePromptActionTokens, getActionCommand } from '@beaver/agent-ui/composer/slashCommands';
import type { PromptAction, PromptOrigin } from '@beaver/agent-core/agents/types';
import { ChargingPermissions } from '@beaver/agent-core/protocol/agentProtocol';
import { logger } from '@beaver/agent-core/platform/logger';

// Built-in action ids the launcher maps to.
const LITERATURE_REVIEW = 'builtin-collection-literature-review';
const COLOR_CODE = 'builtin-color-code';
const TIDY_UP = 'builtin-tidy-up';
const FIND_PAPERS = 'builtin-find-papers';

// Launcher actions should start without cost-confirmation UI.
const WHERE_TO_START_PERMISSIONS_OVERRIDE: Partial<ChargingPermissions> = {
    confirm_credits: false,
};

/**
 * Completion categories emitted for launcher starts and skips.
 */
const COMPLETION_KIND: Record<string, string> = {
    [LITERATURE_REVIEW]: 'where_to_start_literature_review',
    [COLOR_CODE]: 'where_to_start_color_code',
    [TIDY_UP]: 'where_to_start_tidy_up',
    [FIND_PAPERS]: 'where_to_start_discover',
};
const SKIP_COMPLETION_KIND = 'where_to_start_skip';

/**
 * The title follows the home action and names the PDF for Annotate.
 */
export interface StartOption {
    actionId: string;
    targetType: ActionTargetType;
    /** Picks the icon, which is the one on the action's home screen button. */
    category?: ActionCategory;
    title: string;
    description: string;
    requiresTopic: boolean;
    /** Placeholder for the inline topic input (topic options only). */
    argumentHintPlaceholder?: string;
    /** Color-code target — pre-attached to the composer when the option runs. */
    attachmentItem?: Zotero.Item;
}

// null = not yet computed.
export const whereToStartOptionsAtom = atom<StartOption[] | null>(null);
export const whereToStartLoadingAtom = atom<boolean>(false);

function truncate(s: string, max: number): string {
    return s.length <= max ? s : s.slice(0, max).trimEnd() + '…';
}

/** Short label for a paper: "Surname Year" → "Surname" → truncated title. */
function labelFromSignal(s: SignalItem): string {
    const surname = s.creators?.[0];
    if (surname && s.year) return `${surname} ${s.year}`;
    if (surname) return surname;
    if (s.title) return truncate(s.title, 40);
    return 'this paper';
}

/** Library signals also include images and text files. Attach the exact PDF we can annotate. */
async function firstPdf(signals: SignalItem[]) {
    for (const signal of signals) {
        if (!signal.has_supported_attachment) continue;
        const parent = await Zotero.Items.getByLibraryAndKeyAsync(signal.library_id, signal.zotero_key);
        if (!parent || parent.deleted) continue;
        await Zotero.Items.loadDataTypes([parent], ['itemData', 'childItems']);
        const pdfs = (await filterDocumentAttachments(parent.getAttachments())).filter(isPdfDocument);
        if (pdfs.length > 1) {
            const best = await parent.getBestAttachment();
            if (best) pdfs.sort((a, b) => Number(b.id === best.id) - Number(a.id === best.id));
        }
        for (const item of pdfs) {
            if (await agentItemFilterAsync(item)) return { item, label: labelFromSignal(signal) };
        }
    }
    return null;
}

function canAnnotateIn(libraryId: number): boolean {
    const library = Zotero.Libraries.get(libraryId);
    return !!library && library.editable;
}

/** Prefer the open PDF, then a recently read paper, then a recent addition. */
async function pickColorCodeTarget(reader: Zotero.Item | null, libraryIds: number[]) {
    const editable = libraryIds.filter(canAnnotateIn);
    if (reader && editable.includes(reader.libraryID) && isPdfDocument(reader) && await agentItemFilterAsync(reader)) {
        const parent = reader.parentItem;
        if (!parent) return { item: reader, label: 'this PDF' };
        await Zotero.Items.loadDataTypes([parent], ['itemData', 'creators', 'childItems']);
        return { item: reader, label: labelFromSignal(await toSignalItem(parent)) };
    }

    const userLibrary = Zotero.Libraries.userLibraryID;
    const library = editable.includes(userLibrary) ? userLibrary : editable[0];
    if (library === undefined) return null;
    const active = await getActiveItems(library);
    return await firstPdf(active.filter(item => item.kinds.includes('read')))
        ?? firstPdf(await getRecentItems(library));
}

// The launcher offers a topic or a specific PDF, not the full range of
// selections these same skills accept in the composer.
const DESCRIPTION: Record<string, string> = {
    [FIND_PAPERS]: 'Search online for papers on a topic.',
    [LITERATURE_REVIEW]: 'Write a cited review of a topic as a Zotero note.',
    [COLOR_CODE]: 'Highlight the question, methods and findings in color.',
    [TIDY_UP]: 'Find and fix problems in your library. You approve big changes first.',
};

function makeOption(action: Action, target: { item: Zotero.Item; label: string } | null): StartOption {
    const requiresTopic = action.id === FIND_PAPERS || action.id === LITERATURE_REVIEW;
    const title = action.shortTitle ?? action.title;
    return {
        actionId: action.id,
        targetType: target ? 'attachment' : 'global',
        category: action.category,
        title: target ? `${title} ${target.label}` : title,
        description: DESCRIPTION[action.id],
        requiresTopic,
        argumentHintPlaceholder: requiresTopic ? action.argumentHint : undefined,
        attachmentItem: target?.item,
    };
}

/** Offer two topic skills in a small library. With more papers, prefer a concrete
 * annotation target over a review and offer library organization as well. */
export const loadWhereToStartOptionsAtom = atom(null, async (get, set) => {
    set(whereToStartLoadingAtom, true);
    const count = get(libraryItemCountAtom);
    const libraries = get(searchableLibraryIdsAtom);
    const large = count !== null && count >= SMALL_LIBRARY_THRESHOLD;
    let target = null;
    if (large) {
        try {
            target = await pickColorCodeTarget(get(currentReaderAttachmentAtom), libraries);
        } catch (error) {
            logger(`whereToStart: could not pick a PDF: ${error}`, 1);
        }
        // A new count or access change starts a fresh lookup.
        if (get(libraryItemCountAtom) !== count || get(searchableLibraryIdsAtom) !== libraries) return;
    }

    const actions = get(actionsAtom);
    // Offer the topic skills while the count is unknown (including a failed
    // probe). Never replace a review the user has already begun to fill in.
    const selected = get(whereToStartSelectedActionIdAtom);
    const ids = [FIND_PAPERS, target && selected !== LITERATURE_REVIEW ? COLOR_CODE : LITERATURE_REVIEW];
    if (large) ids.push(TIDY_UP);
    const options = ids.flatMap(id => {
        const action = actions.find(candidate => candidate.id === id);
        return action ? [makeOption(action, id === COLOR_CODE ? target : null)] : [];
    });
    // Choosing Annotate authorizes the named paper only.
    const previous = get(whereToStartSelectedOptionAtom);
    const next = options.find(option => option.actionId === selected);
    if (selected && (!next || previous?.attachmentItem?.id !== next.attachmentItem?.id)) set(whereToStartSelectedActionIdAtom, null);
    set(whereToStartOptionsAtom, options);
    set(whereToStartLoadingAtom, false);
});

// ---------------------------------------------------------------------------
// Selection state machine (select → Start)
// ---------------------------------------------------------------------------

/** Currently highlighted option (actionId), or null when nothing is selected. */
export const whereToStartSelectedActionIdAtom = atom<string | null>(null);

/** Topic for Find papers or Literature review, kept while the user compares options. */
export const whereToStartTopicAtom = atom<string>('');

/** In-flight guard while a launch is starting the run. */
export const whereToStartSubmittingAtom = atom<boolean>(false);

/** The selected option resolved against the current option slate. */
export const whereToStartSelectedOptionAtom = atom<StartOption | null>((get) => {
    const id = get(whereToStartSelectedActionIdAtom);
    if (!id) return null;
    return get(whereToStartOptionsAtom)?.find((o) => o.actionId === id) ?? null;
});

/**
 * Whether the footer Start button can fire: an option is selected, no launch is
 * in flight, and — for topic options — a non-empty topic has been typed.
 */
export const canStartWhereToStartAtom = atom<boolean>((get) => {
    const option = get(whereToStartSelectedOptionAtom);
    if (!option) return false;
    if (get(whereToStartSubmittingAtom)) return false;
    if (option.requiresTopic && get(whereToStartTopicAtom).trim().length === 0) return false;
    return true;
});

/** Select an option. */
export const selectStartOptionAtom = atom(null, (_get, set, actionId: string) => {
    set(whereToStartSelectedActionIdAtom, actionId);
});

/** Reset the launcher's local selection/topic/in-flight state. */
function resetSelectionState(set: any): void {
    set(whereToStartSelectedActionIdAtom, null);
    set(whereToStartTopicAtom, '');
}

function rewardFor(get: Getter, actionId: string) {
    if (get(allLibrariesExcludedAtom)) return undefined;
    return get(openFeatureCreditTasksAtom)
        .find(({ definition, locked }) => !locked && definition.actionId === actionId)?.definition.key;
}

/** Guided actions are locked built-ins. Their targets come from the launcher
 * or conversation, never the current Zotero selection. */
function guidedAction(action: Action, targetType: ActionTargetType): PromptAction {
    return {
        command: getActionCommand(action),
        action_id: action.id,
        title: action.title,
        prompt: action.text,
        target_type: targetType,
        category: action.category,
        description: action.description,
    };
}

/** Continue the same conversation with the selected skill or a contextual request. */
export const sendFirstRunFollowupAtom = atom(null, (get, set,
    origin: Extract<PromptOrigin, { kind: 'where_to_start' }>, followup: FirstRunFollowup,
) => {
    const actions: PromptAction[] = [];
    if (followup.actionId) {
        const action = get(actionsAtom).find(candidate => candidate.id === followup.actionId);
        if (!action || !set(allowActionStartAtom, action)) return false;
        if (action.id === FIND_PAPERS) set(isWebSearchEnabledAtom, true);
        actions.push(guidedAction(action, 'global'));
        set(markActionUsedAtom, action.id);
    }
    return set(sendWSMessageAtom, ensurePromptActionTokens(followup.prompt, actions), {
        actions,
        fromComposer: false,
        hasUserText: false,
        origin: {
            kind: 'first_run_followup',
            card_kind: getWhereToStartCardKind(origin.action_id),
            followup_id: followup.id,
            topic_label: origin.topic_label ?? null,
        },
    });
});

/**
 * Launch the selected option as an agent run.
 *
 * Marks onboarding complete, opens a fresh thread, pre-attaches any selected
 * target item, and sends the chosen built-in action as a structured `/command`.
 *
 * Throws on failure so the page can keep the launcher open for retry.
 */
export const startSelectedOptionAtom = atom(null, async (get, set) => {
    if (!get(canStartWhereToStartAtom) || !canLeaveComposer(get)) return;
    const option = get(whereToStartSelectedOptionAtom);
    if (!option) return;

    const action = get(actionsAtom).find((a) => a.id === option.actionId);
    if (!action) {
        logger(`whereToStart: action not found: ${option.actionId}`, 1);
        return;
    }

    set(whereToStartSubmittingAtom, true);
    try {
        const topic = option.requiresTopic ? get(whereToStartTopicAtom).trim() : '';

        if (!rewardFor(get, action.id) && !set(allowActionStartAtom, action)) return;
        if (action.id === FIND_PAPERS && !get(isWebSearchAllowedAtom)) set(selectBeaverModelAtom);

        // The paper was picked when the options loaded; its library may have
        // been excluded since. The page reloads the options on that change.
        if (option.attachmentItem && (!get(searchableLibraryIdsAtom).includes(option.attachmentItem.libraryID)
            || !canAnnotateIn(option.attachmentItem.libraryID))) {
            logger('whereToStart: target library is unavailable', 1);
            return;
        }

        // Mark completion before creating chat state so failures keep the launcher open.
        await set(markFirstRunCompleteAtom, COMPLETION_KIND[option.actionId] ?? 'where_to_start');

        if (await set(newThreadAtom, { skipAutoPopulate: true, leaveUnsent: true }) === undefined) return;
        if (option.attachmentItem) {
            set(currentMessageItemsAtom, [option.attachmentItem]);
        }

        const promptAction = guidedAction(action, option.targetType);
        set(markActionUsedAtom, action.id);

        const runId = crypto.randomUUID();
        set(firstRunPreviewAtom, false);

        const featureTask = rewardFor(get, action.id);
        await set(sendWSMessageAtom, ensurePromptActionTokens(topic, [promptAction]), {
            runIdOverride: runId,
            ...(featureTask ? { featureTask } : {}),
            permissionsOverride: WHERE_TO_START_PERMISSIONS_OVERRIDE,
            actions: [promptAction],
            hasUserText: topic.length > 0,
            origin: {
                kind: 'where_to_start',
                action_id: option.actionId,
                requires_topic: option.requiresTopic,
                topic_label: topic.length > 0 ? topic : null,
            },
        });

        resetSelectionState(set);
    } catch (e) {
        logger(`whereToStart: start failed: ${e}`, 1);
        throw e;
    } finally {
        set(whereToStartSubmittingAtom, false);
    }
});

/**
 * Dismiss the launcher, record a skip completion category, and clear local
 * selection state.
 */
export const skipWhereToStartAtom = atom(null, async (_get, set) => {
    try {
        await set(markFirstRunCompleteAtom, SKIP_COMPLETION_KIND);
        set(firstRunPreviewAtom, false);
        resetSelectionState(set);
    } catch (e) {
        logger(`whereToStart: skip completion failed: ${e}`, 1);
        throw e;
    }
});
