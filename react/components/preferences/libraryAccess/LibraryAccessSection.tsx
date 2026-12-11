import React, { useEffect, useRef, useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { ArrowRightIcon, CheckmarkCircleIcon, Icon, LibraryIcon, Spinner } from '@beaver/agent-ui/icons';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../../../src/utils/prefs';
import { canOpenCheckWindow } from '../../../../src/services/pdfRecovery/checkWindow';
import type { SignInOutcome } from '../../../../src/services/pdfRecovery/library/types';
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
import { libraryLinkKind, libraryLinkPlace } from '../../../../src/services/pdfRecovery/library/link';
import { useInstitutionSuggestions } from './useInstitutionSuggestions';

/**
 * Sign-in after Connect: running, or how it ended. `signing_in`: a sign-in this
 * section didn't start (from the import card, or from Connect before
 * preferences were reopened) is running. How a Connect ended comes from the
 * library's state, so it outlasts this section.
 */
type ConnectStatus = 'idle' | 'connecting' | 'signing_in' | SignInOutcome;

const CONNECT_TEXT: Record<Exclude<ConnectStatus, 'idle' | 'signed_in'> | 'unconfirmed_saml', string> = {
    connecting: 'Sign in in the window if it asks. It closes when you\'re done.',
    // From the import card, the window stays open afterwards to get the PDFs.
    signing_in: 'Signing in to your library in its window.',
    unconfirmed: 'Couldn\'t confirm sign-in with this link. Try again, or check the link with your library.',
    // A university sign-in's Connect opens Springer Nature's direct link, which didn't go to the university.
    unconfirmed_saml: 'Springer Nature didn\'t send Beaver on to this university sign-in. Try again, or look up your institution again to pick another sign-in.',
    not_enabled: 'Not connected: OpenAthens says this link isn\'t enabled for your institution. Check the link with your library.',
    closed: 'Not connected yet: the window closed before sign-in finished.',
    timed_out: 'Not connected yet: sign-in timed out.',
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
const VPN_TEXT = 'When a paper has no PDF, the import card asks you to connect to your VPN and try again. Beaver '
    + 'can\'t connect the VPN for you or tell whether it\'s on. If PDFs still don\'t arrive, use your VPN\'s '
    + 'full-tunnel option: many VPNs otherwise leave publishers\' sites out.';

/**
 * The library that is set up: connected, saved but not signed in yet, or
 * reached through the university's VPN (`vpn`), which has nothing to connect.
 */
const SavedLibrary: React.FC<{
    name: string;
    connected: boolean;
    vpn: boolean;
    status: ConnectStatus;
    onConnect(): void;
    onRemove(): void;
}> = ({ name, connected, vpn, status, onConnect, onRemove }) => {
    const prefix = String(getPref('libraryAccessLink') ?? '');
    const connecting = status === 'connecting' || status === 'signing_in';
    const message = vpn ? VPN_TEXT
        : status === 'idle' || status === 'signed_in' ? null
        : status === 'unconfirmed' && libraryLinkKind(prefix) === 'saml' ? CONNECT_TEXT.unconfirmed_saml
        : CONNECT_TEXT[status];
    return (
        <>
            <div className="library-access-saved">
                <div className="library-access-badge"><Icon icon={LibraryIcon} /></div>
                <div className="display-flex flex-col gap-05 flex-1 min-w-0">
                    <div className="font-color-primary text-base font-medium truncate">{name}</div>
                    <div className="display-flex flex-row items-center gap-1 font-color-secondary text-sm min-w-0">
                        {connected && !connecting && <Icon icon={CheckmarkCircleIcon} className="font-color-green flex-shrink-0" />}
                        <span className="truncate">
                            {/* The import card signs in again with a connected library: the sign-in shows first. */}
                            {vpn ? 'VPN' : connecting ? 'Signing in…' : connected ? 'Connected' : 'Not connected'}
                            {prefix && !vpn ? ` · ${libraryLinkPlace(prefix)}` : ''}
                        </span>
                    </div>
                </div>
                <div className="display-flex flex-row items-center gap-2 flex-shrink-0">
                    {connected ? (
                        // Disconnecting would close the sign-in window under the user.
                        <Button variant="outline" onClick={onRemove} disabled={connecting}>Disconnect</Button>
                    ) : (
                        <>
                            <Button variant="ghost-secondary" onClick={onRemove} disabled={connecting}>Remove</Button>
                            {!vpn && <Button variant="solid" onClick={onConnect} disabled={connecting}>Connect</Button>}
                        </>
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
    const [manualOpen, setManualOpen] = useState(false);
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
        setQuery(text);
        // The answer was for the text before: drop it, and any lookup still running.
        if (lookup.state !== 'idle') {
            lookupId.current++;
            setLookup({ state: 'idle' });
        }
    };

    const pick = (institution: InstitutionEntry) => {
        setQuery(institution.name);
        void runLookup(institution.name, institution.country);
    };

    const choose = (option: LibraryInstitutionMatch) => {
        setQuery(option.institution_name);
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
        setManualOpen(false);
    };

    const remove = () => {
        recovery()?.disconnect();
        resetSetup();
    };

    const chooseVpn = (name: string) => {
        recovery()?.saveVpn(name);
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
                        vpn={library.kind === 'vpn'}
                        status={shownStatus}
                        onConnect={reconnect}
                        onRemove={remove}
                    />
                ) : (
                    <>
                        <div ref={bodyRef} className="library-access-body">
                            <div className="display-flex flex-col gap-05">
                                <div className="font-color-primary text-base font-medium">Find your library</div>
                                <div className="font-color-secondary text-base">
                                    Search for your university or institution, and Beaver finds its library link.
                                </div>
                            </div>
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
                                onUseVpn={chooseVpn}
                            />
                        </div>
                        <div className={`library-access-footer${manualOpen ? ' is-open' : ''}`}>
                            <button
                                type="button"
                                className="library-access-disclosure text-sm"
                                aria-expanded={manualOpen}
                                onClick={() => setManualOpen((open) => !open)}
                            >
                                <Icon icon={ArrowRightIcon} />
                                Set up manually with a library link
                            </button>
                            {manualOpen && (
                                <ManualLinkSetup
                                    disabled={connecting}
                                    onConnect={(prefix, name) => void connect(prefix, name)}
                                    offerVpn={lookup.state !== 'searching' && !(lookup.state === 'done' && lookup.view.kind === 'found')}
                                    onUseVpn={chooseVpn}
                                />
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
