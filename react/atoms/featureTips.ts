/**
 * Showing a feature tip: whether now is a good moment, and where it goes.
 */
import { atom } from 'jotai';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../src/utils/prefs';
import { FEATURE_TIPS, type FeatureTipId } from '../constants/featureTips';
import { panelPopupMessagesAtom, visibleFloatingPopupMessagesAtom } from './ui';
import { addPopupMessageAtom, removePopupMessageAtom } from '../utils/popupMessageUtils';
import {
    addFloatingPopupMessageAtom,
    removeFloatingPopupMessageAtom,
} from './floatingPopup';
import {
    hasSeenFeatureTip,
    isFeatureTipDeferred,
    isWithinFeatureTipGap,
    markFeatureTipShown,
    readFeatureTipState,
    writeFeatureTipState,
} from '../utils/featureTipPrefs';

export const featureTipMessageId = (tipId: FeatureTipId): string => `feature-tip:${tipId}`;

export interface ShowFeatureTipOptions {
    /** Skip the seen check and the pacing; for previews. */
    force?: boolean;
    /** Override where the tip goes; for previews. */
    inPanel?: boolean;
}

/**
 * Shows a tip if the moment is right, and records that it was shown.
 *
 * Show once, without stacking on another popup. Most tips also wait after
 * other tips, release notes and the welcome card. Immediate feedback can
 * skip that wait. Return whether the trigger can stop asking.
 */
export const showFeatureTipAtom = atom(
    null,
    (get, set, tipId: FeatureTipId, options: ShowFeatureTipOptions = {}): boolean => {
        const definition = FEATURE_TIPS[tipId];
        if (!definition) return false;

        if (!options.force) {
            const state = readFeatureTipState();
            if (hasSeenFeatureTip(state, tipId)) return false;
            if (isFeatureTipDeferred(state, tipId, Date.now())) return false;
            const otherShownAt = [getPref('versionUpdatePopupShownAt')];
            if (!definition.skipsWelcomeGap) otherShownAt.push(getPref('onboardingWelcomeShownAt'));
            if (!definition.skipsTipGap && isWithinFeatureTipGap(state, Date.now(), otherShownAt)) {
                logger(`showFeatureTipAtom: Holding "${tipId}" (another tip was shown recently)`);
                return false;
            }
            if (get(visibleFloatingPopupMessagesAtom).length > 0 || get(panelPopupMessagesAtom).length > 0) {
                logger(`showFeatureTipAtom: Holding "${tipId}" (another popup is showing)`);
                return false;
            }
            writeFeatureTipState(markFeatureTipShown(state, tipId, Date.now()));
        }

        const inPanel = options.inPanel ?? definition.inPanel;
        logger(`showFeatureTipAtom: Showing "${tipId}" ${inPanel ? 'in the panel' : 'floating'}`);
        set(inPanel ? addPopupMessageAtom : addFloatingPopupMessageAtom, {
            id: featureTipMessageId(tipId),
            type: 'feature_tip',
            tipId,
            expire: false,
            cancelable: false,
        });
        return true;
    },
);

/** Retires a tip wherever it was shown. */
export const dismissFeatureTipAtom = atom(null, (_get, set, tipId: FeatureTipId) => {
    set(removePopupMessageAtom, featureTipMessageId(tipId));
    set(removeFloatingPopupMessageAtom, featureTipMessageId(tipId));
});
