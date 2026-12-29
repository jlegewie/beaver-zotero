import React, { useEffect, useMemo } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { collectTableArtifacts } from '@beaver/agent-core/run-state/tableResults';
import { getHost } from '@beaver/agent-ui/host';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import type { PendingFeatureCredit } from '../../atoms/featureCreditRuns';
import { ArrowRightIcon, CancelIcon, CheckmarkCircleSolidIcon, DownloadIcon, Icon } from '../icons/icons';
import { featureCreditEntriesAtom, featureCreditRewardsAtom, openFeatureCreditTasksAtom } from '../../atoms/featureCredits';
import { currentMessageContentAtom, currentReaderAttachmentAtom } from '../../atoms/messageComposition';
import { selectedTableTabItemID } from '../../../src/ui/tableTabContextPane';
import { getContextWindow } from '../../runtime/windowRuntime';
import { newThreadAtom } from '../../atoms/threads';
import { getFeatureCreditTask, type FeatureTaskDefinition } from '../../constants/featureCreditTasks';
import { actionsAtom, homeActionsAtom, importActionAtom } from '../../atoms/actions';
import { SMALL_LIBRARY_THRESHOLD } from '../../atoms/zoteroContext';
import { openPreferencesWindow } from '../../ui/openPreferencesWindow';
import { addPapersOffer, createdHighlights, rewardRunOutcome, withRequest } from '../../utils/featureCredits';
import { hasNoCredits } from '@beaver/agent-core/run-state/tableFillCopy';
import { useCreditBalance } from '../tables/card/TableCardCost';
import { useTableReceiptState } from '../../host/zotero/components/reviewChanges/useTableReceiptState';
import { eventManager } from '../../events/eventManager';
import { getCurrentReader } from '../../utils/readerUtils';
import { resolveLibraryRef } from '../../../src/utils/libraryIdentity';
import { parseItemReference } from '@beaver/agent-core/identity/libraryRef';
import { agentActionsForRunsAtom } from '../../agents/agentActions';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { AgentRun } from '@beaver/agent-core/agents/types';

/** Whether the answer's last `create_note` is now in the library. */
function noteInLibrary(actions: readonly AgentAction[]): boolean {
    for (let index = actions.length - 1; index >= 0; index--) {
        const action = actions[index];
        if (action.action_type === 'create_note') return action.status === 'applied';
    }
    return false;
}

type AddPapers = NonNullable<FeatureTaskDefinition['completion']['addPapers']>;

/**
 * The offer to add more papers to the table the answer made, while it still
 * has the papers the task capped it at. Its link puts the request in the chat
 * input, where the user can change it before sending; the follow-up's fill
 * card shows the cost. With no credits to spend, it opens Plan & Usage.
 * It takes the place of `otherwise` (the line on running the action again):
 * finishing this table is the next step, not starting another.
 */
const AddPapersLine: React.FC<{ addPapers: AddPapers; tableKey: string; otherwise: React.ReactNode }> = ({
    addPapers,
    tableKey,
    otherwise,
}) => {
    const { live } = useTableReceiptState(tableKey);
    const balance = useCreditBalance();
    const setMessageContent = useSetAtom(currentMessageContentAtom);
    const liveRows = live?.status === 'available' ? live.rows : null;
    const offer = addPapersOffer(addPapers, liveRows, hasNoCredits(balance));
    if (!offer) return <>{otherwise}</>;

    const onClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        if (offer.action === 'credits') {
            openPreferencesWindow('billing');
            return;
        }
        const request = { text: addPapers.prompt, handled: false };
        eventManager.dispatch('composeRequest', request);
        // A card or question in place of the chat input leaves the draft
        // alone; the input shows it once it returns.
        if (!request.handled) setMessageContent((content) => withRequest(content, addPapers.prompt));
    };

    return (
        <p className="feature-credits-text">
            {offer.text}{' '}
            <a href="#" className="feature-credits-link" onClick={onClick}>
                {offer.label}
            </a>
        </p>
    );
};

/** Runs whose highlights were shown: once per run, whenever its card mounts. */
const shownHighlightRuns = new Set<string>();

/**
 * The custom action each run's card created, so a later click edits it again
 * instead of adding another copy, also after the card mounts again.
 */
const createdActionIds = new Map<string, string>();

interface Props {
    data: PendingFeatureCredit;
    /** The answer's run chain: a continuation may write the note. */
    runs: readonly AgentRun[];
    onDismiss: () => void;
}

/**
 * The card under a run that earned feature credits, once the run
 * ends. Onboarding shows just the reward. Home tasks show the reward; one tip on what to do with
 * the answer or what else the skill can do (ending in one link: a starter
 * action of the user's own, or the docs; or, pointing at what the run made,
 * the table to open or the export of the note's card); how to run the action
 * again, by its home screen button (for a first table the task capped, an
 * offer to add the rest instead); and a way back to the home screen to try
 * another task (or what is left once none can be tried now). An answer that
 * failed or was stopped gets a line saying the credits stay instead of the
 * tip. What Beaver did is in the chat above. Home cards stay until closed.
 *
 * Highlights the run added to the PDF the user has open are scrolled into
 * view, since they are often pages away.
 */
const FeatureCreditCompletionContent: React.FC<Props> = ({ data, runs, onDismiss }) => {
    const definition = getFeatureCreditTask(data.key);
    const entries = useAtomValue(featureCreditEntriesAtom) ?? [];
    const openTasks = useAtomValue(openFeatureCreditTasksAtom);
    const rewards = useAtomValue(featureCreditRewardsAtom);
    const homeActions = useAtomValue(homeActionsAtom);
    const newThread = useSetAtom(newThreadAtom);
    const actions = useAtomValue(actionsAtom);
    const importAction = useSetAtom(importActionAtom);
    const actionsByRun = useAtomValue(useMemo(() => agentActionsForRunsAtom(runs.map((run) => run.id)), [runs]));
    const runActions = useMemo(() => actionsByRun.flat(), [actionsByRun]);
    const tableArtifact = useMemo(
        () => (definition?.completion.tableTip ? collectTableArtifacts(runs)[0] ?? null : null),
        [definition, runs],
    );
    const tableKey = tableArtifact?.record.reference.key ?? null;
    // No link to the table while its tab is the selected one. The tab context
    // changes on every tab switch, which re-renders this card. The key is a
    // portable item reference.
    useAtomValue(currentReaderAttachmentAtom);
    const tableRef = tableKey ? parseItemReference(tableKey) : null;
    const tableLibraryId = tableRef ? resolveLibraryRef(tableRef) : null;
    const selectedTableId = selectedTableTabItemID(getContextWindow());
    const tableOpen = !!tableRef && !!tableLibraryId && selectedTableId !== null
        && selectedTableId === Zotero.Items.getIDFromLibraryAndKey(tableLibraryId, tableRef.zotero_key);

    const highlights = useMemo(() => (definition?.attach === 'pdf' ? createdHighlights(runActions) : []), [definition, runActions]);
    useEffect(() => {
        if (highlights.length === 0 || shownHighlightRuns.has(data.runId)) return;
        shownHighlightRuns.add(data.runId);
        // Only in the reader tab the user is looking at, and through that
        // reader itself: never open or switch a tab for it. Read from the tab,
        // since the chat input lets go of its current file while a run is
        // under way.
        const reader = getCurrentReader();
        if (!reader) return;
        // The first highlight in that PDF: the run may have annotated others too.
        const first = highlights.find(({ library_id, zotero_key }) => {
            const annotation = Zotero.Items.getByLibraryAndKey(library_id, zotero_key);
            return !!annotation && annotation.parentItemID === reader.itemID;
        });
        if (first) void Promise.resolve(reader.navigate({ annotationID: first.zotero_key })).catch(() => {});
    }, [highlights, data.runId]);

    if (!definition) return null;

    const outcome = rewardRunOutcome(runs[runs.length - 1]);
    // The launcher already offers its next steps above the composer.
    const earnedOn = runs.find(run => run.id === data.runId);
    if (earnedOn?.user_prompt?.origin?.kind === 'where_to_start') {
        return (
            <div className="display-flex items-center gap-2 text-sm">
                <Icon icon={CheckmarkCircleSolidIcon} className="font-color-green" aria-hidden="true" />
                <span>{outcome
                    ? `You keep your ${data.credits} credits for trying ${definition.label}.`
                    : `You earned ${data.credits} credits for trying ${definition.label}.`}</span>
            </div>
        );
    }

    // The tasks left. This one counts as done even before the profile
    // refresh says so. Trying another needs the home screen's badges.
    const others = openTasks.filter((task) => task.definition.key !== data.key);
    const openCount = rewards.size > 0 ? others.filter((task) => !task.locked).length : 0;
    const lockedCount = others.filter((task) => task.locked).length;
    const done = entries.filter((entry) => entry.task.completed_at || entry.definition.key === data.key);
    const allDone = entries.length > 0 && done.length === entries.length;

    const { docsUrl, tip, reuse, customAction, noteTip, tableTip, addPapers } = definition.completion;
    // Only for a table the answer made: an edited one was not capped by it.
    const answerRows = tableArtifact?.created ? tableArtifact.record.summary.rows ?? null : null;
    // Updates when the user creates a proposed note.
    const showNoteTip = !!noteTip && noteInLibrary(runActions);
    // The answer ended without finishing: its tips may point at nothing.
    const onHomeScreen = homeActions.some((action) => action.id === definition.actionId);
    const reuseText = reuse.replace(
        '{action}',
        onHomeScreen ? `click ${definition.label} on the home screen` : `pick “${definition.title}” from the / menu`,
    );
    const reuseLine = <p className="feature-credits-text">{reuseText}</p>;

    const openTable = (event: React.MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        if (!tableKey) return;
        const origin = event.currentTarget.ownerDocument?.defaultView ?? null;
        // The host tells the user when the table cannot be opened.
        void getHost().navigation?.openTable?.(tableKey, origin)?.catch(() => {});
    };

    const createCustomAction = () => {
        if (!customAction) return;
        const created = createdActionIds.get(data.runId);
        let actionId = created && actions.some((action) => action.id === created) ? created : null;
        if (!actionId) {
            // The import path mints the id and a free /command.
            actionId = importAction({ id: '', ...customAction.template }).action.id;
            createdActionIds.set(data.runId, actionId);
        }
        openPreferencesWindow('actions', undefined, actionId);
    };

    // A new chat opens on the home screen, where the buttons with a reward
    // are the tasks left: the user picks the next one there. This card stays
    // under its answer for when the user comes back.
    const tryAnother = (event: React.MouseEvent<HTMLButtonElement>) => {
        void newThread({ window: event.currentTarget.ownerDocument?.defaultView ?? undefined });
    };

    return (
        <div className="feature-credits-card feature-credits-completion">
            <div className="feature-credits-header">
                <Icon icon={CheckmarkCircleSolidIcon} className="font-color-green" />
                <h2 className="feature-credits-completion-title">You earned {data.credits} free credits</h2>
                <IconButton icon={CancelIcon} variant="ghost-secondary" ariaLabel="Close" onClick={onDismiss} />
            </div>

            <div className="feature-credits-completion-body">
                {outcome ? (
                    <p className="feature-credits-text">
                        {outcome === 'stopped'
                            ? 'You stopped this answer, but you keep the credits.'
                            : 'This answer didn’t finish, but you keep the credits.'}
                    </p>
                ) : showNoteTip ? (
                    <p className="feature-credits-text">
                        {noteTip}{' '}
                        <Icon icon={DownloadIcon} className="feature-credits-inline-icon font-color-secondary" role="img" aria-label="Export" />.
                    </p>
                ) : tableTip && tableKey ? (
                    <p className="feature-credits-text">
                        {tableTip.text}
                        {!tableOpen && (
                            <>
                                {' '}
                                <a href="#" className="feature-credits-link" onClick={openTable}>
                                    {tableTip.label}
                                </a>
                            </>
                        )}
                    </p>
                ) : (
                    <p className="feature-credits-text">
                        {tip}{' '}
                        {customAction ? (
                            <a
                                href="#"
                                className="feature-credits-link"
                                onClick={(event) => {
                                    event.preventDefault();
                                    createCustomAction();
                                }}
                            >
                                {customAction.label}
                            </a>
                        ) : (
                            <a
                                href={docsUrl}
                                className="feature-credits-link"
                                onClick={(event) => {
                                    event.preventDefault();
                                    Zotero.launchURL(docsUrl);
                                }}
                            >
                                Learn&nbsp;more
                            </a>
                        )}
                    </p>
                )}

                {!outcome && addPapers && tableKey && answerRows === addPapers.rows ? (
                    <AddPapersLine addPapers={addPapers} tableKey={tableKey} otherwise={reuseLine} />
                ) : (
                    reuseLine
                )}

                {openCount > 0 ? (
                    <button type="button" className="feature-credits-next" onClick={tryAnother}>
                        <span>See {openCount === 1 ? '1 more reward' : `${openCount} more rewards`} on the home screen</span>
                        <Icon icon={ArrowRightIcon} className="font-color-secondary" />
                    </button>
                ) : lockedCount > 0 ? (
                    <p className="feature-credits-text font-color-secondary">
                        {lockedCount} more {lockedCount === 1 ? 'action earns' : 'actions earn'} free credits once your library has {SMALL_LIBRARY_THRESHOLD} items.
                    </p>
                ) : allDone ? (
                    <p className="feature-credits-text font-color-secondary">
                        All done: you earned {done.reduce((sum, entry) => sum + entry.task.credits, 0)} free credits.
                    </p>
                ) : null}
            </div>
        </div>
    );
};

export default FeatureCreditCompletionContent;
