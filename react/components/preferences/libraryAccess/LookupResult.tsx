import React, { useId, useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import {
    AlertCircleIcon,
    HelpCircleIcon,
    Icon,
    InformationCircleIcon,
    LibraryIcon,
    SecurityWarningIcon,
    Spinner,
} from '@beaver/agent-ui/icons';
import type { LibraryInstitutionMatch, LookupFailure } from '../../../../src/services/pdfRecovery/library/lookup';
import { samlPublisherNames } from '../../../../src/services/pdfRecovery/library/saml';
import { parseSamlLink } from '../../../../src/services/pdfRecovery/library/link';
import { SERVICES, hasNewHosts, type FoundLibrary, type LookupView, type SignInChoice } from './lookupView';
import { ExternalLink } from '../components/SettingsElements';

/** A lookup, from the user's request to its answer. */
export type LookupState =
    | { state: 'idle' }
    /** `slow`: the answer is taking a while, so the lookup is searching the web. */
    | { state: 'searching'; label: string; slow: boolean }
    | { state: 'done'; label: string; view: LookupView }
    | { state: 'failed'; failure: LookupFailure; institution: string; country: string | null };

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

const HELP = {
    openathens: 'OpenAthens uses your university account to reach publishers through your library.',
    ezproxy: 'EZproxy opens articles through your library’s website.',
    saml: `Direct sign-in uses your university account at some publishers, including ${samlPublisherNames().slice(0, 3).join(', ')}.`,
};

function choiceDetail(choice: SignInChoice, { choices, name }: FoundLibrary): string {
    // Some libraries have two link formats at one host, or two accounts
    // whose sign-in starts on the same host.
    const sameHost = choices.some((other) => other !== choice && other.service === choice.service && other.place === choice.place);
    if (choice.service === 'ezproxy' && sameHost) return choice.prefix;
    if (choice.service !== 'saml') return choice.place;
    const provider = choice.name !== choice.place && choice.name !== name ? choice.name : null;
    const entity = sameHost ? parseSamlLink(choice.prefix)?.entityId : null;
    return [provider && `via ${provider}`, choice.place, entity].filter(Boolean).join(' · ');
}

const SignInHelp: React.FC<{ choices: SignInChoice[] }> = ({ choices }) => {
    const services = [...new Set(choices.map((choice) => choice.service))];
    const help = services.map((service) => HELP[service]);
    return (
        <Tooltip openOnFocus stayOpenOnAnchorClick horizontalAlign="end" width="250px" content={
            <span className="display-flex flex-col gap-2">{help.map((text) => <span key={text}>{text}</span>)}</span>
        }>
            <button type="button" className="library-access-help" aria-label={`About connection methods. ${help.join(' ')}`}>
                <Icon icon={HelpCircleIcon} />
            </button>
        </Tooltip>
    );
};

function signInInstructions(choice: SignInChoice): string {
    if (choice.evidence) return 'If you’re unsure, ask your library before you connect.';
    if (!choice.verified) return "Beaver couldn't check this link automatically. Check the address before signing in.";
    if (choice.service === 'saml') return 'Works only with publishers that accept your university’s sign-in, so some PDFs may be missing.';
    if (choice.service === 'ezproxy') return 'Check the library address before signing in.';
    return 'Sign in through your library.';
}

const FoundResult: React.FC<Omit<LookupResultProps, 'lookup' | 'onChoose'> & { view: FoundLibrary }> = ({
    view, disabled, savedPrefix, savedName, current, previous, connected, failed, onConnect, onCancel,
}) => {
    const group = useId();
    const [picked, setPicked] = useState<SignInChoice | null>(null);
    const [confirmed, setConfirmed] = useState<SignInChoice | null>(null);
    const { choices } = view;
    const several = choices.length > 1;
    const updated = current && savedPrefix && hasNewHosts(current, savedPrefix);
    if (!several && current && !updated) {
        return <div className="font-color-secondary text-sm" role="status">No other methods found for {view.name}.</div>;
    }
    // Keep the current method selected until the user chooses a replacement.
    // After a failed switch, offer the last working method first.
    const first = !failed && current ? current
        : previous && previous !== current && choices.includes(previous) ? previous
        : choices.find((choice) => choice !== current) ?? choices[0];
    const recommended = connected ? choices[0] : first;
    const chosen = picked && choices.includes(picked) ? picked : first;
    const unchanged = chosen === current && !updated;
    const evidence = unchanged ? null : chosen.evidence;
    const blocked = unchanged || (evidence !== null && confirmed !== chosen);
    const showInstitution = !savedName || !!onCancel;
    const subtitle = several ? 'Choose how to connect'
        : `${savedName && !updated ? 'Alternative · ' : ''}${SERVICES[chosen.service]} · ${choiceDetail(chosen, view)}${updated ? ' (updated)' : ''}`;
    const connect = () => {
        if (disabled || blocked) return;
        const multipleProviders = chosen.service === 'saml' && view.choices.filter((choice) => choice.service === 'saml').length > 1;
        onConnect(chosen.prefix, multipleProviders ? chosen.name : view.name);
    };

    return (
        <div className={savedName ? 'library-access-alternatives' : 'library-access-found'}>
            <div className="library-access-found-row">
                {showInstitution && <div className="library-access-badge"><Icon icon={LibraryIcon} /></div>}
                <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                    {(showInstitution || view.name !== savedName) && <span className="font-color-primary text-base font-medium">{view.name}</span>}
                    <span className="font-color-secondary text-sm">
                        {subtitle}{view.country && (showInstitution || view.name !== savedName) && ` · ${view.country}`}
                    </span>
                </div>
                <SignInHelp choices={choices} />
            </div>
            {several && (
                <div className="library-access-options" role="radiogroup" aria-label="Connection method">
                    {choices.map((choice) => (
                        <label key={choice.prefix} className="library-access-option">
                            <input
                                type="radio"
                                name={group}
                                checked={chosen === choice}
                                disabled={disabled}
                                onChange={() => { setPicked(choice); setConfirmed(null); }}
                            />
                            <span className="library-access-option-title flex-1 min-w-0">
                                <span className="font-color-primary text-base">{SERVICES[choice.service]}</span>
                                <span className="font-color-secondary text-sm">{choiceDetail(choice, view)}</span>
                                {choice === current && (
                                    <span className={connected || updated ? 'library-access-recommended text-sm' : 'font-color-secondary text-sm'}>
                                        {updated ? 'Updated' : connected ? 'Current' : failed ? 'Last tried' : 'Saved'}
                                    </span>
                                )}
                                {choice === recommended && choice !== current && (choice === previous || (choice.verified && !choice.evidence)) && (
                                    <span className="library-access-recommended text-sm">
                                        {choice === previous ? 'Previously connected' : 'Recommended'}
                                    </span>
                                )}
                                {choice.evidence && (choice !== current || updated) && <span className="font-color-orange text-sm">Check website first</span>}
                            </span>
                        </label>
                    ))}
                </div>
            )}
            {evidence && (
                <div className="library-access-warning text-sm" role="note">
                    <Icon icon={SecurityWarningIcon} className="font-color-orange" />
                    <div className="library-access-warning-body">
                        <span className="font-color-primary">
                            Beaver found this {SERVICES[chosen.service]} link for {chosen.place} on{' '}
                            <ExternalLink href={evidence.page} title={evidence.page} className="font-medium">
                                {evidence.site}
                            </ExternalLink>
                            . Beaver couldn’t verify that this site belongs to {view.name}. If it doesn’t, the sign-in
                            page could be fake and steal your library password.
                        </span>
                        <label className="library-access-confirm font-color-primary">
                            <input
                                type="checkbox"
                                checked={confirmed === chosen}
                                disabled={disabled}
                                onChange={(event) => setConfirmed(event.target.checked ? chosen : null)}
                            />
                            <span>{evidence.site} is my library's website</span>
                        </label>
                    </div>
                </div>
            )}
            <div className="library-access-found-row library-access-submit">
                <div className="font-color-secondary text-sm" role="status">
                    {disabled ? (showInstitution && 'Continue in the library window.') : (
                        <>
                            {!unchanged && (!connected || !chosen.verified) && <div>{signInInstructions(chosen)}</div>}
                            {savedName && <div>Switching replaces your saved method on all computers even if sign-in fails.</div>}
                            {unchanged && !connected && 'Cancel to sign in with your saved method.'}
                        </>
                    )}
                </div>
                <div className="library-access-actions">
                    {onCancel && <Button variant="ghost-secondary" onClick={onCancel}>Cancel</Button>}
                    <Button variant="solid" onClick={connect} disabled={disabled || blocked}>
                        {savedName ? 'Switch' : 'Connect'}
                    </Button>
                </div>
            </div>
        </div>
    );
};

/**
 * A recognised institution without a library link Beaver can use. The user
 * may reach journals through its VPN instead, or have a link of their own.
 */
const NoLinkFound: React.FC<{ name: string; country: string | null }> = ({
    name, country,
}) => (
    <div className="library-access-found" role="status">
        <div className="library-access-found-row">
            <div className="library-access-badge"><Icon icon={LibraryIcon} /></div>
            <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                <div className="font-color-primary text-base font-medium">{name}</div>
                {country && <div className="font-color-secondary text-sm truncate">{country}</div>}
            </div>
        </div>
        <div className="library-access-found-note text-sm">
            <span className="font-color-primary text-base">Beaver can't connect to this library directly.</span>
            <span className="font-color-secondary">
                If you have an off-campus link or use a university VPN, choose an option below.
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
    savedPrefix?: string;
    savedName?: string | null;
    current?: SignInChoice;
    previous?: SignInChoice;
    onCancel?(): void;
    connected?: boolean;
    failed?: boolean;
    /** A sign-in or another change is running: Connect waits. */
    disabled: boolean;
    onConnect(prefix: string, name: string): void;
    onChoose(option: LibraryInstitutionMatch): void;
}

/** What a lookup found, or why it found nothing. */
const LookupResult: React.FC<LookupResultProps> = ({ lookup, onChoose, ...props }) => {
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
            return <FoundResult view={view} {...props} />;
        case 'choose':
            return <ChooseInstitution label={lookup.label} options={view.options} onChoose={onChoose} />;
        case 'not_found':
            if (props.savedName) {
                return <div className="font-color-secondary text-sm" role="status">No other methods found for {lookup.label}.</div>;
            }
            // A recognised institution was searched for and has no link Beaver can use.
            if (view.name) return <NoLinkFound name={view.name} country={view.country} />;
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
