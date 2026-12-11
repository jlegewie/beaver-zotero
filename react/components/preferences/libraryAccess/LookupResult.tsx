import React, { useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import {
    AlertCircleIcon,
    CheckmarkCircleIcon,
    Icon,
    InformationCircleIcon,
    LibraryIcon,
    SecurityWarningIcon,
    Spinner,
} from '@beaver/agent-ui/icons';
import type { LibraryInstitutionMatch, LookupFailure } from '../../../../src/services/pdfRecovery/library/lookup';
import { LIBRARY_SERVICE_NAMES } from '../../../../src/services/pdfRecovery/library/link';
import { samlPublisherNames } from '../../../../src/services/pdfRecovery/library/saml';
import type { InstitutionView, LookupView } from './lookupView';
import { ExternalLink } from '../components/SettingsElements';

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

const Notice: React.FC<{ icon: React.ComponentType<React.SVGProps<SVGSVGElement>>; tone?: 'neutral' | 'error'; children: React.ReactNode }> = ({
    icon, tone = 'neutral', children,
}) => (
    <div className="library-access-notice" role={tone === 'error' ? 'alert' : 'status'}>
        <Icon icon={icon} className={tone === 'error' ? 'font-color-red' : 'font-color-tertiary'} />
        <div className="display-flex flex-col gap-05 min-w-0">{children}</div>
    </div>
);

type FoundView = Extract<InstitutionView, { kind: 'found' }>;

/** A found library's first row: its name, how it signs in, and Connect. */
const FoundRow: React.FC<{
    name: string;
    detail: string;
    title: string;
    disabled: boolean;
    connectTitle?: string;
    onConnect(): void;
}> = ({ name, detail, title, disabled, connectTitle, onConnect }) => (
    <div className="library-access-found-row">
        <div className="library-access-badge"><Icon icon={LibraryIcon} /></div>
        <div className="display-flex flex-col gap-05 flex-1 min-w-0">
            <div className="font-color-primary text-base font-medium truncate">{name}</div>
            <div className="font-color-secondary text-sm truncate" title={title}>{detail}</div>
        </div>
        <Button variant="solid" onClick={onConnect} disabled={disabled} title={connectTitle}>Connect</Button>
    </div>
);

/** The publishers a university sign-in works with, for the user: the first few by name. */
function samlPublishersText(): string {
    const names = samlPublisherNames();
    const shown = names.slice(0, 6);
    return `${shown.join(', ')} and ${names.length - shown.length} more`;
}

/**
 * A university sign-in found for the institution. With several (a hospital's,
 * a library service's), the user picks the one they use; the institution's
 * own comes first and is picked.
 */
const FoundSignIn: React.FC<{
    view: FoundView;
    disabled: boolean;
    onConnect(prefix: string, name: string): void;
}> = ({ view, disabled, onConnect }) => {
    const [picked, setPicked] = useState(0);
    const choices = view.signIns;
    const chosen = choices[Math.min(picked, choices.length - 1)];
    const several = choices.length > 1;
    return (
        <div className="library-access-found">
            <FoundRow
                name={view.name}
                detail={`${LIBRARY_SERVICE_NAMES.saml} · ${chosen.place}${view.country ? ` · ${view.country}` : ''}`}
                title={chosen.place}
                disabled={disabled}
                // With several, the library is named after the sign-in the user picked.
                onConnect={() => onConnect(chosen.prefix, several ? chosen.name : view.name)}
            />
            {several && (
                <div className="display-flex flex-col gap-1 text-sm" role="radiogroup" aria-label="Your university sign-in">
                    <span className="font-color-secondary">{view.name} has more than one sign-in. Which one do you use?</span>
                    {choices.map((choice, index) => (
                        <label key={choice.prefix} className="library-access-confirm font-color-primary">
                            <input
                                type="radio"
                                name="library-access-sign-in"
                                checked={chosen === choice}
                                disabled={disabled}
                                onChange={() => setPicked(index)}
                            />
                            <span>{choice.name} <span className="font-color-tertiary">· {choice.place}</span></span>
                        </label>
                    ))}
                </div>
            )}
            <div className="library-access-found-note text-sm">
                <span className="display-flex flex-row items-center gap-1 font-color-primary text-base">
                    <Icon icon={CheckmarkCircleIcon} className="font-color-green" />
                    University sign-in found.
                </span>
                <span className="font-color-secondary">
                    Connect opens a window where you sign in once with your university account. Beaver can use this
                    sign-in at {samlPublishersText()} publishers. Each publisher may need one click in Beaver's
                    window the first time.
                </span>
            </div>
        </div>
    );
};

/**
 * A library found for the institution, ready to connect.
 *
 * A link Beaver couldn't tie to the institution was found on a page anyone
 * could have put up, and could lead to someone else's sign-in page. Its card
 * warns, and Connect waits until the user confirms the page is their library's.
 */
const FoundLibrary: React.FC<{
    view: FoundView;
    disabled: boolean;
    onConnect(prefix: string, name: string): void;
}> = ({ view, disabled, onConnect }) => {
    // The result the user confirmed: any other result, even an equal one, asks again.
    const [confirmedView, setConfirmedView] = useState<FoundView | null>(null);
    const site = view.unconfirmedSite;
    const needsConfirmation = site !== null && confirmedView !== view;
    return (
        <div className="library-access-found">
            <FoundRow
                name={view.name}
                detail={`${LIBRARY_SERVICE_NAMES[view.service]} · ${view.place}${view.country ? ` · ${view.country}` : ''}`}
                title={view.place}
                disabled={disabled || needsConfirmation}
                connectTitle={needsConfirmation ? `First confirm that ${site} is your library's website` : undefined}
                onConnect={() => { if (!needsConfirmation) onConnect(view.prefix, view.name); }}
            />
            {site !== null ? (
                // One box holds the warning and the confirmation Connect waits for.
                // The sign-in host Connect opens is the subtitle above.
                <div className="library-access-warning text-sm" role="note">
                    <Icon icon={SecurityWarningIcon} className="font-color-orange" />
                    <div className="library-access-warning-body">
                        <span className="font-color-primary">
                            Beaver found this sign-in link on{' '}
                            {/* Opens the page that named the link, so the user can check whose site it is. */}
                            <ExternalLink href={view.unconfirmedPage ?? ''} title={view.unconfirmedPage ?? undefined} className="font-medium">
                                {site}
                            </ExternalLink>
                            {' '}but couldn't confirm that the site belongs to {view.name}. If it doesn't, the sign-in
                            page could be fake and steal your library password.
                        </span>
                        <label className="library-access-confirm font-color-primary">
                            <input
                                type="checkbox"
                                checked={confirmedView === view}
                                disabled={disabled}
                                onChange={(event) => setConfirmedView(event.target.checked ? view : null)}
                            />
                            <span>{site} is my library's website</span>
                        </label>
                    </div>
                </div>
            ) : (
                <div className="library-access-found-note text-sm">
                    {view.verified ? (
                        <span className="display-flex flex-row items-center gap-1 font-color-primary text-base">
                            <Icon icon={CheckmarkCircleIcon} className="font-color-green" />
                            Library link found and checked.
                        </span>
                    ) : (
                        <span className="font-color-primary text-base">
                            Library link found, but it couldn't be checked automatically.
                        </span>
                    )}
                    {view.service === 'ezproxy' ? (
                        // The proxy's address came from the library's web pages: the user checks it before signing in there.
                        <span className="font-color-secondary">
                            Connect opens your library's sign-in at <span className="font-color-secondary">{view.place}</span>.
                            Check that this is your library's address before you sign in.
                        </span>
                    ) : (
                        <span className="font-color-secondary">
                            Connect opens a window where you sign in once with your university account.
                        </span>
                    )}
                </div>
            )}
        </div>
    );
};

/**
 * A recognised institution without a library link Beaver can use. The user
 * may reach journals through its VPN instead, or have a link of their own.
 */
const NoLinkFound: React.FC<{ name: string; country: string | null; disabled: boolean; onUseVpn(name: string): void }> = ({
    name, country, disabled, onUseVpn,
}) => (
    <div className="library-access-found" role="status">
        <div className="library-access-found-row">
            <div className="library-access-badge"><Icon icon={LibraryIcon} /></div>
            <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                <div className="font-color-primary text-base font-medium truncate">{name}</div>
                {country && <div className="font-color-secondary text-sm truncate">{country}</div>}
            </div>
            {/* Where Connect sits on a found library: a result's action is always on the right. */}
            <Button variant="outline" onClick={() => onUseVpn(name)} disabled={disabled} className="flex-none whitespace-nowrap">
                My university uses a VPN
            </Button>
        </div>
        <div className="library-access-found-note text-sm">
            <span className="font-color-primary text-base">Beaver can't connect to this library directly.</span>
            <span className="font-color-secondary">
                If you read journals off campus through your university's VPN, Beaver can remind you to connect it when a
                PDF is missing. If your library gave you a link for off-campus access, set it up manually below.
            </span>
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
    onConnect(prefix: string, name: string): void;
    onChoose(option: LibraryInstitutionMatch): void;
    /** The user reaches their library through their university's VPN: save it under `name`. */
    onUseVpn(name: string): void;
}

/** What a lookup found, or why it found nothing. */
const LookupResult: React.FC<LookupResultProps> = ({ lookup, disabled, onConnect, onChoose, onUseVpn }) => {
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
            return view.service === 'saml'
                ? <FoundSignIn view={view} disabled={disabled} onConnect={onConnect} />
                : <FoundLibrary view={view} disabled={disabled} onConnect={onConnect} />;
        case 'choose':
            return <ChooseInstitution label={lookup.label} options={view.options} onChoose={onChoose} />;
        case 'not_found':
            // A recognised institution was searched for and has no link Beaver can use.
            if (view.name) return <NoLinkFound name={view.name} country={view.country} disabled={disabled} onUseVpn={onUseVpn} />;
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
