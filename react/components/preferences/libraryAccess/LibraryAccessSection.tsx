import React, { useEffect, useRef, useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { ArrowRightIcon, CheckmarkCircleIcon, Icon, LibraryIcon, Spinner } from '@beaver/agent-ui/icons';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../../../src/utils/prefs';
import { canOpenCheckWindow } from '../../../../src/services/pdfRecovery/checkWindow';
import type { LibraryKind, LibraryState, SignInOutcome } from '../../../../src/services/pdfRecovery/library/types';
import {
    lookupFailure,
    lookupLibrary,
    type InstitutionEntry,
    type InstitutionSource,
    type LibraryInstitutionMatch,
} from '../../../../src/services/pdfRecovery/library/lookup';
import { useLibraryAccess } from '../../../host/zotero/components/pdfRecovery/useLibraryAccess';
import { takeLibrarySettingsFocus } from '../../../host/zotero/components/pdfRecovery/libraryPrompt';
import { ExternalLink, SectionDescription, SectionLabel } from '../components/SettingsElements';
import InstitutionSearch from './InstitutionSearch';
import LookupResult, { type LookupState } from './LookupResult';
import ManualLinkSetup from './ManualLinkSetup';
import { lookupView, optionView } from './lookupView';
import { libraryLinkPlace } from '../../../../src/services/pdfRecovery/library/link';
import { useInstitutionSuggestions } from './useInstitutionSuggestions';

/**
 * Sign-in after Connect: running, or how it ended. `signing_in`: a sign-in this
 * section didn't start (from the import card, or from Connect before
 * preferences were reopened) is running. How a Connect ended comes from the
 * library's state, so it outlasts this section.
 */
type ConnectStatus = 'idle' | 'connecting' | 'signing_in' | SignInOutcome;

const CONNECT_TEXT: Record<Exclude<ConnectStatus, 'idle' | 'signed_in'> | 'unconfirmed_saml', string> = {
    connecting: 'Sign in if prompted in the library window. It closes when you\'re done.',
    // From the import card, the window stays open afterwards to get the PDFs.
    signing_in: 'Signing in to your library in its window.',
    return_failed: "Beaver couldn't confirm your university sign-in with the publisher. Select Connect to try again.",
    unconfirmed: 'Couldn\'t confirm sign-in with this link. Try again, or check the link with your library.',
    // A university sign-in's Connect opens Springer Nature's direct link, which didn't go to the university.
    unconfirmed_saml: 'Your university sign-in didn\'t open. Select Connect to try again, or select Remove library to look up a different sign-in.',
    not_enabled: 'OpenAthens disabled this library link. Check with your library or select Remove library to set up another link or VPN.',
    closed: 'The window closed before sign-in finished. Select Connect to try again.',
    timed_out: 'Sign-in timed out. Select Connect to try again.',
};

/** After this long, a lookup is searching the web: say it can take a while. */
const SLOW_LOOKUP_MS = 1_500;

const Attribution: React.FC<{ sources: InstitutionSource[] }> = ({ sources }) => {
    if (!sources.length) return null;
    return (
        <div className="library-access-attribution">
            Institution suggestions use data from{' '}
            {sources.map((source, index) => (
                <React.Fragment key={source.url}>
                    {index > 0 && (index === sources.length - 1 ? ' and ' : ', ')}
                    <ExternalLink href={source.url}>{source.name}</ExternalLink>
                    {' ('}
                    <ExternalLink href={source.license_url}>{source.license}</ExternalLink>
                    {')'}
                </React.Fragment>
            ))}
            .
        </div>
    );
};

/** What a library reached through the university's VPN means: nothing to connect, a reminder on the import card. */
const VPN_TEXT = "Connect your university VPN, then get PDFs from the import card in your chat. "
    + "Beaver can't connect the VPN for you or tell whether it's on.";
const RETURN_TO_CHAT = 'Return to the import card in your chat to get the missing PDFs.';

/**
 * The library that is set up: connected, saved but not signed in yet, or
 * reached through the university's VPN (`vpn`), which has nothing to connect.
 */
const SavedLibrary: React.FC<{
    name: string;
    connected: boolean;
    state: LibraryState;
    fromCard: boolean;
    kind: LibraryKind | null;
    status: ConnectStatus;
    onConnect(): void;
    onRemove(): void;
}> = ({ name, connected, state, fromCard, kind, status, onConnect, onRemove }) => {
    const prefix = String(getPref('libraryAccessLink') ?? '');
    const vpn = kind === 'vpn';
    const connecting = status === 'connecting' || status === 'signing_in';
    const active = connected && state === 'live';
    const label = vpn ? 'VPN' : connecting ? 'Signing in…' : active ? 'Connected'
        : !connected ? 'Not connected' : state === 'needs_sign_in' ? 'Sign-in required' : 'Library saved';
    const message = vpn ? VPN_TEXT
        : status === 'unconfirmed' && kind === 'saml' ? CONNECT_TEXT.unconfirmed_saml
        : status !== 'idle' && status !== 'signed_in' ? CONNECT_TEXT[status]
        : active && fromCard ? RETURN_TO_CHAT
        : connected && !active ? 'Use the import card in your chat to sign in when needed.' : null;
    return (
        <>
            <div className="library-access-saved">
                <div className="library-access-badge"><Icon icon={LibraryIcon} /></div>
                <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                    <div className="font-color-primary text-base font-medium truncate">{name}</div>
                    <div className="display-flex flex-row items-center gap-1 font-color-secondary text-sm min-w-0">
                        {active && !connecting && <Icon icon={CheckmarkCircleIcon} className="font-color-green flex-shrink-0" />}
                        <span className="truncate">
                            {/* The import card signs in again with a connected library: the sign-in shows first. */}
                            {label}
                            {prefix && !vpn ? ` · ${libraryLinkPlace(prefix)}` : ''}
                        </span>
                    </div>
                </div>
                <div className="display-flex flex-row items-center gap-2 flex-shrink-0">
                    <Button variant="ghost-secondary" onClick={onRemove} disabled={connecting}>Remove library</Button>
                    {!connected && !vpn && status !== 'not_enabled' && (
                        <Button variant="solid" onClick={onConnect} disabled={connecting}>Connect</Button>
                    )}
                </div>
            </div>
            {message && (
                <div className="library-access-saved-status display-flex flex-row items-center gap-2" role="status">
                    {connecting && <Spinner size={12} />}
                    <span className="font-color-secondary text-sm">{message}</span>
                </div>
            )}
        </>
    );
};

/**
 * Settings for getting paywalled PDFs through the user's university library.
 *
 * The user finds their institution (suggestions from the institutions list,
 * or a name of their own), and the backend looks up its library link; or
 * they paste the link themselves. Connect saves it and signs in once in a
 * window. Zotero 9 and later only. The link stays in Zotero's local
 * preferences; the institution's name leaves the computer only when the user
 * looks it up.
 *
 * Self-contained: it reads and changes the library through
 * `Zotero.Beaver.pdfRecovery.library`, so it can sit on any settings page.
 */
const LibraryAccessSection: React.FC = () => {
    const supported = canOpenCheckWindow();
    const library = useLibraryAccess();
    const saved = library.name !== null;
    const [query, setQuery] = useState('');
    const [lookup, setLookup] = useState<LookupState>({ state: 'idle' });
    const [status, setStatus] = useState<ConnectStatus>('idle');
    const [setup, setSetup] = useState<'link' | 'vpn' | null>(null);
    const [vpnNameOverride, setVpnName] = useState<string | null>(null);
    const match = lookup.state === 'done' && lookup.view.kind !== 'choose' ? lookup.view.name : null;
    const vpnName = vpnNameOverride ?? match ?? query.trim();
    const [fromCard, setFromCard] = useState(false);
    const suggestions = useInstitutionSuggestions(supported && !saved);
    const sectionRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    // The newest lookup; an older one's answer is dropped.
    const lookupId = useRef(0);

    useEffect(() => () => { lookupId.current++; }, []);

    // An answer can land below the window's edge: bring it into view.
    const bodyRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (lookup.state === 'done' || lookup.state === 'failed') bodyRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, [lookup]);

    // Opened from the import card's "Connect library": show this section, now
    // or when the open window is brought forward on it.
    useEffect(() => {
        const win = sectionRef.current?.ownerDocument?.defaultView;
        if (!win) return;
        const timers: number[] = [];
        const reveal = () => {
            if (!sectionRef.current || !takeLibrarySettingsFocus()) return;
            setFromCard(true);
            if (inputRef.current && !inputRef.current.disabled) inputRef.current.focus();
            // The sections above it fill in as their data loads, pushing it
            // down: scroll to it again while they settle.
            for (const after of [0, 300, 1_000]) {
                timers.push(win.setTimeout(() => sectionRef.current?.scrollIntoView({ block: 'center' }), after));
            }
        };
        reveal();
        win.addEventListener('focus', reveal);
        return () => {
            win.removeEventListener('focus', reveal);
            timers.forEach((timer) => win.clearTimeout(timer));
        };
    }, []);

    if (!supported) return null;
    const recovery = () => Zotero.Beaver.pdfRecovery?.library;
    // A sign-in can run without this section having started it: from the import
    // card, or from Connect before preferences were closed and opened again.
    const shownStatus: ConnectStatus = status !== 'idle' ? status
        : library.activity?.step === 'sign_in' ? 'signing_in'
        : library.connectOutcome ?? 'idle';
    const connecting = shownStatus === 'connecting' || shownStatus === 'signing_in';

    const runLookup = async (institution: string, country: string | null) => {
        const win = sectionRef.current?.ownerDocument?.defaultView;
        const id = ++lookupId.current;
        setLookup({ state: 'searching', label: institution, slow: false });
        const slowTimer = win?.setTimeout(() => {
            if (lookupId.current === id) setLookup((current) => current.state === 'searching' ? { ...current, slow: true } : current);
        }, SLOW_LOOKUP_MS);
        try {
            const response = await lookupLibrary(institution, country);
            if (lookupId.current === id) setLookup({ state: 'done', label: institution, view: lookupView(response) });
        } catch (error) {
            if (lookupId.current === id) setLookup({ state: 'failed', failure: lookupFailure(error) });
        } finally {
            if (slowTimer !== undefined) win?.clearTimeout(slowTimer);
        }
    };

    const changeQuery = (text: string) => {
        setVpnName(null);
        setQuery(text);
        // The answer was for the text before: drop it, and any lookup still running.
        if (lookup.state !== 'idle') {
            lookupId.current++;
            setLookup({ state: 'idle' });
        }
    };

    const pick = (institution: InstitutionEntry) => {
        changeQuery(institution.name);
        void runLookup(institution.name, institution.country);
    };

    const choose = (option: LibraryInstitutionMatch) => {
        changeQuery(option.institution_name);
        // An option without links may not have been searched yet: look it up on
        // its own. Without a country, that lookup would ask the same question again.
        if (!option.candidates.length && option.country) void runLookup(option.institution_name, option.country);
        else setLookup({ state: 'done', label: option.institution_name, view: optionView(option) });
    };

    const connect = async (prefix: string, name: string) => {
        setStatus('connecting');
        try {
            // How it ended reaches this section through the library's state.
            const outcome = await recovery()?.connect(prefix, name);
            setStatus(outcome ? 'idle' : 'closed');
        } catch (error) {
            logger(`LibraryAccessSection: connect failed: ${error instanceof Error ? error.name : 'error'}`, 1);
            setStatus('closed');
        }
    };

    const reconnect = () => {
        const prefix = String(getPref('libraryAccessLink') ?? '');
        if (prefix && library.name) void connect(prefix, library.name);
    };

    /** Back to finding a library, with nothing looked up. */
    const resetSetup = () => {
        lookupId.current++;
        setStatus('idle');
        setLookup({ state: 'idle' });
        setQuery('');
        setSetup(null);
        setVpnName(null);
    };

    const remove = () => {
        recovery()?.disconnect();
        resetSetup();
    };

    const chooseVpn = () => {
        recovery()?.saveVpn(vpnName.trim());
        resetSetup();
    };

    return (
        <div ref={sectionRef}>
            <SectionLabel>University Library</SectionLabel>
            <SectionDescription>
                Get paywalled PDFs through your library's subscriptions. Beaver tries your library last,
                only for papers you add in a chat, and signs in only when you click.
            </SectionDescription>
            <div className="library-access-card">
                {saved ? (
                    <SavedLibrary
                        name={library.name ?? ''}
                        connected={library.connected}
                        state={library.state}
                        fromCard={fromCard}
                        kind={library.kind}
                        status={shownStatus}
                        onConnect={reconnect}
                        onRemove={remove}
                    />
                ) : (
                    <>
                        <div ref={bodyRef} className="library-access-body">
                            <InstitutionSearch
                                value={query}
                                onChange={changeQuery}
                                onPick={pick}
                                onSubmit={() => void runLookup(query.trim(), null)}
                                suggest={suggestions.suggest}
                                disabled={connecting}
                                busy={lookup.state === 'searching'}
                                inputRef={inputRef}
                            />
                            <LookupResult
                                lookup={lookup}
                                disabled={connecting}
                                onConnect={(prefix, name) => void connect(prefix, name)}
                                onChoose={choose}
                            />
                        </div>
                        <div className={`library-access-footer${setup ? ' is-open' : ''}`}>
                            <div className="display-flex flex-row flex-wrap gap-3">
                                <button
                                    type="button"
                                    className="library-access-disclosure text-sm"
                                    aria-expanded={setup === 'link'}
                                    onClick={() => setSetup(setup === 'link' ? null : 'link')}
                                >
                                    <Icon icon={ArrowRightIcon} />
                                    Set up manually with a library link
                                </button>
                                <button
                                    type="button"
                                    className="library-access-disclosure text-sm"
                                    aria-expanded={setup === 'vpn'}
                                    onClick={() => setSetup(setup === 'vpn' ? null : 'vpn')}
                                >
                                    <Icon icon={ArrowRightIcon} />
                                    My university uses a VPN
                                </button>
                            </div>
                            {setup === 'link' && (
                                <ManualLinkSetup
                                    disabled={connecting}
                                    onConnect={(prefix, name) => void connect(prefix, name)}
                                />
                            )}
                            {setup === 'vpn' && (
                                <>
                                    <div className="font-color-secondary text-sm">
                                        Beaver can remind you to connect your VPN when a PDF is missing. Enter your university name to save this reminder.
                                    </div>
                                    <div className="display-flex flex-row items-center gap-2">
                                        <input
                                            type="text"
                                            className="library-access-input preference-input text-base flex-1 min-w-0"
                                            value={vpnName}
                                            aria-label="University name for VPN"
                                            placeholder="University name"
                                            disabled={connecting}
                                            onChange={(event) => setVpnName(event.target.value)}
                                        />
                                        <Button variant="outline" disabled={connecting || !vpnName.trim()} onClick={chooseVpn}>
                                            Save VPN reminder
                                        </Button>
                                    </div>
                                </>
                            )}
                        </div>
                    </>
                )}
            </div>
            {!saved && <Attribution sources={suggestions.sources} />}
        </div>
    );
};

export default LibraryAccessSection;
