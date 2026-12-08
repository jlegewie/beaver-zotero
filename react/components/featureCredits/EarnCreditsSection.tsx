import React from 'react';
import { useAtomValue } from 'jotai';
import Button from '@beaver/agent-ui/primitives/Button';
import { SectionLabel, SettingsGroup, SettingsRow } from '../preferences/components/SettingsElements';
import { featureCreditEntriesAtom, featureCreditTotalsAtom, openFeatureCreditTasksAtom } from '../../atoms/featureCredits';
import { SMALL_LIBRARY_THRESHOLD } from '../../atoms/zoteroContext';
import { allLibrariesExcludedAtom } from '../../atoms/profile';
import { useShowFeatureCreditsCard } from '../../hooks/useShowFeatureCreditsCard';

/**
 * "Get to know Beaver" in Plan & Usage: progress on the feature-credit tasks
 * (the actions left to try, and those that wait for a bigger library) and a
 * button that shows their rewards on the chat's home screen again. Gone once
 * every task is done.
 */
const EarnCreditsSection: React.FC = () => {
    const entries = useAtomValue(featureCreditEntriesAtom);
    const totals = useAtomValue(featureCreditTotalsAtom);
    const allLibrariesExcluded = useAtomValue(allLibrariesExcludedAtom);
    const open = useAtomValue(openFeatureCreditTasksAtom);
    // Preferences shares the chat window's store: the tasks show in its chat.
    const showCard = useShowFeatureCreditsCard();

    if (!entries || totals.done >= totals.count) return null;

    const locked = open.filter((task) => task.locked).length;
    const left = open.length - locked;
    const progress = [
        totals.earned > 0
            ? `You've earned ${totals.earned} of ${totals.total} free credits.`
            : `Try Beaver's actions on the home screen and earn up to ${totals.total} free credits.`,
        totals.earned > 0 && left > 0 ? `${left} ${left === 1 ? 'action' : 'actions'} left to try.` : '',
        locked > 0 ? `${locked} more ${locked === 1 ? 'unlocks' : 'unlock'} once your library has ${SMALL_LIBRARY_THRESHOLD} items.` : '',
    ].filter(Boolean).join(' ');

    return (
        <>
            <SectionLabel>Get to know Beaver</SectionLabel>
            <SettingsGroup>
                <SettingsRow
                    title="Earn free credits"
                    description={
                        <span className="font-color-secondary">
                            {allLibrariesExcluded
                                ? 'Free credits need a library Beaver can access.'
                                : progress}
                        </span>
                    }
                    control={
                        <Button
                            variant="outline"
                            onClick={() => void showCard()}
                            disabled={allLibrariesExcluded}
                            style={{ padding: '4px 6px' }}
                        >
                            Show on home screen
                        </Button>
                    }
                />
            </SettingsGroup>
        </>
    );
};

export default EarnCreditsSection;
