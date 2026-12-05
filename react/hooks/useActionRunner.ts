import { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { isStreamingAtom } from '@beaver/agent-core/run-state/atoms';
import { isWSChatPendingAtom } from '../atoms/agentRunAtoms';
import { Action } from '@beaver/agent-core/types/actions';
import { stageActionPillAtom } from '../atoms/actions';
import { allowActionStartAtom } from '../atoms/plusToolsGate';
import type { ActionBinding } from '../utils/actionVisibility';

/**
 * Shared handler for running an action from a homepage surface (the actions
 * tray and the action buttons).
 *
 * Selecting an action stages a /command pill in the chat input and attaches
 * what the binding resolves to; the user adds any extra context and submits
 * themselves. The action's prompt is resolved at send time. With
 * `replaceStaged` (the tray and the buttons), a pick takes the place of
 * any /command already in the input, keeping the text the user wrote, since
 * picking again there means "this one instead". An action built on Plus Tools
 * the next message would not get is not staged; a popup says why. `isBusy` is
 * true while a run is streaming or pending.
 */
export function useActionRunner({ replaceStaged = false }: { replaceStaged?: boolean } = {}) {
    const isStreaming = useAtomValue(isStreamingAtom);
    const isPending = useAtomValue(isWSChatPendingAtom);
    const stageActionPill = useSetAtom(stageActionPillAtom);
    const allowActionStart = useSetAtom(allowActionStartAtom);

    const isBusy = isPending || isStreaming;

    // `sourceWindow` identifies the surface the user clicked in (main-window
    // sidebar vs separate Beaver window) so the pill lands in that editor.
    const runAction = useCallback((action: Action, binding: ActionBinding, sourceWindow?: Window | null) => {
        if (isBusy || action.text.length === 0) return;
        if (!allowActionStart(action)) return;
        stageActionPill({
            actionId: action.id,
            targetType: binding.targetType,
            contextOverride: binding.items ? { items: binding.items, collections: [] } : undefined,
            targetWindow: sourceWindow ?? undefined,
            replaceStaged,
            releases: binding.releases,
            selectionCap: binding.selectionCap,
        });
    }, [allowActionStart, isBusy, replaceStaged, stageActionPill]);

    return { runAction, isBusy };
}
