import React from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import { CancelIcon } from '../icons/icons';
import { featureCreditRewardsAtom, featureCreditsCardDismissedAtom } from '../../atoms/featureCredits';
import { completeCreditsFirstRunAtom } from '../../atoms/firstRun';
import { SMALL_LIBRARY_THRESHOLD } from '../../atoms/zoteroContext';
import FeatureCreditBadge from './FeatureCreditBadge';

/**
 * A small card under the home screen's action buttons: a slogan, a line that
 * explains their reward badges, and a × in its corner that hides them. Hiding
 * it hides the badges too (Plan & Usage brings them back, as the ×'s tooltip
 * says) and ends a feature-credits first run. Renders nothing while no button
 * has a reward.
 */
const FeatureCreditsCaption: React.FC = () => {
    const rewards = useAtomValue(featureCreditRewardsAtom);
    const setDismissed = useSetAtom(featureCreditsCardDismissedAtom);
    const completeCreditsFirstRun = useSetAtom(completeCreditsFirstRunAtom);
    if (rewards.size === 0) return null;

    const available = [...rewards.values()].filter((reward) => !reward.locked);
    const someLocked = available.length > 0 && available.length < rewards.size;
    // What each button earns, when they all earn the same.
    const amounts = new Set(available.map((reward) => reward.task.credits));
    const perTask = amounts.size === 1 ? [...amounts][0] : null;

    const dismiss = () => {
        setDismissed(true);
        void completeCreditsFirstRun('dismiss');
    };

    return (
        <div className="feature-credits-caption">
            <p className="feature-credits-caption-title">Get to know Beaver: earn free credits</p>
            <p className="feature-credits-caption-text">
                {available.length === 0 ? (
                    `Marked actions earn credits once your library has ${SMALL_LIBRARY_THRESHOLD} items`
                ) : (
                    <>
                        {perTask !== null ? <FeatureCreditBadge credits={perTask} /> : 'Credits'}
                        {' '}on your first try of each marked action
                        {someLocked && `. Outlined ones unlock at ${SMALL_LIBRARY_THRESHOLD} items`}
                    </>
                )}
            </p>
            <IconButton
                icon={CancelIcon}
                variant="ghost-tertiary"
                className="feature-credits-caption-dismiss"
                ariaLabel="Hide free credits"
                title="Hide free credits. Show them again in Preferences › Plan & Usage."
                onClick={dismiss}
            />
        </div>
    );
};

export default FeatureCreditsCaption;
