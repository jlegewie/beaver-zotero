import React, { useEffect, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { ArrowLeftIcon, Icon, Spinner, TickIcon } from '../icons/icons';
import {
    endFeatureTaskSetupAtom,
    featureCreditEntriesAtom,
    featureTaskAttachedPapersAtom,
    featureTaskSetupStepsAtom,
    leaveFeatureTaskAtom,
    lookUpOcrPreparedPdfsAtom,
    startFeatureTaskAtom,
} from '../../atoms/featureCredits';
import FeatureCreditBadge from './FeatureCreditBadge';
import { activeFeatureTaskAtom, featureTaskSwitchedModelAtom } from '../../atoms/featureCreditRuns';
import { selectBeaverModelAtom } from '../../atoms/models';
import { currentMessagePillsAtom, pendingPillInsertsAtom } from '../../atoms/messageComposition';
import { searchableLibraryIdsAtom } from '../../atoms/profile';
import { examplesForLibrary, getFeatureCreditTask, type FeatureTaskDefinition, type FeatureTaskExample, type LibraryShape } from '../../constants/featureCreditTasks';
import type { SetupStep, StepStatus } from '../../utils/featureCredits';
import { readLibraryShape } from '../../utils/libraryShape';

/** A check, a spinner, or the step's number; a lone step has no number. */
const StepMarker: React.FC<{ status: StepStatus; number: number | null }> = ({ status, number }) => (
    <span className={`feature-credits-step-marker is-${status}`} aria-hidden="true">
        {status === 'done' ? <Icon icon={TickIcon} className="scale-11" />
            : status === 'checking' ? <Spinner size={12} />
            : number}
    </span>
);

/**
 * The setup card, the same for every task: numbered steps (the model when a
 * task needs it, the PDF for a task that works on one, what Beaver should do)
 * that turn into checks as they are done, then one line on the reward. The
 * first open required step is accented; required steps hold Send (see
 * `featureTaskSendBlockAtom`), and the prompt step says so under its examples,
 * since Send's tooltip does not show on a disabled button.
 */
const SetupView: React.FC<{ definition: FeatureTaskDefinition; credits: number; onBack: () => void }> = ({ definition, credits, onBack }) => {
    const steps = useAtomValue(featureTaskSetupStepsAtom);
    const startTask = useSetAtom(startFeatureTaskAtom);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const selectBeaverModel = useSetAtom(selectBeaverModelAtom);
    const switchedModel = useAtomValue(featureTaskSwitchedModelAtom);
    const [shape, setShape] = useState<LibraryShape | null>(null);
    const needsShape = definition.examples.some((example) => example.when);

    useEffect(() => {
        if (!needsShape) return;
        let cancelled = false;
        void readLibraryShape(searchableLibraryIds).then((value) => {
            if (!cancelled) setShape(value);
        });
        return () => {
            cancelled = true;
        };
    }, [needsShape, searchableLibraryIds]);

    // A scan reads like any other PDF but cannot be highlighted: the PDF step
    // needs to know where each attached PDF's text comes from.
    const worksOnPdf = definition.attach === 'pdf';
    const papers = useAtomValue(featureTaskAttachedPapersAtom);
    const lookUpOcrPreparedPdfs = useSetAtom(lookUpOcrPreparedPdfsAtom);
    useEffect(() => {
        if (worksOnPdf) void lookUpOcrPreparedPdfs();
    }, [worksOnPdf, papers, lookUpOcrPreparedPdfs]);

    if (!steps) return null;
    const examples = examplesForLibrary(definition, shape);

    const applyExample = (example: FeatureTaskExample, event: React.MouseEvent<HTMLElement>) => {
        event.preventDefault();
        startTask({
            key: definition.key,
            targetWindow: event.currentTarget.ownerDocument.defaultView ?? undefined,
            argumentText: example.text,
        });
    };

    const stepBody = (step: SetupStep) => {
        if (step.key === 'model') {
            return (
                <>
                    {step.text}{' '}
                    <a href="#" className="feature-credits-link" onClick={(event) => { event.preventDefault(); selectBeaverModel(); }}>
                        Switch to it
                    </a>
                </>
            );
        }
        if (step.key === 'source' || step.hideExamples || examples.length === 0) return step.text;
        return (
            <>
                {step.text}
                <ul className="feature-credits-examples" aria-label="Examples">
                    {examples.map((example) => (
                        <li key={example.text}>
                            <button
                                type="button"
                                className="feature-credits-example"
                                onClick={(event) => applyExample(example, event)}
                            >
                                {example.text}
                            </button>
                        </li>
                    ))}
                </ul>
            </>
        );
    };

    return (
        <>
            {/* The whole header goes back, not just its arrow. */}
            <h2 className="feature-credits-back-heading">
                <button type="button" className="feature-credits-header feature-credits-back" onClick={onBack}>
                    <span className="feature-credits-back-icon" aria-hidden="true">
                        <Icon icon={ArrowLeftIcon} />
                    </span>
                    <span className="sr-only">Back: </span>
                    <span className="feature-credits-title">{definition.title}</span>
                </button>
            </h2>
            <ol className="feature-credits-steps">
                {steps.map((step, index) => (
                    <li key={step.key} className={`feature-credits-step is-${step.status}`}>
                        <StepMarker status={step.status} number={steps.length > 1 ? index + 1 : null} />
                        <div className="feature-credits-step-body">
                            <h3 className="feature-credits-step-title">
                                {step.status === 'done' && <span className="sr-only">Done: </span>}
                                {step.title}
                                {!step.requiredHint && <span className="feature-credits-step-optional"> (optional)</span>}
                            </h3>
                            <div className="feature-credits-step-text">{stepBody(step)}</div>
                            {step.key === 'prompt' && step.requiredHint && step.status !== 'done' && (
                                <p className="feature-credits-step-hold">{step.requiredHint}, then send.</p>
                            )}
                        </div>
                    </li>
                ))}
            </ol>
            <p className="feature-credits-reward">
                <FeatureCreditBadge credits={credits} hidden />
                <span>
                    Send to earn {credits} free credits.
                    {switchedModel && ' This try runs on the Beaver model.'}
                    {definition.footnote && <> {definition.footnote}</>}
                </span>
            </p>
        </>
    );
};

/**
 * The open task's setup card, in a tray under the chat input on the home
 * screen. A home screen button with a reward stages the task's action and
 * opens it (see `startFeatureTaskAtom`); the setup ends when the user goes
 * back, removes the /command from the chat input, or sends. Renders nothing
 * without an open setup.
 */
const FeatureCreditsCard: React.FC = () => {
    const entries = useAtomValue(featureCreditEntriesAtom);
    const activeKey = useAtomValue(activeFeatureTaskAtom);
    const endSetup = useSetAtom(endFeatureTaskSetupAtom);
    const leaveTask = useSetAtom(leaveFeatureTaskAtom);
    const pills = useAtomValue(currentMessagePillsAtom);
    const pendingPills = useAtomValue(pendingPillInsertsAtom);

    const activeEntry = activeKey ? entries?.find((entry) => entry.definition.key === activeKey) : undefined;
    const activeDefinition = activeKey ? getFeatureCreditTask(activeKey) : undefined;

    // The setup follows its /command: once the pill has been in the chat
    // input, removing it ends the setup.
    const pillSeenRef = useRef(false);
    const actionId = activeDefinition?.actionId;
    const hasPill = !!actionId && pills.some((pill) => pill.actionId === actionId);
    const pillPending = !!actionId && pendingPills.some((pending) => pending.descriptor.actionId === actionId);
    useEffect(() => {
        if (!actionId) {
            pillSeenRef.current = false;
            return;
        }
        if (hasPill) pillSeenRef.current = true;
        else if (pillSeenRef.current && !pillPending) {
            pillSeenRef.current = false;
            endSetup();
        }
    }, [actionId, hasPill, pillPending, endSetup]);

    // A task that was completed (or is unknown) while its setup was open
    // closes it.
    useEffect(() => {
        if (activeKey && (!activeEntry || activeEntry.task.completed_at)) endSetup();
    }, [activeKey, activeEntry, endSetup]);

    if (!activeEntry || !activeDefinition || activeEntry.task.completed_at) return null;
    return (
        <section className="home-tray feature-credits-home" aria-label={`${activeDefinition.title}: how to start`}>
            <SetupView definition={activeDefinition} credits={activeEntry.task.credits} onBack={leaveTask} />
        </section>
    );
};

export default FeatureCreditsCard;
