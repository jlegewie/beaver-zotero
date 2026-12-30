/**
 * Actions V2.0 — Jotai atoms
 *
 * Replaces customPrompts.ts atoms with a two-layer architecture.
 */

import { atom } from 'jotai';
import { Action, ActionOverride, ActionTargetType, generateActionId, sameTargets, stripBuiltinOnlyFields } from '@beaver/agent-core/types/actions';
import { neededTargetsText, sendTargetType } from '../utils/sendTargets';
import { ALL_BUILTIN_ACTIONS } from '../types/builtinActions';
import {
    getMergedActions,
    getActionCustomizations,
    saveActionCustomizations,
    saveActionLastUsed,
    isBuiltinAction,
    isLockedBuiltinAction,
} from '../types/actionStorage';
import { zoteroContextAtom } from './zoteroContext';
import { preferencesRevisionAtom } from './preferences';
import { getPref, setPref } from '../../src/utils/prefs';
import { computeActionGroups, ActionContext, ActionGroup } from '../utils/actionVisibility';
import {
    resolvePromptVariables,
    resolveTargetContext,
    EMPTY_VARIABLE_HINTS,
    type TargetTypeContext,
} from '../utils/promptVariables';
import { assertSendGoesOn, captureSend, parkResumeForMessage, sendFromTicket, sendWSMessageAtom } from './agentRunAtoms';
import { threadNavigationSeqAtom } from './threadNavigation';
import {
    currentMessageItemsAtom,
    addCollectionsToCurrentMessageAtom,
    currentMessageCollectionsAtom,
    pendingPillInsertsAtom,
    messageItemDataRevisionAtom,
    currentMessageViewsAtom,
    attachCommandTargetsAtom,
    currentMessagePillsAtom,
    stagedCommandAttachmentsAtom,
} from './messageComposition';
import { CollectionReference, collectionReferenceKey } from '@beaver/agent-core/types/zotero';
import { addPopupMessageAtom } from '../utils/popupMessageUtils';
import { isRejectedItemValidation, itemValidationResultsAtom } from './itemValidation';
import { searchableLibraryIdsAtom } from './profile';
import { getActionCommand, toSlashToken, type SlashCommandDescriptor } from '@beaver/agent-ui/composer/slashCommands';
import type { PromptAction } from '@beaver/agent-core/agents/types';
import { MessageAttachment, ViewAttachment, isViewAttachment, messageAttachmentIdentityKeys, messageAttachmentKey, messageAttachmentLookupKeys } from '@beaver/agent-core/types/attachments/apiTypes';
import { createPrintedPageLookup } from '../../src/services/documentExtraction/cachedPrintedPageLabels';
import { toValidatedMessageAttachment } from '../types/attachments/converters';
import { isTargetInLibraries } from '../utils/zoteroReferences';
import { activeFeatureTaskAtom, featureTaskForMessage } from './featureCreditRuns';
import { getFeatureCreditTask } from '../constants/featureCreditTasks';
import { DEFAULT_HOME_ACTION_IDS, parseHomeActionIds, resolveHomeActions, serializeHomeActionIds } from '../utils/homeActions';

// ---------------------------------------------------------------------------
// Base atom — initialised once from prefs + built-ins
// ---------------------------------------------------------------------------

export const actionsAtom = atom<Action[]>(getMergedActions());

/**
 * Re-read the actions from prefs into this store. Each renderer loads its list
 * once, so an action saved from another window is missing here until then.
 * Prefs hold every saved change, so nothing of this store's is lost.
 */
export const reloadActionsAtom = atom(null, (_get, set): Action[] => {
    const actions = getMergedActions();
    set(actionsAtom, actions);
    return actions;
});

// ---------------------------------------------------------------------------
// Write atom — saves actions back to prefs
//
// Key complexity: for built-in actions, we compute a surgical override by
// diffing each field against the built-in default. Custom actions are stored
// directly. `lastUsed` is always stripped (stored separately).
// ---------------------------------------------------------------------------

export const saveActionsAtom = atom(
    null,
    (_get, set, actions: Action[]) => {
        const c = getActionCustomizations();

        // Rebuild overrides from the actions list
        const builtinMap = new Map(ALL_BUILTIN_ACTIONS.map(a => [a.id, a]));
        const newOverrides: Record<string, ActionOverride> = {};
        const newCustom: Action[] = [];

        for (const action of actions) {
            if (isBuiltinAction(action.id)) {
                const base = builtinMap.get(action.id)!;
                // Locked built-ins are entirely code-managed. Do not turn a
                // mutated value from any caller into a persisted override.
                if (base.locked) continue;
                const override: ActionOverride = {};
                let hasChange = false;

                // Compare each overridable field
                if (action.title !== base.title) { override.title = action.title; hasChange = true; }
                if (action.text !== base.text) { override.text = action.text; hasChange = true; }
                // Persist "" (not undefined) when clearing a built-in's default
                // description: an undefined field is dropped from the serialized
                // override, which would resurrect the base description on merge.
                if ((action.description ?? undefined) !== (base.description ?? undefined)) { override.description = action.description ?? ''; hasChange = true; }
                if ((action.name ?? undefined) !== (base.name ?? undefined)) { override.name = action.name; hasChange = true; }
                if ((action.id_model ?? undefined) !== (base.id_model ?? undefined)) { override.id_model = action.id_model; hasChange = true; }
                if (!sameTargets(action.targets, base.targets)) { override.targets = action.targets; hasChange = true; }
                // Persist false (not undefined) when the user turns off a shipped true.
                if (!!action.multipleItems !== !!base.multipleItems) { override.multipleItems = !!action.multipleItems; hasChange = true; }
                // Persist null (not undefined): JSON drops undefined, which would restore the shipped category.
                if ((action.category ?? undefined) !== (base.category ?? undefined)) { override.category = action.category ?? null; hasChange = true; }
                if ((action.argumentHint ?? undefined) !== (base.argumentHint ?? undefined)) { override.argumentHint = action.argumentHint; hasChange = true; }
                if ((action.sortOrder ?? undefined) !== (base.sortOrder ?? undefined)) { override.sortOrder = action.sortOrder; hasChange = true; }

                // Preserve hidden flag from existing override
                if (c.overrides[action.id]?.hidden) {
                    override.hidden = true;
                    hasChange = true;
                }

                if (hasChange) {
                    newOverrides[action.id] = override;
                }
            } else {
                // Custom action — strip runtime-only `lastUsed` and the
                // built-in-only fields (`locked` and the like: code-defined,
                // they must never live in user data) before persisting.
                const { lastUsed: _lastUsed, ...rest } = stripBuiltinOnlyFields(action);
                newCustom.push(rest);
            }
        }

        // Preserve overrides for hidden built-ins that aren't in the actions list
        for (const [id, override] of Object.entries(c.overrides)) {
            if (override.hidden && !newOverrides[id] && !isLockedBuiltinAction(id)) {
                newOverrides[id] = override;
            }
        }

        const newCustomizations = { version: 1 as const, overrides: newOverrides, custom: newCustom };
        saveActionCustomizations(newCustomizations);
        set(actionsAtom, getMergedActions());
    },
);

// ---------------------------------------------------------------------------
// Write atom — import a shared action, resolving id + command conflicts
//
// A `.beaveraction` file carries the author's id and (optional) slash-command
// name. Neither can be trusted to be free on the importing machine, so:
//   - id: kept only when it clashes with nothing (no built-in, no existing
//     custom action); otherwise a fresh id is minted so the import never
//     overwrites or shadows an existing action.
//   - command: kept when its /token is free; otherwise a numeric suffix is
//     appended and persisted as an explicit `name` so it stays stable.
//
// Shared by every import entry point (preferences Import button, drag & drop).
// Returns the stored action plus what had to change, for user-facing messaging.
// ---------------------------------------------------------------------------

export interface ActionImportResult {
    action: Action;
    /** The /command the imported action ended up with. */
    command: string;
    /** True when the author's id collided and a new one was minted. */
    idReassigned: boolean;
    /** True when the /command had to be renamed to avoid a clash. */
    commandRenamed: boolean;
}

export const importActionAtom = atom(
    null,
    (get, set, incoming: Action): ActionImportResult => {
        const actions = get(actionsAtom);

        // --- Resolve id conflict ---
        const idTaken = !incoming.id
            || isBuiltinAction(incoming.id)
            || actions.some(a => a.id === incoming.id);
        const id = idTaken ? generateActionId() : incoming.id;
        const idReassigned = id !== incoming.id;

        // --- Resolve slash-command conflict ---
        const takenCommands = new Set(actions.map(a => getActionCommand(a)));
        const desiredCommand = getActionCommand(incoming); // explicit name or title-derived
        let command = desiredCommand;
        if (takenCommands.has(command)) {
            let suffix = 2;
            while (takenCommands.has(`${desiredCommand}-${suffix}`)) suffix++;
            command = `${desiredCommand}-${suffix}`;
        }
        const commandRenamed = command !== desiredCommand;

        // Persist an explicit name only when we disambiguated, or the incoming
        // action already carried one. A clash-free title-derived command stays
        // automatic (name unset) so future title edits keep updating it.
        const name = commandRenamed ? command : incoming.name;

        // Strip local/runtime and built-in-only fields the importer owns.
        // `locked` and the other built-in-only fields never ride along: a
        // duplicated or imported action is the user's, and its editor cannot
        // show them.
        const { lastUsed: _lastUsed, deprecated: _deprecated, ...rest } = stripBuiltinOnlyFields(incoming);
        const newAction: Action = {
            ...rest,
            id,
            name,
            sortOrder: 999,
        };

        set(saveActionsAtom, [...actions, newAction]);
        return { action: newAction, command, idReassigned, commandRenamed };
    },
);

// ---------------------------------------------------------------------------
// Write atom — hide a built-in action
// ---------------------------------------------------------------------------

export const hideActionAtom = atom(
    null,
    (_get, set, id: string) => {
        if (isLockedBuiltinAction(id)) return;
        const c = getActionCustomizations();
        // A retired built-in shows only while the user's edit of it remains:
        // deleting it removes that edit, and nothing is left to restore.
        if (ALL_BUILTIN_ACTIONS.find(a => a.id === id)?.deprecated) delete c.overrides[id];
        else c.overrides[id] = { ...c.overrides[id], hidden: true };
        saveActionCustomizations(c);
        set(actionsAtom, getMergedActions());
    },
);

// ---------------------------------------------------------------------------
// Write atom — restore a hidden built-in action
// ---------------------------------------------------------------------------

export const restoreActionAtom = atom(
    null,
    (_get, set, id: string) => {
        if (isLockedBuiltinAction(id)) return;
        const c = getActionCustomizations();
        if (c.overrides[id]) {
            delete c.overrides[id].hidden;
            // If override is now empty, remove it entirely
            if (Object.keys(c.overrides[id]).length === 0) {
                delete c.overrides[id];
            }
        }
        saveActionCustomizations(c);
        set(actionsAtom, getMergedActions());
    },
);

// ---------------------------------------------------------------------------
// Write atom — reset a built-in to its default (delete entire override)
// ---------------------------------------------------------------------------

export const resetActionToDefaultAtom = atom(
    null,
    (_get, set, id: string) => {
        if (isLockedBuiltinAction(id)) return;
        const c = getActionCustomizations();
        delete c.overrides[id];
        saveActionCustomizations(c);
        set(actionsAtom, getMergedActions());
    },
);

// ---------------------------------------------------------------------------
// Write atom — mark an action as recently used
// ---------------------------------------------------------------------------

export const markActionUsedAtom = atom(
    null,
    (get, set, id: string) => {
        const timestamp = new Date().toISOString();
        const actions = get(actionsAtom);
        set(actionsAtom, actions.map(a => a.id === id ? { ...a, lastUsed: timestamp } : a));
        saveActionLastUsed(id, timestamp);
    },
);

// ---------------------------------------------------------------------------
// Derived: action context (Zotero state + manually attached items)
// ---------------------------------------------------------------------------

/**
 * Attached items a /command still in the input (or waiting to be inserted)
 * added. A command the user deleted leaves its record behind, so only the
 * commands still staged count.
 */
const commandItemKeysAtom = atom<ReadonlySet<string>>((get) => {
    const staged = get(stagedCommandAttachmentsAtom);
    const actionIds = new Set([
        ...get(currentMessagePillsAtom).map(pill => pill.actionId),
        ...get(pendingPillInsertsAtom).map(insert => insert.descriptor.actionId),
    ]);
    return new Set([...actionIds].flatMap(id => staged[id]?.items ?? []));
});

export const actionContextAtom = atom<ActionContext>((get) => {
    const zotero = get(zoteroContextAtom);
    const commandItemKeys = get(commandItemKeysAtom);
    const searchableLibraryIds = get(searchableLibraryIdsAtom);
    // Recompute once attached items load their data, so labels derived from
    // this context replace their placeholders.
    get(messageItemDataRevisionAtom);

    // Actions stage their target for a run, so the context an action is chosen
    // from must contain only items Beaver can actually use.
    const selectedItems = zotero.selectedItems.filter(
        (item: Zotero.Item) => searchableLibraryIds.includes(item.libraryID),
    );

    // Collection targets (collections, saved searches, special views) are
    // filtered on the same principle, so a label never promises rows the run
    // will not touch.
    const { libraryView } = zotero;
    const selectedCollections = libraryView.selectedCollections.filter(
        (collection) => searchableLibraryIds.includes(collection.libraryId),
    );
    const selectedViews = libraryView.selectedViews.filter(
        (view) => searchableLibraryIds.includes(view.libraryId),
    );
    const droppedRows = libraryView.selectedCollections.length - selectedCollections.length
        + libraryView.selectedViews.length - selectedViews.length;
    const selectedLibraryIds = libraryView.selectedLibraryIds.filter(
        (libraryId) => searchableLibraryIds.includes(libraryId),
    );

    const itemsChanged = selectedItems.length !== zotero.selectedItems.length;
    const libraryViewChanged = droppedRows > 0
        || selectedLibraryIds.length !== libraryView.selectedLibraryIds.length;

    if (!itemsChanged && !libraryViewChanged) {
        return { zotero, manualItems: get(currentMessageItemsAtom), commandItemKeys };
    }

    return {
        zotero: {
            ...zotero,
            selectedItems,
            // Count what was dropped out of the selection too, so the rest
            // reads as left out by the cap on items kept in context.
            selectedItemCount: zotero.selectedItemCount - (zotero.selectedItems.length - selectedItems.length),
            libraryView: libraryViewChanged
                ? {
                    ...libraryView,
                    selectedCollections,
                    selectedViews,
                    selectedLibraryIds,
                    selectedRowCount: libraryView.selectedRowCount - droppedRows,
                }
                : libraryView,
        },
        manualItems: get(currentMessageItemsAtom),
        commandItemKeys,
    };
});

// ---------------------------------------------------------------------------
// Derived: the actions that apply right now, grouped by what they act on
// ---------------------------------------------------------------------------

export const actionGroupsAtom = atom<ActionGroup[]>((get) =>
    computeActionGroups(get(actionsAtom), get(actionContextAtom)));

/** Whether the homepage shows the actions for the current selection under the
 *  message box. On unless turned off in Preferences › Actions. */
export const showActionsTrayAtom = atom(
    (get) => {
        get(preferencesRevisionAtom);
        return getPref('showActionsTray') !== false;
    },
    (_get, _set, show: boolean) => {
        setPref('showActionsTray', show);
    },
);

/** Ids of the actions on the homepage buttons, in order: the user's list from
 *  Preferences › Actions, or the default set. */
export const homeActionIdsAtom = atom(
    (get): string[] => {
        get(preferencesRevisionAtom);
        return parseHomeActionIds(getPref('homeActions')) ?? [...DEFAULT_HOME_ACTION_IDS];
    },
    (_get, _set, ids: string[]) => {
        setPref('homeActions', serializeHomeActionIds(ids));
    },
);

/** The actions on the homepage buttons, in order. */
export const homeActionsAtom = atom((get) => resolveHomeActions(get(homeActionIdsAtom), get(actionsAtom)));

// ---------------------------------------------------------------------------
// Bind an action to its targets the moment the user picks it.
//
// Shared by every surface that launches an action: the slash menu, the
// homepage actions tray and buttons, the library context menu, and the
// reader toolbar. Picking an action attaches the items, collections, saved searches
// or views its target type binds to, so what it will run on is visible in the
// composer and can be edited — or removed — before sending. Nothing is
// re-bound at send time.
//
// Synchronous on purpose: the pill and its attachments land in the same click,
// leaving no window in which the draft can change underneath them.
//
// Returns the descriptor of the pill to insert, or null when the action cannot
// run right now — a popup explains why and nothing is staged.
// ---------------------------------------------------------------------------

export const resolveActionForStagingAtom = atom(
    null,
    (get, set, payload: {
        actionId: string;
        targetType?: ActionTargetType;
        /** Title to show when the action definition is not available here. */
        fallbackTitle?: string;
        /** Target context to bind instead of the live Zotero state. The library
         *  context menu binds the rows the user right-clicked, which are not
         *  always what the current selection resolves to. */
        contextOverride?: TargetTypeContext;
        /** Attach the resolved targets to the composer. The message edit
         *  overlay passes false: it carries its own attachment list, which the
         *  regenerate path extends on submit. */
        attachToComposer?: boolean;
        /** Actions whose commands this one takes the place of: what they
         *  attached and this one does not bind is removed (see
         *  `attachCommandTargetsAtom`). */
        replaces?: string[];
        /** The selection was larger than what the binding kept
         *  (`ActionBinding.selectionCap`); a popup tells the user once the
         *  action is staged. */
        selectionCap?: { kept: number; total: number };
    }): SlashCommandDescriptor | null => {
        const { actionId, targetType, contextOverride, attachToComposer = true } = payload;
        const action = get(actionsAtom).find(a => a.id === actionId);

        // The action definition is not available here (it was deleted between
        // rendering the surface and clicking it). Stage the pill identity
        // anyway; the send path tells the model the definition is unavailable.
        if (!action) {
            const title = payload.fallbackTitle ?? 'action';
            set(markActionUsedAtom, actionId);
            return { commandName: toSlashToken(title), actionId, targetType, title };
        }

        const { items, collections, views, itemsExcluded, collectionsExcluded } =
            resolveTargetContext(targetType, contextOverride);

        // The target exists but sits entirely in an excluded library. Running
        // the action would give the model a target type with nothing behind it,
        // so fail the same way an explicitly referenced excluded item does.
        if (itemsExcluded || collectionsExcluded) {
            set(addPopupMessageAtom, {
                type: 'error',
                title: 'Action skipped',
                text: itemsExcluded
                    ? 'This action targets an item in a library you excluded from Beaver. You can change excluded libraries in Beaver Preferences.'
                    : 'This action targets a collection in a library you excluded from Beaver. You can change excluded libraries in Beaver Preferences.',
                expire: true,
                duration: 5000,
            });
            return null;
        }

        // Items Beaver cannot use are left out; the action is skipped only
        // when nothing is left.
        const validationResults = get(itemValidationResultsAtom);
        const rejectionReason = (item: Zotero.Item) => {
            const validation = validationResults.get(`${item.libraryID}-${item.key}`);
            return isRejectedItemValidation(item, validation) ? validation?.reason || 'It failed validation.' : null;
        };
        const rejected = items.filter(item => rejectionReason(item) !== null);
        if (rejected.length > 0 && rejected.length === items.length) {
            set(addPopupMessageAtom, {
                type: 'error',
                title: 'Action skipped',
                text: rejectionReason(rejected[0]) ?? 'One or more items failed validation.',
                expire: true,
                duration: 4000,
            });
            return null;
        }
        const usableItems = rejected.length > 0 ? items.filter(item => !rejected.includes(item)) : items;
        if (rejected.length > 0) {
            const more = rejected.length > 1 ? ` (and ${rejected.length - 1} more)` : '';
            set(addPopupMessageAtom, {
                type: 'warning',
                title: rejected.length === 1 ? '1 item left out' : `${rejected.length} items left out`,
                text: `${rejectionReason(rejected[0])}${more}`,
                expire: true,
                duration: 6000,
            });
        }

        if (attachToComposer) {
            set(attachCommandTargetsAtom, {
                actionId: action.id,
                items: usableItems,
                collections,
                views,
                // Bound without a target type, the action runs on items the
                // input already carries: nothing is attached, but they stay.
                using: targetType ? undefined : contextOverride?.items,
                replaces: payload.replaces,
            });
        }

        if (payload.selectionCap) {
            // What is attached once the items Beaver cannot use are left out.
            const kept = Math.min(payload.selectionCap.kept, usableItems.length);
            const { total } = payload.selectionCap;
            const collectionTip = action.targets.includes('collection')
                ? ' To cover all of them, put them in a collection and run it on the collection.'
                : '';
            set(addPopupMessageAtom, {
                type: 'info',
                title: `Only ${kept} of ${total.toLocaleString()} selected items attached`,
                text: `${action.shortTitle ?? action.title} runs on at most ${kept} of the ${total.toLocaleString()} selected items.${collectionTip}`,
                expire: true,
                duration: 8000,
            });
        }

        set(markActionUsedAtom, action.id);
        return {
            commandName: getActionCommand(action),
            actionId: action.id,
            targetType,
            title: action.title,
            argumentHint: action.argumentHint,
        };
    },
);

// ---------------------------------------------------------------------------
// Stage an action as a /command pill in the chat input.
//
// Used by the surfaces that do not own an editor handle (homepage actions tray
// and buttons, library context menu, reader toolbar): the pill is handed to
// InputArea via `pendingPillInsertsAtom`, which inserts it. The user submits
// the message themselves. The slash menu owns its editor, so it calls
// `resolveActionForStagingAtom` and inserts the pill itself.
// ---------------------------------------------------------------------------

export const stageActionPillAtom = atom(
    null,
    (get, set, payload: {
        actionId: string;
        targetType?: ActionTargetType;
        fallbackTitle?: string;
        contextOverride?: TargetTypeContext;
        /** Window whose editor should receive the pill (where the user acted). */
        targetWindow?: Window;
        /** Text to put right after the pill, replacing whatever follows it.
         *  When the editor already holds a pill for this action, no second pill
         *  is inserted: only the text after the existing one is replaced. */
        argumentText?: string;
        /** Actions whose pills this one replaces (see `PendingPillInsert`). */
        replaceActionIds?: string[];
        /** Take the place of every /command in the chat input, keeping the text
         *  the user wrote around them, and of those still waiting to be
         *  inserted, which are dropped. What they attached and this one does
         *  not bind is removed. */
        replaceStaged?: boolean;
        fromHome?: boolean;
        /** The selection was larger than what the binding kept (see `ActionBinding`). */
        selectionCap?: { kept: number; total: number };
    }): boolean => {
        const queued = get(pendingPillInsertsAtom);
        const swapActionIds = payload.replaceStaged
            ? [...new Set([
                ...get(currentMessagePillsAtom).map(pill => pill.actionId),
                ...queued.map(insert => insert.descriptor.actionId),
            ])]
            : [];
        const descriptor = set(resolveActionForStagingAtom, {
            actionId: payload.actionId,
            targetType: payload.targetType,
            fallbackTitle: payload.fallbackTitle,
            contextOverride: payload.contextOverride,
            replaces: swapActionIds,
            selectionCap: payload.selectionCap,
        });
        if (!descriptor) return false;
        // Queue rather than replace: an editor claims a pill on a timer, so one
        // staged moments ago may still be waiting, and dropping it would lose an
        // action the user launched whose targets are already attached.
        set(pendingPillInsertsAtom, [
            // Commands still queued that this pick takes the place of never
            // reach the editor.
            ...(payload.replaceStaged ? [] : queued),
            {
                descriptor: payload.fromHome ? { ...descriptor, fromHome: true } : descriptor,
                targetWindow: payload.targetWindow,
                argumentText: payload.argumentText,
                replaceActionIds: payload.replaceActionIds,
                ...(swapActionIds.length > 0 ? { swapActionIds } : {}),
            },
        ]);
        return true;
    },
);

// ---------------------------------------------------------------------------
// Build the structured wire actions for the /command pills in a message.
//
// Shared by the compose send path (sendComposedMessageAtom) and the message
// edit overlay (buildEditedPromptActionsAtom). Only the action's prompt text is
// resolved here: an action binds its targets when the user picks it, so the
// message runs on exactly what is attached to it, including anything the user
// added or removed since.
//
// `bindTargets` resolves the target context as well. The edit overlay passes
// it: its pills have no composer to attach to, so the targets of a pill added
// during the edit are resolved when the edit is submitted.
//
// When `persistedActions` is provided (editing a sent message), pills that
// were rebuilt from those wire actions (descriptor `persisted` flag) reuse
// their persisted entry verbatim instead of re-resolving: the original
// attachments still ride on the prompt, and the regenerated message keeps the
// meaning it had when sent (including pills whose action definition has since
// been deleted). Pills inserted during the edit never carry the flag, so a
// removed-and-reinserted /command resolves fresh like any new pill.
//
// Returns null when a pill's action cannot run right now (empty item variable,
// rejected item, collection action with nothing to act on) — a popup has been
// shown and the send must be aborted.
// ---------------------------------------------------------------------------

interface ResolvedPillActions {
    actions: PromptAction[];
    items: Zotero.Item[];
    collections: CollectionReference[];
    views: ViewAttachment[];
}

export const resolvePillsToPromptActionsAtom = atom(
    null,
    async (
        get,
        set,
        payload: {
            pills: SlashCommandDescriptor[];
            persistedActions?: PromptAction[];
            bindTargets?: boolean;
            /** The message already carries a collection, saved search or
             *  built-in view for a collection action to run on. */
            hasCollectionTarget?: boolean;
            /** The message already carries items (papers, files or notes). */
            hasItemTarget?: boolean;
        },
    ): Promise<ResolvedPillActions | null> => {
        const { pills, persistedActions, bindTargets, hasCollectionTarget, hasItemTarget } = payload;
        const actions = get(actionsAtom);
        const validationResults = get(itemValidationResultsAtom);
        const searchableLibraryIds = get(searchableLibraryIdsAtom);

        const accumulatedItems: Zotero.Item[] = [];
        const accumulatedCollections: CollectionReference[] = [];
        const accumulatedViews: ViewAttachment[] = [];
        const seenItemKeys = new Set<string>();
        const seenCollectionKeys = new Set<string>();
        const seenViewKeys = new Set<string>();
        // One entry per distinct command. Insertion-time collision handling
        // keeps tokens unique per distinct action, so first-wins dedup here
        // only collapses repeated pills of the same action.
        const promptActions: PromptAction[] = [];
        const seenCommands = new Set<string>();

        for (const pill of pills) {
            if (seenCommands.has(pill.commandName)) continue;
            seenCommands.add(pill.commandName);

            const persisted = pill.persisted
                ? persistedActions?.find(a => a.command === pill.commandName)
                : undefined;
            if (persisted) {
                promptActions.push(persisted);
                continue;
            }

            const action = actions.find(a => a.id === pill.actionId);
            if (!action) {
                // Action deleted since the pill was inserted — send the pill
                // identity without a prompt; the backend tells the model the
                // definition is unavailable.
                promptActions.push({
                    command: pill.commandName,
                    action_id: pill.actionId,
                    title: pill.title,
                    prompt: null,
                    target_type: pill.targetType,
                });
                continue;
            }

            const { text: resolvedText, items, collections, views, emptyItemVariables, targetContextExcluded } =
                await resolvePromptVariables(action.text, bindTargets ? pill.targetType : undefined);

            // The action is bound to a target that exists but sits entirely in
            // an excluded library. Sending it would give the model a target
            // type with nothing attached, so fail the same way an explicitly
            // referenced excluded item does.
            if (targetContextExcluded) {
                set(addPopupMessageAtom, {
                    type: 'error',
                    title: 'Action skipped',
                    text: 'This action targets an item in a library you excluded from Beaver. You can change excluded libraries in Beaver Preferences.',
                    expire: true,
                    duration: 5000,
                });
                return null;
            }

            if (emptyItemVariables.length > 0) {
                const hint = EMPTY_VARIABLE_HINTS[emptyItemVariables[0]] ?? 'No items found for this prompt.';
                set(addPopupMessageAtom, {
                    type: 'warning',
                    title: 'Action skipped',
                    text: hint,
                    expire: true,
                    duration: 4000,
                });
                return null;
            }

            // The user can change what is attached after picking the action,
            // so its target is picked again from what the message carries.
            const targetType = sendTargetType(pill.targetType, action.targets, {
                collection: hasCollectionTarget || collections.length > 0 || views.length > 0,
                items: hasItemTarget || items.length > 0,
            });
            if (targetType === null) {
                set(addPopupMessageAtom, {
                    type: 'warning',
                    title: 'Action skipped',
                    text: `Nothing to run /${pill.commandName} on. Attach ${neededTargetsText(action.targets)}, then send again.`,
                    expire: true,
                    duration: 5000,
                });
                return null;
            }

            const rejectedReasons: string[] = [];
            for (const item of items) {
                const key = `${item.libraryID}-${item.key}`;
                // Enforce library exclusion directly
                if (!searchableLibraryIds.includes(item.libraryID)) {
                    set(addPopupMessageAtom, {
                        type: 'error',
                        title: 'Action skipped',
                        text: 'This action references an item in a library you excluded from Beaver. You can change excluded libraries in Beaver Preferences.',
                        expire: true,
                        duration: 5000,
                    });
                    return null;
                }
                const cached = validationResults.get(key);
                if (isRejectedItemValidation(item, cached)) {
                    rejectedReasons.push(cached?.reason || 'It failed validation.');
                    continue;
                }
                if (!seenItemKeys.has(key)) {
                    seenItemKeys.add(key);
                    accumulatedItems.push(item);
                }
            }
            // Items Beaver cannot use are left out; the action is skipped only
            // when the items it resolved to are all left out.
            if (rejectedReasons.length > 0) {
                const allLeftOut = rejectedReasons.length === items.length;
                const more = rejectedReasons.length > 1 ? ` (and ${rejectedReasons.length - 1} more)` : '';
                set(addPopupMessageAtom, allLeftOut
                    ? { type: 'error', title: 'Action skipped', text: rejectedReasons[0], expire: true, duration: 4000 }
                    : {
                        type: 'warning',
                        title: rejectedReasons.length === 1 ? '1 item left out' : `${rejectedReasons.length} items left out`,
                        text: `${rejectedReasons[0]}${more}`,
                        expire: true,
                        duration: 6000,
                    });
                if (allLeftOut) return null;
            }

            for (const collection of collections) {
                // A collection-bound action carries no items, so the per-item
                // check above never sees it — gate each collection's library here.
                if (!searchableLibraryIds.includes(collection.library_id)) {
                    set(addPopupMessageAtom, {
                        type: 'error',
                        title: 'Action skipped',
                        text: 'This action targets a collection in a library you excluded from Beaver. You can change excluded libraries in Beaver Preferences.',
                        expire: true,
                        duration: 5000,
                    });
                    return null;
                }
                const key = collectionReferenceKey(collection);
                if (!seenCollectionKeys.has(key)) {
                    seenCollectionKeys.add(key);
                    accumulatedCollections.push(collection);
                }
            }

            // Views are resolved from searchable libraries only, so they need
            // no exclusion check of their own.
            for (const view of views) {
                const key = messageAttachmentKey(view);
                if (!seenViewKeys.has(key)) {
                    seenViewKeys.add(key);
                    accumulatedViews.push(view);
                }
            }

            promptActions.push({
                command: pill.commandName,
                action_id: pill.actionId,
                // Prefer the pill's title snapshot: if the action was renamed
                // between staging and send, the metadata must still describe
                // the visible /token.
                title: pill.title ?? action.title,
                prompt: resolvedText,
                target_type: targetType,
                category: action.category,
                description: action.description,
            });
        }

        return {
            actions: promptActions,
            items: accumulatedItems,
            collections: accumulatedCollections,
            views: accumulatedViews,
        };
    },
);

// ---------------------------------------------------------------------------
// Send a composed message that contains one or more /command pills.
//
// The pill tokens stay verbatim in the message content and travel as
// structured `actions` entries on the prompt; the backend appends a definition
// block telling the model what each /command means.
//
// An action's targets were attached when the user picked it, so nothing is
// attached here — what the user is left with is what gets sent. The exception
// is a prompt carrying {{variables}}: those resolve on the way out, and the
// items they name are merged in as they always have been.
// ---------------------------------------------------------------------------

export const sendComposedMessageAtom = atom(
    null,
    async (
        get,
        set,
        payload: {
            baseText: string;
            pills: SlashCommandDescriptor[];
            hasUserText?: boolean;
            /** The message is the message box's text (`captureSend`). */
            fromComposer?: boolean;
        },
    ): Promise<boolean> => {
        // Read while the feature task's setup card is still open: sending
        // resets the chat input, which ends it.
        const setupTask = get(activeFeatureTaskAtom);
        const { baseText, pills } = payload;
        // Bound to the chat the message was typed in, as any send is.
        const ticket = captureSend(get, baseText.trim(), payload.fromComposer);
        return sendFromTicket(get, set, ticket, async () => {
            // Resolved at once, from the context the user sent the message in.
            // Only targets the send path keeps count: a library excluded since
            // the action was picked is dropped from the message.
            const { searchableLibraryIds, readerAttachment, externalFiles, items, validationResults } = ticket.inputs;
            const readerForSetup = !!readerAttachment && searchableLibraryIds.includes(readerAttachment.libraryID)
                && !!setupTask && getFeatureCreditTask(setupTask)?.attach === 'pdf';
            const resolved = await set(resolvePillsToPromptActionsAtom, {
                pills,
                hasCollectionTarget: [...ticket.inputs.collections, ...ticket.inputs.views]
                    .some(target => isTargetInLibraries(target, searchableLibraryIds)),
                hasItemTarget: readerForSetup || externalFiles.length > 0 || items.some(item =>
                    searchableLibraryIds.includes(item.libraryID)
                    && !isRejectedItemValidation(item, validationResults.get(`${item.libraryID}-${item.key}`))),
            });
            if (!resolved) return;
            assertSendGoesOn(ticket);
            const { actions: promptActions, items: variableItems, collections: variableCollections } = resolved;

            // The items and collections the actions' variables name go with
            // the message, not into the message box: a refused message leaves
            // the box as it was.
            const existingKeys = new Set(ticket.inputs.items.map(i => `${i.libraryID}-${i.key}`));
            const newItems = variableItems.filter(i => !existingKeys.has(`${i.libraryID}-${i.key}`));
            if (newItems.length > 0) ticket.inputs.items = [...ticket.inputs.items, ...newItems];
            if (variableCollections.length > 0) {
                const existing = new Set(ticket.inputs.collections.map(collectionReferenceKey));
                const added = variableCollections.filter(collection => !existing.has(collectionReferenceKey(collection)));
                if (added.length > 0) ticket.inputs.collections = [...ticket.inputs.collections, ...added];
            }

            if (!(await parkResumeForMessage(ticket))) return;
            const home = pills.find(pill => pill.fromHome && promptActions.some(action => action.action_id === pill.actionId));
            const featureTask = featureTaskForMessage(setupTask, promptActions);
            await set(sendWSMessageAtom, baseText.trim(), {
                actions: promptActions,
                hasUserText: payload.hasUserText,
                ...(home ? { origin: { kind: 'home_action' as const, action_id: home.actionId } } : {}),
                ...(featureTask ? { featureTask } : {}),
                ticket,
            });
        });
    },
);

// ---------------------------------------------------------------------------
// Build the wire `actions` (and any attachments they pull in) for an edited
// message about to be regenerated.
//
// Pills that survive from the original message reuse their persisted wire
// entry (see resolvePillsToPromptActionsAtom); pills added during the edit
// resolve like a fresh compose, and the items/collections their action pulls
// in are converted to message attachments here (deduped against the ones
// already on the message).
//
// Unlike the composer, this overlay has nowhere to attach a pill's targets
// when it is inserted, so it binds them on submit.
//
// Returns null when the edit cannot be submitted (a popup has been shown).
// ---------------------------------------------------------------------------

export const buildEditedPromptActionsAtom = atom(
    null,
    async (
        get,
        set,
        payload: {
            pills: SlashCommandDescriptor[];
            persistedActions?: PromptAction[];
            existingAttachments?: MessageAttachment[];
        },
    ): Promise<{ actions?: PromptAction[]; addedAttachments: MessageAttachment[] } | null> => {
        const { pills, persistedActions, existingAttachments } = payload;
        if (pills.length === 0) return { actions: undefined, addedAttachments: [] };
        const searchableLibraryIds = get(searchableLibraryIdsAtom);

        const resolved = await set(resolvePillsToPromptActionsAtom, {
            pills,
            persistedActions,
            bindTargets: true,
            // History from another device can carry that device's library_id,
            // so resolve the portable library_ref first.
            hasCollectionTarget: (existingAttachments ?? []).some(a =>
                (a.type === 'collection' || isViewAttachment(a)) && isTargetInLibraries(a, searchableLibraryIds)),
            hasItemTarget: (existingAttachments ?? []).some(a => a.type === 'external_file'
                || ((a.type === 'item' || a.type === 'source' || a.type === 'note') && isTargetInLibraries(a, searchableLibraryIds))),
        });
        if (!resolved) return null;

        const addedAttachments: MessageAttachment[] = [];
        const existingKeys = new Set((existingAttachments ?? []).map(messageAttachmentKey));

        if (resolved.items.length > 0) {
            // toMessageAttachment reads fields/creators, which lazy loading
            // may not have populated yet.
            const regularItems = resolved.items.filter(i => i.isRegularItem());
            if (regularItems.length > 0) {
                await Zotero.Items.loadDataTypes(regularItems, ['itemData', 'creators']);
            }
            const attachmentItems = resolved.items.filter(i => i.isAttachment());
            if (attachmentItems.length > 0) {
                await Zotero.Items.loadDataTypes(attachmentItems, ['itemData']);
                const parents = attachmentItems
                    .map(i => i.parentItem)
                    .filter((p): p is Zotero.Item => !!p);
                if (parents.length > 0) {
                    await Zotero.Items.loadDataTypes(parents, ['itemData', 'creators']);
                }
            }
            const noteItems = resolved.items.filter(i => i.isNote());
            await Promise.all(noteItems.map(i => i.loadDataType('note')));

            const labelsFor = createPrintedPageLookup();
            for (const item of resolved.items) {
                let attachment: MessageAttachment | null;
                try {
                    attachment = await toValidatedMessageAttachment(item, labelsFor);
                } catch (error) {
                    set(addPopupMessageAtom, {
                        type: 'error',
                        title: 'Unable to submit edit',
                        text: `${error instanceof Error ? error.message : String(error)} Restore access to the source or remove the action, then try again. Your edit has been kept.`,
                        expire: false,
                    });
                    return null;
                }
                if (!attachment) continue;
                const aliases = messageAttachmentLookupKeys(attachment);
                if (aliases.some(key => existingKeys.has(key))) continue;
                existingKeys.add(messageAttachmentKey(attachment));
                addedAttachments.push(attachment);
            }
        }

        // Add each resolved collection the message doesn't already carry, so
        // widening the selection still reaches the regenerated action. Keyed
        // against the existing *collection* attachments only: collection and
        // item keys are separate Zotero namespaces, so the shared item key set
        // above could otherwise mask a collection that merely shares a key.
        const existingCollectionKeys = new Set(
            (existingAttachments ?? [])
                .filter(a => a.type === 'collection')
                .flatMap(a => messageAttachmentLookupKeys(a)),
        );
        for (const collection of resolved.collections) {
            const attachment: MessageAttachment = {
                type: 'collection',
                library_id: collection.library_id,
                zotero_key: collection.zotero_key,
                library_ref: collection.library_ref,
                name: collection.name,
                parent_key: collection.parent_key,
            };
            const aliases = messageAttachmentLookupKeys(attachment);
            if (aliases.some(key => existingCollectionKeys.has(key))) continue;
            aliases.forEach(key => existingCollectionKeys.add(key));
            addedAttachments.push(attachment);
        }

        // Saved searches and built-in views, keyed against the existing view
        // attachments for the same reason.
        const existingViewKeys = new Set(
            (existingAttachments ?? []).filter(isViewAttachment).flatMap(a => messageAttachmentIdentityKeys(a)),
        );
        for (const view of resolved.views) {
            const aliases = messageAttachmentIdentityKeys(view);
            if (aliases.some(key => existingViewKeys.has(key))) continue;
            aliases.forEach(key => existingViewKeys.add(key));
            addedAttachments.push(view);
        }

        return {
            actions: resolved.actions.length > 0 ? resolved.actions : undefined,
            addedAttachments,
        };
    },
);
