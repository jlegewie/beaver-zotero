/**
 * Whether the user's next message can use Plus Tools, and if not, why.
 *
 * Plus Tools are the features that run on Beaver credits whatever model the
 * user chose: research tables, external search, batch jobs, AI ranking. A run
 * gets them on the Beaver model, or on the user's own model (API key or custom
 * model) with the Plus Tools preference on, and in both cases only while the
 * account has credits. The backend decides per run; this mirrors its rule so a
 * surface can say what is missing before the user writes a message.
 *
 * Pure: `plusToolsAccessAtom` (`react/atoms/chatAccess.ts`) gathers the inputs.
 */

import type { Action } from '@beaver/agent-core/types/actions';
import type { ChatAccessGate } from '../atoms/chatAccess';

/** Which model the chat input runs on. */
export type PlusToolsModel = 'beaver' | 'own';

export type PlusToolsAccess =
    /** The next message gets Plus Tools. */
    | { status: 'ready'; model: PlusToolsModel }
    /** No credits left. On the Beaver model nothing runs; on the user's own
     *  model the message runs without Plus Tools. `plusToolsOn` is the
     *  preference, which matters only on the user's own model. */
    | { status: 'no-credits'; model: PlusToolsModel; plusToolsOn: boolean }
    /** The user's own model with the Plus Tools preference off, and credits
     *  to spend: turning the preference on (or choosing the Beaver model) is
     *  all that is missing. */
    | { status: 'plus-tools-off'; model: 'own' }
    | { status: 'signed-out' }
    /** Signing in is being restored, the profile is loading, or the account
     *  needs a screen first (onboarding, update, downgrade notice). Beaver
     *  shows that screen when it opens. */
    | { status: 'not-ready'; gate: Exclude<ChatAccessGate, 'signed-out'> };

export interface PlusToolsAccessInput {
    /** `chatAccessGateAtom`: what stands between the user and a chat. */
    gate: ChatAccessGate | null;
    /** The chat input's model is billed to Beaver credits (`isUsingBeaverCreditsAtom`). */
    usesBeaverModel: boolean;
    /** The "Use Plus Tools with your API key" preference. */
    plusToolsPref: boolean;
    /** Spendable Beaver credits (`remainingBeaverCreditsAtom`). */
    credits: number;
}

export function getPlusToolsAccess(input: PlusToolsAccessInput): PlusToolsAccess {
    const { gate, usesBeaverModel, plusToolsPref, credits } = input;
    if (gate === 'signed-out') return { status: 'signed-out' };
    if (gate) return { status: 'not-ready', gate };

    const model: PlusToolsModel = usesBeaverModel ? 'beaver' : 'own';
    if (credits <= 0) return { status: 'no-credits', model, plusToolsOn: plusToolsPref };
    if (model === 'own' && !plusToolsPref) return { status: 'plus-tools-off', model };
    return { status: 'ready', model };
}

/**
 * What the chat input tells a user whose message carries a research table that
 * Beaver can only read: their own model with the Plus Tools preference off.
 * Filling and editing a table are Plus Tools, so the run gets `read_table`
 * alone. `switch-model-or-plus-tools` when the Beaver model or the Plus Tools
 * preference is all that is missing, `get-credits` when there are no credits
 * for either.
 */
export type TablePlusToolsNotice = { fix: 'switch-model-or-plus-tools' | 'get-credits'; tableCount: number };

export function getTablePlusToolsNotice(access: PlusToolsAccess, tableCount: number): TablePlusToolsNotice | null {
    if (tableCount === 0) return null;
    if (access.status === 'plus-tools-off') return { fix: 'switch-model-or-plus-tools', tableCount };
    if (access.status === 'no-credits' && access.model === 'own' && !access.plusToolsOn) {
        return { fix: 'get-credits', tableCount };
    }
    return null;
}

/** Why an action built on Plus Tools cannot start now, or null when it can
 *  (or does not need them). */
export function actionPlusToolsReason(action: Pick<Action, 'requiresPlusTools'>, access: PlusToolsAccess): string | null {
    if (!action.requiresPlusTools || access.status === 'ready') return null;
    const fix = plusToolsFix(access);
    return fix ? `Needs Plus Tools. ${fix}` : 'Needs Plus Tools.';
}

/** What gets a user who lacks Plus Tools to them, or null when there is
 *  nothing they can do right now. */
export function plusToolsFix(access: PlusToolsAccess): string | null {
    if (access.status === 'plus-tools-off') return 'Switch to the Beaver model or turn on Plus Tools in Settings, API Keys.';
    if (access.status === 'no-credits') return 'Plus Tools use Beaver credits, and you have none left.';
    if (access.status === 'signed-out') return 'Sign in to Beaver to use them.';
    return null;
}
