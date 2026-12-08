import React from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { isRunActive, type AgentRun } from '@beaver/agent-core/agents/types';
import { dismissEarnedFeatureCreditAtom, earnedFeatureCreditsAtom } from '../../atoms/featureCreditRuns';
import { serverThreadBlockedAtom } from '../../../src/services/agentRuns/threadAdmission';
import FeatureCreditCompletionContent from './FeatureCreditCompletionContent';

/**
 * The reward card under an answer that earned a feature task's credits, once
 * none of its runs is active and the server has settled the chat (a reloaded
 * history can show a run as ended while the server still runs it), until the
 * user closes it. `runs` is the answer's run chain: a continued answer shows
 * the card under its last run.
 */
const FeatureCreditRunCard: React.FC<{ runs: readonly AgentRun[] }> = ({ runs }) => {
    const earned = useAtomValue(earnedFeatureCreditsAtom);
    const dismiss = useSetAtom(dismissEarnedFeatureCreditAtom);
    const serverBusy = useAtomValue(serverThreadBlockedAtom);
    const grant = earned.size > 0 ? runs.map((run) => earned.get(run.id)).find(Boolean) : undefined;
    if (!grant || serverBusy || runs.some(isRunActive)) return null;
    return (
        <div className="px-4">
            <FeatureCreditCompletionContent data={grant} runs={runs} onDismiss={() => dismiss(grant.runId)} />
        </div>
    );
};

export default FeatureCreditRunCard;
