import { atom } from 'jotai';
import type { Action } from '@beaver/agent-core/types/actions';
import { plusToolsAccessAtom } from './chatAccess';
import { requestPlusToolsAtom } from './ui';
import { addPopupMessageAtom } from '../utils/popupMessageUtils';
import { actionPlusToolsReason, plusToolsFix } from '../utils/plusToolsAccess';
import { setPref } from '../../src/utils/prefs';
import { openPreferencesWindow } from '../ui/openPreferencesWindow';

/**
 * Whether an action built on Plus Tools can start now. When it cannot, a popup
 * says why and offers the fix as a button (turn on Plus Tools, or get credits).
 *
 * Every button and menu that starts an action checks this, so an action is
 * blocked the same way wherever the user picks it. A free-credit task does
 * not: its setup selects the Beaver model and the server grants its credits
 * before the run's credit check.
 */
export const allowActionStartAtom = atom(
    null,
    (get, set, action: Pick<Action, 'title' | 'shortTitle' | 'requiresPlusTools'>): boolean => {
        const access = get(plusToolsAccessAtom);
        const reason = actionPlusToolsReason(action, access);
        if (!reason) return true;
        const button = access.status === 'plus-tools-off'
            ? {
                text: 'Turn on Plus Tools',
                onClick: () => {
                    setPref('requestPlusTools', true);
                    set(requestPlusToolsAtom, true);
                },
            }
            : access.status === 'no-credits'
                ? { text: 'Get credits', onClick: () => openPreferencesWindow('billing') }
                : undefined;
        set(addPopupMessageAtom, {
            type: 'warning',
            title: `${action.shortTitle ?? action.title} needs Plus Tools`,
            // The title already says Plus Tools are needed.
            text: plusToolsFix(access) ?? 'Open Beaver and try again once it is ready.',
            button,
            expire: true,
            duration: 8000,
        });
        return false;
    },
);
