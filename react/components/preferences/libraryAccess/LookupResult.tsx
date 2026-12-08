import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import {
    AlertCircleIcon,
    CheckmarkCircleIcon,
    Icon,
    InformationCircleIcon,
    LibraryIcon,
    Spinner,
} from '@beaver/agent-ui/icons';
import type { LibraryInstitutionMatch, LookupFailure } from '../../../../src/services/pdfRecovery/library/lookup';
import { LIBRARY_SERVICE_NAMES } from '../../../../src/services/pdfRecovery/library/link';
import type { InstitutionView, LookupView } from './lookupView';

/** A lookup, from the user's request to its answer. */
export type LookupState =
    | { state: 'idle' }
    /** `slow`: the answer is taking a while, so the lookup is searching the web. */
    | { state: 'searching'; label: string; slow: boolean }
    | { state: 'done'; label: string; view: LookupView }
    | { state: 'failed'; failure: LookupFailure };

const FAILURE_TEXT: Record<LookupFailure, string> = {
    rate_limited: 'Too many lookups for now. Try again in a few minutes, or set up your library manually.',
    timed_out: 'The lookup took too long. Try again.',
    offline: 'Couldn\'t reach Beaver. Check your connection and try again.',
    unavailable: 'The lookup isn\'t available right now. Try again later, or set up your library manually.',
};

function place(name: string, country: string | null): string {
    return country ? `${name}, ${country}` : name;
}

const Notice: React.FC<{ icon: React.ComponentType<React.SVGProps<SVGSVGElement>>; tone?: 'neutral' | 'error'; children: React.ReactNode }> = ({
    icon, tone = 'neutral', children,
}) => (
    <div className="library-access-notice" role={tone === 'error' ? 'alert' : 'status'}>
        <Icon icon={icon} className={tone === 'error' ? 'font-color-red' : 'font-color-tertiary'} />
        <div className="display-flex flex-col gap-05 min-w-0">{children}</div>
    </div>
);

/** A library found for the institution, ready to connect. */
const FoundLibrary: React.FC<{
    view: Extract<InstitutionView, { kind: 'found' }>;
    disabled: boolean;
    onConnect(view: Extract<InstitutionView, { kind: 'found' }>): void;
}> = ({ view, disabled, onConnect }) => (
    <div className="library-access-found">
        <div className="library-access-found-row">
            <div className="library-access-badge"><Icon icon={LibraryIcon} /></div>
            <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                <div className="font-color-primary text-base font-medium truncate">{view.name}</div>
                <div className="font-color-secondary text-sm truncate" title={view.place}>
                    {LIBRARY_SERVICE_NAMES[view.service]} · {view.place}
                    {view.country ? ` · ${view.country}` : ''}
                </div>
            </div>
            <Button variant="solid" onClick={() => onConnect(view)} disabled={disabled}>Connect</Button>
        </div>
        <div className="library-access-found-note text-sm">
            {view.verified ? (
                <span className="display-flex flex-row items-center gap-1 font-color-secondary">
                    <Icon icon={CheckmarkCircleIcon} className="font-color-green" />
                    Library link found and checked.
                </span>
            ) : (
                <span className="font-color-secondary">
                    Library link found, but it couldn't be checked automatically.
                </span>
            )}
            {view.service === 'ezproxy' ? (
                // The proxy's address came from the library's web pages: the user checks it before signing in there.
                <span className="font-color-tertiary">
                    Connect opens your library's sign-in at <span className="font-color-secondary">{view.place}</span>.
                    Check that this is your library's address before you sign in.
                </span>
            ) : (
                <span className="font-color-tertiary">
                    Connect opens a window where you sign in once with your university account.
                </span>
            )}
        </div>
    </div>
);

const ChooseInstitution: React.FC<{ label: string; options: LibraryInstitutionMatch[]; onChoose(option: LibraryInstitutionMatch): void }> = ({
    label, options, onChoose,
}) => (
    <div className="display-flex flex-col gap-2">
        <div className="font-color-secondary text-sm">“{label}” could mean more than one institution. Which one is yours?</div>
        <div className="library-access-choices">
            {options.map((option) => (
                <button
                    key={`${option.institution_name}|${option.country ?? ''}`}
                    type="button"
                    className="library-access-choice"
                    onClick={() => onChoose(option)}
                >
                    <span className="library-access-suggestion-name">{option.institution_name}</span>
                    {option.country && <span className="library-access-suggestion-detail">{option.country}</span>}
                </button>
            ))}
        </div>
    </div>
);

interface LookupResultProps {
    lookup: LookupState;
    /** A sign-in or another change is running: Connect waits. */
    disabled: boolean;
    onConnect(view: Extract<InstitutionView, { kind: 'found' }>): void;
    onChoose(option: LibraryInstitutionMatch): void;
}

/** What a lookup found, or why it found nothing. */
const LookupResult: React.FC<LookupResultProps> = ({ lookup, disabled, onConnect, onChoose }) => {
    if (lookup.state === 'idle') return null;
    if (lookup.state === 'searching') {
        return (
            <div className="library-access-notice" role="status">
                <Spinner size={14} />
                <div className="display-flex flex-col gap-05 min-w-0">
                    <span className="font-color-secondary text-sm">Looking up {lookup.label}…</span>
                    {lookup.slow && (
                        <span className="font-color-tertiary text-sm">
                            Searching the library's website. This can take up to a minute.
                        </span>
                    )}
                </div>
            </div>
        );
    }
    if (lookup.state === 'failed') {
        return (
            <Notice icon={AlertCircleIcon} tone="error">
                <span className="font-color-secondary text-sm">{FAILURE_TEXT[lookup.failure]}</span>
            </Notice>
        );
    }
    const view = lookup.view;
    switch (view.kind) {
        case 'found':
            return <FoundLibrary view={view} disabled={disabled} onConnect={onConnect} />;
        case 'choose':
            return <ChooseInstitution label={lookup.label} options={view.options} onChoose={onChoose} />;
        case 'not_found':
            // A recognised institution was searched for and has no link Beaver can use.
            if (view.name) {
                return (
                    <Notice icon={InformationCircleIcon}>
                        <span className="font-color-primary text-sm">
                            Beaver couldn't find an OpenAthens or EZproxy link for {place(view.name, view.country)}.
                        </span>
                        <span className="font-color-secondary text-sm">
                            Many universities use a VPN or a publisher's own institutional login instead, which Beaver
                            can't use yet. If you have an OpenAthens or EZproxy link, you can set it up manually below.
                        </span>
                    </Notice>
                );
            }
            return (
                <Notice icon={InformationCircleIcon}>
                    <span className="font-color-primary text-sm">No library link found for “{lookup.label}”.</span>
                    <span className="font-color-secondary text-sm">
                        Check the spelling or try the full name. You can also set it up manually with your library's
                        off-campus link.
                    </span>
                </Notice>
            );
    }
};

export default LookupResult;
