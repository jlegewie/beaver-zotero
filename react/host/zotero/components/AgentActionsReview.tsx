import React from 'react';
import { useAtomValue } from 'jotai';
import { AgentRun } from '@beaver/agent-core/agents/types';
import { agentActionsForRunsAtom } from '../../../agents/agentActions';
import ArtifactsList from './reviewChanges/ArtifactsList';
import ChangesCard from './reviewChanges/ChangesCard';
import { useArtifactRows, useChangesRows, useEditedNoteArtifacts } from './reviewChanges/useRunActionRows';
import { useTableArtifactRows } from './reviewChanges/useTableArtifactRows';
import { toolCallOrder } from './reviewChanges/runArtifacts';
import ImportCard from './importCard/ImportCard';
import { useImportActions } from './importCard/useImportActions';
import { usePdfRecoveryCard, useRecoveryPapers } from './pdfRecovery/usePdfRecoveryCard';

interface AgentActionsReviewProps {
    /** The one or more runs that make up a single answer. */
    runs: AgentRun[];
}

/**
 * Displays agent actions for one terminal answer: what it produced (notes and
 * tables), then every item it imports or offers to import with the PDFs those
 * still lack, then one card containing every other library change it
 * proposed, pending or settled. A continued answer spans several runs, but is
 * still one answer and therefore gets one review block.
 *
 * The three are disjoint by construction, so an answer's work is never
 * reported twice, with one exception: a note the answer edited is both a
 * deliverable (its artifact row, to open or export) and a set of changes (in
 * the changes card, to review or undo). Most answers show exactly one of them.
 */
export const AgentActionsReview: React.FC<AgentActionsReviewProps> = ({ runs }) => {
    const runIds = React.useMemo(() => runs.map((run) => run.id), [runs]);
    // Scoped to these runs: an action written elsewhere in the thread leaves
    // this answer's review block alone.
    const actionsByRun = useAtomValue(React.useMemo(() => agentActionsForRunsAtom(runIds), [runIds]));
    const changesRows = useChangesRows(runIds);
    const artifactRows = useArtifactRows(runIds);
    // The order the answer made its tool calls in, for the artifact cards.
    const order = React.useMemo(() => toolCallOrder(runs), [runs]);
    const editedNotes = useEditedNoteArtifacts(runIds, order);
    const tableRows = useTableArtifactRows(runs);
    const importActions = useImportActions(runIds);
    const lastRun = runs[runs.length - 1];
    // Keyed by the first run: a continued answer keeps its card and its PDF job.
    const cardKey = runs[0]?.id;
    const answerActions = React.useMemo(() => actionsByRun.flat(), [actionsByRun]);
    const pdfRecovery = usePdfRecoveryCard(cardKey, useRecoveryPapers(answerActions, { libraryProspects: true }));

    // Don't show during streaming
    if (!lastRun || lastRun.status === 'in_progress') {
        return null;
    }

    // Every change the answer touched gets the card, whatever their number and
    // whatever became of them: one place, one label, so "what did this do to my
    // library" is answered the same way for every run.
    const showChangesCard = changesRows.length > 0;

    // The three displays are independent: each renders whenever the answer has
    // something for it, and an answer commonly has something for only one.
    if (
        importActions.length === 0
        && !showChangesCard
        && artifactRows.length === 0
        && editedNotes.length === 0
        && tableRows.length === 0
    ) {
        return null;
    }

    return (
        <div className="px-4 display-flex flex-col gap-2">
            {/* What the answer made comes first: it is the most likely thing to be
                opened, and the answer above it has just finished describing it. */}
            <ArtifactsList rows={artifactRows} tableRows={tableRows} editedNotes={editedNotes} order={order} />
            {importActions.length > 0 && cardKey && (
                <ImportCard cardKey={cardKey} actions={importActions} pdfRecovery={pdfRecovery} />
            )}
            {showChangesCard && <ChangesCard runId={lastRun.id} rows={changesRows} />}
        </div>
    );
};

export default AgentActionsReview;
