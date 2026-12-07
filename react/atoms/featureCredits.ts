/**
 * Feature credits: the window's view of the account's tasks and starting a
 * task in the chat input.
 *
 * Whether a task is done comes only from the profile. The server grants a
 * task when a message is sent from its setup card (see `featureCreditRuns`).
 * The home screen's action buttons start the open tasks: each button whose
 * action a task teaches carries the task's reward and opens its setup card.
 */
import { atom } from 'jotai';
import type { FeatureCreditTask } from '@beaver/agent-core/types/profile';
import { allLibrariesExcludedAtom, profileWithPlanAtom, searchableLibraryIdsAtom } from './profile';
import { libraryItemCountAtom, SMALL_LIBRARY_THRESHOLD, zoteroContextAtom } from './zoteroContext';
import { isUsingBeaverCreditsAtom, selectBeaverModelAtom, selectedModelAtom } from './models';
import { preferencesRevisionAtom } from './preferences';
import { getPref, setPref } from '../../src/utils/prefs';
import { stageActionPillAtom } from './actions';
import {
    composerResetTokenAtom,
    composerSourceSearchTextAtom,
    currentMessageCollectionsAtom,
    currentMessageContentAtom,
    currentMessageItemsAtom,
    currentMessageViewsAtom,
    currentMessagePillsAtom,
    currentReaderAttachmentAtom,
    detachCommandTargetsAtom,
    messageItemDataRevisionAtom,
    messageTableNamesAtom,
    pendingPillInsertsAtom,
    removeAutomaticAttachmentsAtom,
} from './messageComposition';
import { FEATURE_CREDIT_TASKS, FeatureTaskDefinition, TOPIC_PLACEHOLDER, getFeatureCreditTask } from '../constants/featureCreditTasks';
import { bindingStaging, type ActionBinding } from '../utils/actionVisibility';
import {
    combineDocumentStatuses,
    hasOpenFeatureTasks,
    sendHoldHint,
    setupSteps,
    type AttachedPaper,
    type DocumentStatus,
    type SetupStep,
} from '../utils/featureCredits';
import { textBesidesPills } from '../utils/commandPillText';
import { itemValidationResultsAtom, type ItemValidationState } from './itemValidation';
import { getReadableContentKind } from '../../src/services/documentExtraction/attachmentResolution';
import {
    activeFeatureTaskAtom,
    featureTaskSwitchedFromAtom,
    grantedFeatureTasksAtom,
    restoreFeatureTaskModelAtom,
} from './featureCreditRuns';
import { isCreditsFirstRunAtom } from './firstRun';
import { getDisplayNameFromItem } from '../utils/sourceUtils';
import { isTableAttachment } from '../../src/services/artifacts/tableItemIdentity';

/** A server task this client can present, with its definition. */
export interface FeatureCreditEntry {
    task: FeatureCreditTask;
    definition: FeatureTaskDefinition;
}

/**
 * The account's tasks this client knows, in the client's order (see
 * `FEATURE_CREDIT_TASKS`); null when the feature is off.
 */
export const featureCreditEntriesAtom = atom<FeatureCreditEntry[] | null>((get) => {
    const tasks = get(profileWithPlanAtom)?.feature_credits?.tasks;
    if (!Array.isArray(tasks)) return null;
    const byKey = new Map(tasks.map((task) => [task.key, task]));
    const entries = FEATURE_CREDIT_TASKS.flatMap((definition) => {
        const task = byKey.get(definition.key);
        return task ? [{ task, definition }] : [];
    });
    return entries.length > 0 ? entries : null;
});

/** Credits and counts for the card headers: earned so far and in total. */
export const featureCreditTotalsAtom = atom((get) => {
    const entries = get(featureCreditEntriesAtom) ?? [];
    let earned = 0;
    let total = 0;
    let done = 0;
    for (const { task } of entries) {
        total += task.credits;
        if (task.completed_at) {
            earned += task.credits;
            done++;
        }
    }
    return { earned, total, done, count: entries.length };
});

/**
 * The account that dismissed the tasks in this window, so a dismissal in a
 * first run takes effect at once instead of when the server has recorded the
 * first run's end.
 */
const dismissedByAccountAtom = atom<string | null>(null);

/** Whether the user hid the free-credit rewards on this device. */
export const featureCreditsCardDismissedAtom = atom(
    (get) => {
        get(preferencesRevisionAtom);
        return getPref('featureCreditsCardDismissed') === true;
    },
    (get, set, dismissed: boolean) => {
        setPref('featureCreditsCardDismissed', dismissed);
        set(dismissedByAccountAtom, dismissed ? get(profileWithPlanAtom)?.user_id ?? null : null);
    },
);

/**
 * Whether the home screen offers the tasks (the rewards on its action buttons
 * and the caption under them): while a task is open, unless
 * dismissed. In a feature-credits first run they are the account's first
 * screen and always show: a dismissal is kept per device and may come from
 * another account.
 */
export const featureCreditsCardVisibleAtom = atom((get) => {
    if (get(isCreditsFirstRunAtom)) {
        const profile = get(profileWithPlanAtom);
        return !profile || get(dismissedByAccountAtom) !== profile.user_id;
    }
    if (get(featureCreditsCardDismissedAtom)) return false;
    return hasOpenFeatureTasks(get(profileWithPlanAtom)?.feature_credits);
});

/**
 * Whether a task cannot start yet. The one rule: a task that works on papers in
 * the library (`needsPapers`) waits until the library has
 * `SMALL_LIBRARY_THRESHOLD` items. Its home screen button shows the reward as
 * an outline and runs the action as usual.
 */
export const featureTaskUnavailableAtom = atom((get) => {
    const count = get(libraryItemCountAtom);
    const small = count !== null && count < SMALL_LIBRARY_THRESHOLD;
    return (definition: Pick<FeatureTaskDefinition, 'needsPapers'>): boolean => small && !!definition.needsPapers;
});

/** A task not earned yet. */
export interface FeatureCreditReward extends FeatureCreditEntry {
    /** The task waits for a bigger library: the button shows the reward but runs as usual. */
    locked: boolean;
}

/**
 * The tasks not earned yet, whether or not the home screen offers them. A
 * grant this window's request was told about counts as earned before the
 * profile refresh says so.
 */
export const openFeatureCreditTasksAtom = atom<FeatureCreditReward[]>((get) => {
    const isUnavailable = get(featureTaskUnavailableAtom);
    const granted = get(grantedFeatureTasksAtom);
    return (get(featureCreditEntriesAtom) ?? [])
        .filter((entry) => !entry.task.completed_at && !granted.has(entry.definition.key))
        .map((entry) => ({ ...entry, locked: isUnavailable(entry.definition) }));
});

/**
 * The open tasks by the action each one teaches: the home screen buttons that
 * carry a reward. Empty while the home screen does not offer the tasks.
 */
export const featureCreditRewardsAtom = atom<ReadonlyMap<string, FeatureCreditReward>>((get) => {
    if (!get(featureCreditsCardVisibleAtom) || get(allLibrariesExcludedAtom)) return new Map();
    return new Map(get(openFeatureCreditTasksAtom).map((reward) => [reward.definition.actionId, reward]));
});

/**
 * End a task's setup without sending it: back to the home screen's action
 * buttons, with the model the setup switched away from.
 */
export const endFeatureTaskSetupAtom = atom(null, (_get, set) => {
    set(activeFeatureTaskAtom, null);
    set(restoreFeatureTaskModelAtom);
});

/**
 * Start a task: show its setup card and stage its action in the chat input.
 * Starting it (not picking one of its examples) switches to the Beaver model
 * and, for a task that finds its papers in the library, removes what the chat
 * input took from the Zotero selection; attachments the user added stay. Any
 * other /command in the chat input is replaced by this one. A picked
 * example's topic placeholder is selected, so typing replaces it.
 *
 * A home screen button passes its `binding`: the action is staged as the
 * button stages it, on what the actions tray names, and takes the place of
 * whatever the other /commands attached.
 */
export const startFeatureTaskAtom = atom(
    null,
    (get, set, payload: {
        key: string;
        targetWindow?: Window;
        argumentText?: string;
        binding?: ActionBinding;
    }): boolean => {
        const definition = getFeatureCreditTask(payload.key);
        if (!definition) return false;
        if (get(activeFeatureTaskAtom) !== definition.key) {
            // Another task's setup in this chat input may have switched
            // already: the model to go back to is the one from before that.
            const token = get(composerResetTokenAtom);
            if (get(featureTaskSwitchedFromAtom)?.composerResetToken !== token) {
                const previous = get(selectedModelAtom);
                set(featureTaskSwitchedFromAtom, previous && !get(isUsingBeaverCreditsAtom) ? { model: previous, composerResetToken: token } : null);
            }
            set(selectBeaverModelAtom);
            // A home button's binding decides what is attached itself, and may
            // run on exactly those automatic attachments.
            if (definition.attach === 'none' && !payload.binding) set(removeAutomaticAttachmentsAtom);
        }
        set(activeFeatureTaskAtom, definition.key);
        const pills = get(currentMessagePillsAtom);
        // The chat input already has this /command: keep it, and only replace
        // its text when an example was picked.
        const inInput = pills.some((pill) => pill.actionId === definition.actionId);
        if (inInput && payload.argumentText === undefined && !payload.binding) return true;
        // Every other /command goes, with its text, so a command left from
        // something else does not run with the task.
        const replaceActionIds = [...new Set(pills.map((pill) => pill.actionId))]
            .filter((actionId) => actionId !== definition.actionId);
        const staged = payload.binding
            ? set(stageActionPillAtom, {
                actionId: definition.actionId,
                ...bindingStaging(payload.binding),
                targetWindow: payload.targetWindow,
                replaceStaged: true,
            })
            : set(stageActionPillAtom, {
                actionId: definition.actionId,
                targetWindow: payload.targetWindow,
                argumentText: payload.argumentText,
                ...(payload.argumentText?.includes(TOPIC_PLACEHOLDER) ? { selectText: TOPIC_PLACEHOLDER } : {}),
                ...(replaceActionIds.length > 0 ? { replaceActionIds } : {}),
            });
        // Nothing to run it on (every bound item was turned away): no setup
        // without its /command.
        if (!staged) set(endFeatureTaskSetupAtom);
        return staged;
    },
);

/**
 * Go back from a task's setup to the home screen's action buttons. The task's
 * /command, and what it attached, go too when the chat input holds nothing
 * else: no other /command and no text.
 */
export const leaveFeatureTaskAtom = atom(null, (get, set) => {
    const key = get(activeFeatureTaskAtom);
    const definition = key ? getFeatureCreditTask(key) : undefined;
    set(endFeatureTaskSetupAtom);
    if (!definition) return;
    const pills = get(currentMessagePillsAtom);
    if (pills.some((pill) => pill.actionId !== definition.actionId)) return;
    if (textBesidesPills(get(currentMessageContentAtom), pills).trim()) return;
    // The text, the /command and what the command attached (a home button's
    // binding); attachments the user added, the reader context that comes
    // with them, and files still being attached stay.
    if (pills.length > 0) {
        set(currentMessageContentAtom, '');
        set(currentMessagePillsAtom, []);
    }
    set(detachCommandTargetsAtom, definition.actionId);
    // A /command not inserted yet (Back right after the task started) is dropped too.
    const pending = get(pendingPillInsertsAtom);
    const otherPending = pending.filter((insert) => insert.descriptor.actionId !== definition.actionId);
    if (otherPending.length !== pending.length) set(pendingPillInsertsAtom, otherPending);
});

const ANNOTATABLE_KINDS = new Set(['pdf', 'epub', 'snapshot']);

const fileKey = (item: Zotero.Item) => `${item.libraryID}-${item.key}`;

/**
 * Whether the text of a PDF the chat input can read was prepared by OCR, by
 * `fileKey`. A scan reads like any other PDF once it is prepared, but has no
 * text layer for a highlight to attach to. Absent until looked up (see
 * `lookUpOcrPreparedPdfsAtom`).
 */
const ocrPreparedPdfsAtom = atom<ReadonlyMap<string, boolean>>(new Map());

/**
 * Whether a file can be annotated, from the chat input's readability check of
 * it and, for a readable PDF, where its text comes from (`ocrPrepared`;
 * undefined while not looked up, when the file is still being checked).
 */
function fileStatus(
    attachment: Zotero.Item,
    validation: ItemValidationState | undefined,
    ocrPrepared: boolean | undefined,
): DocumentStatus {
    const checked = validation && !validation.isValidating && validation.state !== 'checking' ? validation : undefined;
    const kind = checked?.contentKind ?? getReadableContentKind(attachment);
    if (!kind || !ANNOTATABLE_KINDS.has(kind)) return 'none';
    // Not checked yet: the chat input validates every attachment it adds.
    if (!checked) return 'checking';
    if (checked.state !== 'readable') return 'unreadable';
    if (kind !== 'pdf') return 'readable';
    // A scan a vision model may read, not prepared yet.
    if (checked.statusCode === 'pdf_needs_ocr') return 'scan';
    if (ocrPrepared === undefined) return 'checking';
    return ocrPrepared ? 'scan' : 'readable';
}

function childAttachments(item: Zotero.Item): Zotero.Item[] {
    try {
        return item.getAttachments()
            .map((id: number) => Zotero.Items.get(id))
            .filter((attachment): attachment is Zotero.Item => !!attachment);
    } catch {
        return [];
    }
}

/**
 * The file an attached attachment or annotation stands for; null for a paper,
 * which brings all of its files.
 */
function ownFile(item: Zotero.Item): Zotero.Item | null {
    return (item.isAnnotation() ? item.parentItem : item.isAttachment() ? item : null) ?? null;
}

/** The files an attached item counts with: its own, or every file of an attached paper. */
function filesOf(item: Zotero.Item): Zotero.Item[] {
    const file = ownFile(item);
    return file ? [file] : item.isRegularItem() ? childAttachments(item) : [];
}

/**
 * Look up where the text of the attached, readable PDFs comes from, for those
 * not looked up yet. The setup card of a task that works on a PDF runs this
 * as the attachments and their readability checks change.
 */
export const lookUpOcrPreparedPdfsAtom = atom(null, async (get, set) => {
    const validations = get(itemValidationResultsAtom);
    const known = get(ocrPreparedPdfsAtom);
    const reader = get(currentReaderAttachmentAtom);
    const attached = reader ? [...get(currentMessageItemsAtom), reader] : get(currentMessageItemsAtom);
    const pending = attached.flatMap(filesOf).filter((file) => {
        const validation = validations.get(fileKey(file));
        return !known.has(fileKey(file))
            && !!validation && !validation.isValidating && validation.state === 'readable'
            && validation.contentKind === 'pdf'
            // A scan not prepared yet says so itself.
            && validation.statusCode !== 'pdf_needs_ocr';
    });
    if (pending.length === 0) return;
    const cache = Zotero.Beaver?.documentCache;
    const results = await Promise.all(pending.map(async (file) => {
        // Without the cache nothing says the PDF is a scan: it counts as annotatable.
        const prepared = await cache?.hasOcrText({ libraryId: file.libraryID, zoteroKey: file.key }).catch(() => false);
        return [fileKey(file), prepared === true] as const;
    }));
    set(ocrPreparedPdfsAtom, new Map([...get(ocrPreparedPdfsAtom), ...results]));
});

/** The papers the chat input carries, for the setup card's "Choose a PDF" step. */
export const featureTaskAttachedPapersAtom = atom<AttachedPaper[]>((get) => {
    get(messageItemDataRevisionAtom);
    const items = get(currentMessageItemsAtom);
    const reader = get(currentReaderAttachmentAtom);
    const ocrPrepared = get(ocrPreparedPdfsAtom);
    // Read the results map itself, not `getItemValidationAtom`: through that
    // derived getter, this atom's subscribers were not notified when a check
    // finished, and the card kept showing "Checking".
    const validations = get(itemValidationResultsAtom);
    const getValidation = (item: Zotero.Item) => validations.get(fileKey(item));

    // Papers in the order attached, each with the statuses of its files.
    const papers = new Map<string, { name: string; files: DocumentStatus[] }>();
    const add = (item: Zotero.Item) => {
        // An attachment or annotation stands for its paper, and only its own
        // file counts; an attached paper brings all of its files.
        const file = ownFile(item);
        const paper = file?.parentItem ?? file ?? item;
        const key = `${paper.libraryID}-${paper.key}`;
        let entry = papers.get(key);
        if (!entry) {
            entry = { name: getDisplayNameFromItem(paper), files: [] };
            papers.set(key, entry);
        }
        for (const attachment of filesOf(item)) {
            entry.files.push(fileStatus(attachment, getValidation(attachment), ocrPrepared.get(fileKey(attachment))));
        }
    };
    for (const item of items) add(item);
    if (reader) add(reader);

    return [...papers.values()].map(({ name, files }) => ({ name, document: combineDocumentStatuses(files) }));
});

/**
 * How many papers the chat input's attached items stand for: a file or
 * annotation counts as its paper; notes and research tables do not count. The
 * file open in the reader is not among them: it comes with every message, not
 * by choice.
 */
const attachedPaperCountAtom = atom((get) => {
    // Whether an item is a research table can change once its data loads.
    get(messageItemDataRevisionAtom);
    const papers = new Set<string>();
    for (const item of get(currentMessageItemsAtom)) {
        if (isTableAttachment(item)) continue;
        const file = ownFile(item);
        const paper = item.isRegularItem() ? item : file ? (file.parentItem ?? file) : null;
        if (paper) papers.add(`${paper.libraryID}-${paper.key}`);
    }
    return papers.size;
});

/**
 * How many papers are selected in the library tab, counted only up to one: a
 * file stands for its paper, and items in libraries Beaver cannot read do not
 * count. 0 for a larger selection, which the setup card does not name.
 */
const selectedPaperCountAtom = atom((get) => {
    const { isLibraryTab, selectedItemCount, selectedItems } = get(zoteroContextAtom);
    if (!isLibraryTab || selectedItemCount !== 1 || selectedItems.length !== 1) return 0;
    const [item] = selectedItems;
    if (!get(searchableLibraryIdsAtom).includes(item.libraryID)) return 0;
    return item.isRegularItem() || (ownFile(item) && !isTableAttachment(item)) ? 1 : 0;
});

/** The message text without the `@query` an open Add Sources menu is searching from. */
function withoutSourceSearch(content: string, search: string | null): string {
    const index = search ? content.lastIndexOf(search) : -1;
    return search && index >= 0 ? content.slice(0, index) + content.slice(index + search.length) : content;
}

/** The open setup card's steps, or null while no task's setup is open. */
export const featureTaskSetupStepsAtom = atom<SetupStep[] | null>((get) => {
    const key = get(activeFeatureTaskAtom);
    const definition = key ? getFeatureCreditTask(key) : undefined;
    if (!definition) return null;
    const content = withoutSourceSearch(get(currentMessageContentAtom), get(composerSourceSearchTextAtom));
    const instruction = textBesidesPills(content, get(currentMessagePillsAtom));
    const usesPlaceholder = definition.examples.some((example) => example.text.includes(TOPIC_PLACEHOLDER));
    return setupSteps({
        definition,
        papers: definition.attach === 'pdf' ? get(featureTaskAttachedPapersAtom) : [],
        onBeaverModel: get(isUsingBeaverCreditsAtom),
        // An instruction has a word in it: a stray "@" or "?" is not one.
        hasInstruction: /[\p{L}\p{N}]/u.test(instruction),
        // A picked example still names no topic.
        placeholderLeft: usesPlaceholder && instruction.includes(TOPIC_PLACEHOLDER),
        collections: get(currentMessageCollectionsAtom).map((collection) => collection.name),
        views: get(currentMessageViewsAtom).map((view) => view.name),
        tables: definition.prompt?.tableHint ? get(messageTableNamesAtom) : [],
        paperCount: definition.prompt?.itemsHint ? get(attachedPaperCountAtom) : 0,
        selectedPaperCount: definition.prompt?.onePaperHint ? get(selectedPaperCountAtom) : 0,
    });
});

/**
 * Why the composer holds Send for the open setup card, as the Send button's
 * tooltip: the first required step not yet done, or null. Applies only while
 * the message would start the task (its setup is open, the task is not done
 * and its /command is in the chat input); the action itself runs without
 * these steps elsewhere.
 */
export const featureTaskSendBlockAtom = atom<{ hint: string } | null>((get) => {
    const key = get(activeFeatureTaskAtom);
    if (!key) return null;
    const entry = get(featureCreditEntriesAtom)?.find(({ definition }) => definition.key === key);
    if (!entry || entry.task.completed_at) return null;
    if (!get(currentMessagePillsAtom).some((pill) => pill.actionId === entry.definition.actionId)) return null;
    const steps = get(featureTaskSetupStepsAtom);
    const hint = steps && sendHoldHint(steps);
    return hint ? { hint } : null;
});
