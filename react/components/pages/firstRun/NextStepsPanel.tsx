import React, { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { PromptOrigin } from '@beaver/agent-core/agents/types';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { currentMessageContentAtom } from '../../../atoms/messageComposition';
import { sendFirstRunFollowupAtom } from '../../../atoms/whereToStart';
import { windowNavCollapsedAtom } from '../../../atoms/windowLayout';
import { type FirstRunFollowup, getFollowupsForWhereToStart } from '../../../types/firstRunFollowups';
import { textWithTrailingNoWrap } from '../../../utils/textWithTrailingNoWrap';
import { ArrowRightIcon, Icon, CancelIcon, PlusSignIcon } from '../../icons/icons';

interface NextStepsPanelProps {
    /** Left out when only the home hint should show (see `getFirstRunGuidance`). */
    origin?: Extract<PromptOrigin, { kind: 'where_to_start' }>;
    showHomeHint: boolean;
    isWindow: boolean;
    /** The user picked a suggestion or typed a message instead. */
    onCloseFollowups: () => void;
    /** The user closed the panel, with everything in it. */
    onDismiss: () => void;
}

const HomeHint = ({ isWindow }: { isWindow: boolean }) => {
    const collapsed = useAtomValue(windowNavCollapsedAtom);
    const plus = (
        <Icon
            icon={PlusSignIcon}
            role="img"
            aria-hidden={isWindow}
            aria-label={isWindow ? undefined : 'New chat'}
            style={{ color: 'inherit', verticalAlign: '-0.14em' }}
        />
    );
    return (
        <span className="font-color-secondary text-sm">
            More tasks on the home screen:{' '}
            {isWindow ? (
                <>
                    {collapsed ? 'show the sidebar, then click' : 'in the sidebar, click'}{' '}
                    <span className="whitespace-nowrap">{plus} New chat</span>.
                </>
            ) : (
                <>click {plus} (top left).</>
            )}
        </span>
    );
};

const NextStepsPanel: React.FC<NextStepsPanelProps> = ({ origin, showHomeHint, isWindow, onCloseFollowups, onDismiss }) => {
    const sendFollowup = useSetAtom(sendFirstRunFollowupAtom);
    const followups = origin ? getFollowupsForWhereToStart(origin.action_id) : [];
    const message = useAtomValue(currentMessageContentAtom);
    const initialMessage = useRef(message);
    useEffect(() => {
        if (message && message !== initialMessage.current) onCloseFollowups();
    }, [message, onCloseFollowups]);

    const handleFollowup = async (followup: FirstRunFollowup) => {
        if (origin && await sendFollowup(origin, followup)) onCloseFollowups();
    };

    const hasActions = followups.length > 0;
    const dismissLabel = hasActions ? 'Dismiss suggestions' : 'Dismiss home screen hint';
    return (
        <div className="composer-docked-bar next-steps-panel display-flex flex-col gap-1 px-4 py-2">
            <div className="display-flex items-center justify-between gap-1">
                {hasActions
                    ? <span className="font-color-primary text-sm font-semibold">Continue in this chat</span>
                    : <HomeHint isWindow={isWindow} />}
                <Tooltip content={dismissLabel} showArrow singleLine>
                    <IconButton
                        icon={CancelIcon}
                        onClick={onDismiss}
                        ariaLabel={dismissLabel}
                        variant="ghost-secondary"
                    />
                </Tooltip>
            </div>
            {hasActions && (
                <div className="display-flex flex-col gap-1 items-start">
                    {followups.map((followup) => (
                        <Button
                            key={followup.id}
                            variant="ghost"
                            className="text-left"
                            onClick={() => void handleFollowup(followup)}
                            style={{ fontSize: '1rem', padding: '2px 0' }}
                        >
                            <span>
                                {textWithTrailingNoWrap(
                                    followup.title,
                                    <Icon icon={ArrowRightIcon} className="ml-1" style={{ transform: 'translateY(0.2em)' }} />,
                                )}
                            </span>
                        </Button>
                    ))}
                    {showHomeHint && <div className="mt-1"><HomeHint isWindow={isWindow} /></div>}
                </div>
            )}
        </div>
    );
};

export default NextStepsPanel;
