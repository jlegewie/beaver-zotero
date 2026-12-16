/**
 * The one-time feature tips: what each says, how it looks, and where it goes.
 *
 * A tip is a registry entry here plus a trigger (see `useRunStatusTip`,
 * `useNoteExportTip`) that asks `showFeatureTipAtom` for it at the right
 * moment. Showing, pacing and rendering are shared — see
 * `react/atoms/featureTips.ts` and
 * `FeatureTipContent` — so a new tip is an entry, a trigger, and at most a
 * showcase of its own.
 */
import React from 'react';
import { BubbleChatQuestionIcon, GlobeIcon, IdeaIcon } from '../components/icons/icons';
import DraftIcon from '../components/icons/DraftIcon';
import RunStatusTipShowcase, { RunStatusTipActions } from '../components/ui/popup/featureTips/RunStatusTipShowcase';
import NoteExportTipShowcase from '../components/ui/popup/featureTips/NoteExportTipShowcase';
import { PreferredLanguageTipActions } from '../components/ui/popup/featureTips/PreferredLanguageTipActions';
import ChatDraftTipShowcase, { ChatDraftTipActions } from '../components/ui/popup/featureTips/ChatDraftTipShowcase';

export type FeatureTipId = 'run-status-popup' | 'note-export' | 'preferred-language' | 'chat-drafts';

export interface FeatureTipActionsProps {
    /** Retires the tip. */
    dismiss: () => void;
}

export interface FeatureTipDefinition {
    id: FeatureTipId;
    /** One line, the feature's promise. Truncates, so keep it short. */
    title: string;
    /** One or two sentences under it. */
    text: React.ReactNode;
    icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
    /**
     * Inside the sidebar, above the composer, like in-panel release notes;
     * otherwise the floating card in the main window's corner.
     */
    inPanel: boolean;
    /**
     * Not held back by the welcome card's gap: the tip answers something the
     * user just did, which is most useful in their first session.
     */
    skipsWelcomeGap?: boolean;
    /** Feedback for an action just completed, even if a previous tip was recent. */
    skipsTipGap?: boolean;
    /** A visual between the text and the buttons — a taste of the feature. */
    Showcase?: React.ComponentType;
    /** The button row. Defaults to a single "Got it". */
    Actions?: React.ComponentType<FeatureTipActionsProps>;
}

export const FEATURE_TIPS: Record<FeatureTipId, FeatureTipDefinition> = {
    'chat-drafts': {
        id: 'chat-drafts',
        title: 'Draft saved on this device',
        text: (
            <>
                Beaver saves drafts when you switch chats. Find replies in chats{' '}
                <span className="whitespace-nowrap">
                    marked <DraftIcon className="beaver-draft-tip__inline" />
                    <span className="sr-only">with a pencil</span>
                </span>{' '}
                or under <span className="font-medium whitespace-nowrap">New chat drafts</span>.
            </>
        ),
        icon: props => <IdeaIcon {...props} width={15} height={15} />,
        inPanel: true,
        skipsTipGap: true,
        Showcase: ChatDraftTipShowcase,
        Actions: ChatDraftTipActions,
    },
    'run-status-popup': {
        id: 'run-status-popup',
        title: 'Beaver keeps going when closed',
        text: 'Close the sidebar while Beaver works. A small card in the corner keeps you posted and lets you approve changes.',
        icon: BubbleChatQuestionIcon,
        inPanel: true,
        Showcase: RunStatusTipShowcase,
        Actions: RunStatusTipActions,
    },
    'note-export': {
        id: 'note-export',
        title: 'Export notes to Word, PDF and more',
        text: 'Save a note, a response or a whole chat as Word, PDF, Markdown or LaTeX, with formatted citations. In Word, they stay live Zotero citations.',
        icon: IdeaIcon,
        inPanel: true,
        Showcase: NoteExportTipShowcase,
    },
    'preferred-language': {
        id: 'preferred-language',
        title: 'Language for actions',
        text: 'Which language should Beaver use when you run an action without typing? You can change this later in Settings → Actions.',
        icon: GlobeIcon,
        inPanel: true,
        skipsWelcomeGap: true,
        Actions: PreferredLanguageTipActions,
    },
};
