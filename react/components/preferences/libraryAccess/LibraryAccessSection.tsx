import React, { useEffect, useRef, useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { AlertCircleIcon, ArrowRightIcon, CheckmarkCircleIcon, Icon, LibraryIcon, Spinner } from '@beaver/agent-ui/icons';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../../../src/utils/prefs';
import { canOpenCheckWindow } from '../../../../src/services/pdfRecovery/checkWindow';
import { LIBRARY_DAILY_LIMIT, type LibraryKind, type LibraryState, type SignInOutcome } from '../../../../src/services/pdfRecovery/library/types';
import {
    isLookupName,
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
import { hasNewHosts, lookupView, optionView, savedMethod, SERVICES, type FoundLibrary, type LookupView, type SignInChoice } from './lookupView';
import { libraryLinkKind, libraryLinkPlace, parseSavedLink } from '../../../../src/services/pdfRecovery/library/link';
import { useInstitutionSuggestions } from './useInstitutionSuggestions';

/**
 * Sign-in after Connect: running, or how it ended. `signing_in`: a sign-in this
 * section didn't start (from the import card, or from Connect before
 * preferences were reopened) is running. How a Connect ended comes from the
 * library's state, so it outlasts this section.
 */
type ConnectStatus = 'idle' | 'connecting' | 'signing_in' | SignInOutcome;

const CONNECT_TEXT: Record<Exclude<ConnectStatus, 'idle' | 'signed_in'> | 'unconfirmed_saml', string> = {
    connecting: 'Sign in if prompted in the library window. Close that window to cancel.',
    // From the import card, the window stays open afterwards to get the PDFs.
    signing_in: 'Continue in the library window.',
    return_failed: "The publisher didn’t confirm your direct sign-in.",
    unconfirmed: 'Couldn\'t confirm sign-in with this link. Try again, or check the link with your library.',
    // A university sign-in's Connect opens Springer Nature's direct link, which didn't go to the university.
    unconfirmed_saml: 'Direct sign-in didn’t open.',
    not_enabled: 'OpenAthens disabled this library link. Check with your library.',
    closed: 'The window closed before sign-in finished.',
    timed_out: 'Sign-in timed out',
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
const VPN_TEXT = 'Connect to your university VPN before getting PDFs in chat. Beaver can’t turn it on or check its status.';
const RETURN_TO_CHAT = 'Return to your chat to get the missing PDFs.';

/**
 * The library that is set up: connected, saved but not signed in yet, or
 * reached through the university's VPN (`vpn`), which has nothing to connect.
 */
type SavedPanel = 'change' | 'remove' | null;

const SavedLibrary: React.FC<{
    name: string;
    prefix: string;
    connected: boolean;
    state: LibraryState;
    fromCard: boolean;
    kind: LibraryKind | null;
    status: ConnectStatus;
    panel: SavedPanel;
    changeLabel: string;
    onCancel(): void;
    onConfirmRemove(): void;
    onConnect(): void;
    onRemove(): void;
    onChange(): void;
}> = ({
    name, prefix, connected, state, fromCard, kind, status, panel, changeLabel,
    onCancel, onConnect, onRemove, onConfirmRemove, onChange,
}) => {
    const changing = panel === 'change';
    const removing = panel === 'remove';
    const vpn = kind === 'vpn';
    const connecting = status === 'connecting' || status === 'signing_in';
    const active = connected && state === 'live';
    const label = vpn ? 'VPN reminder' : connecting ? 'Signing in…' : active ? 'Connected'
        : status === 'timed_out' ? CONNECT_TEXT.timed_out
        : !connected ? 'Not connected' : state === 'needs_sign_in' ? 'Sign-in required' : null;
    const message = vpn ? VPN_TEXT
        : status === 'unconfirmed' && kind === 'saml' ? CONNECT_TEXT.unconfirmed_saml
        : status !== 'idle' && status !== 'signed_in' ? CONNECT_TEXT[status]
        : active && fromCard ? RETURN_TO_CHAT
        : connected && state === 'needs_sign_in' ? 'Return to your chat to sign in and get the missing PDFs.' : null;
    return (
        <>
            <div className="library-access-saved">
                <div className="library-access-badge"><Icon icon={LibraryIcon} /></div>
                <div tabIndex={-1} className="library-access-saved-name display-flex flex-col gap-05 min-w-0">
                    <div className="library-access-saved-line">
                        <span className="font-color-primary text-base font-medium">{name}</span>
                        {label && (
                            <span className="library-access-status display-flex items-center gap-1 font-color-secondary text-sm" role="status">
                                {active && !connecting && <Icon icon={CheckmarkCircleIcon} size={15} className="font-color-green" />}
                                {connecting && <Spinner size={13} />}
                                {(status === 'timed_out' || (state === 'needs_sign_in' && !connecting)) && <Icon icon={AlertCircleIcon} size={14} className="font-color-orange" />}
                                {label}
                            </span>
                        )}
                    </div>
                    {!vpn && (
                        <div className="library-access-saved-line font-color-secondary text-sm">
                            {prefix && <span>{SERVICES[libraryLinkKind(prefix)]} · {libraryLinkPlace(prefix)}</span>}
                            {!panel && !connecting && (
                                <button
                                    type="button"
                                    className="library-access-change"
                                    onClick={onChange}
                                >
                                    {changeLabel}
                                </button>
                            )}
                        </div>
                    )}
                </div>
                {changing && <Button variant="ghost-secondary" onClick={onCancel}>Cancel</Button>}
                {!panel && !connecting && (
                    <div className="library-access-actions">
                        <Button variant="ghost-secondary" className="library-access-remove" onClick={onConfirmRemove}>
                            {vpn ? 'Remove reminder' : 'Remove library'}
                        </Button>
                        {!connected && !vpn && status !== 'not_enabled' && (
                            <Button variant="solid" onClick={onConnect}>
                                {status === 'idle' ? 'Connect' : 'Try again'}
                            </Button>
                        )}
                    </div>
                )}
            </div>
            {removing && (
                <div className="library-access-footer">
                    <div className="font-color-primary text-sm" role="alert">
                        {vpn ? 'Remove this VPN reminder from Beaver?' : 'Clear this library’s saved sign-in from Beaver and start over?'}
                        {' '}Your Zotero items won’t change.
                    </div>
                    <div className="library-access-actions">
                        <Button variant="ghost-secondary" autoFocus onClick={onCancel}>Cancel</Button>
                        <Button variant="error" disabled={connecting} onClick={onRemove}>Remove</Button>
                    </div>
                </div>
            )}
            {message && (connecting || (!panel && status !== 'timed_out')) && (
                <div className="library-access-saved-status font-color-secondary text-sm" role="status">{message}</div>
            )}
        </>
    );
};

// Reuse one library's choices in this renderer, including the last working
// option during a switch. Never cache a confirmation or raw response.
let lastLookup: { prefix: string; name: string; view: FoundLibrary; previous?: SignInChoice } | null = null;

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
    const link = saved && library.kind !== 'vpn' ? parseSavedLink(String(getPref('libraryAccessLink') ?? '')) : null;
    const prefix = link?.ok ? link.prefix : '';
    const [panel, setPanel] = useState<SavedPanel>(null);
    const changing = panel === 'change';
    const cached = lastLookup?.prefix === prefix && lastLookup.name === library.name ? lastLookup : null;
    const canLookup = library.name !== null && isLookupName(library.name);
    const methods = cached?.view;
    const canChange = methods && (methods.choices.length > 1 || hasNewHosts(methods.choices[0], prefix));
    const changeLabel = canChange ? 'Change method' : !cached && canLookup ? 'Look up methods' : 'Other setup options';
    const [query, setQuery] = useState('');
    const [lookup, setLookup] = useState<LookupState>({ state: 'idle' });
    const [status, setStatus] = useState<ConnectStatus>('idle');
    const [setup, setSetup] = useState<'link' | 'vpn' | null>(null);
    const [vpnNameOverride, setVpnName] = useState<string | null>(null);
    const match = lookup.state === 'done' && lookup.view.kind !== 'choose' ? lookup.view : null;
    const current = saved && match?.kind === 'found' ? savedMethod(match, prefix) : undefined;
    // When the list already identifies the current method, it replaces the summary.
    const comparing = changing && !!current && match?.kind === 'found' && match.choices.length > 1;
    const vpnName = vpnNameOverride ?? match?.name ?? library.name ?? query.trim();
    const [fromCard, setFromCard] = useState(false);
    const suggestions = useInstitutionSuggestions(supported && !saved);
    const sectionRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    // The newest lookup; an older one's answer is dropped.
    const lookupId = useRef(0);

    // A sign-in can run without this section having started it: from the import
    // card, or from Connect before preferences were closed and opened again.
    const shownStatus: ConnectStatus = status !== 'idle' ? status
        : library.activity?.step === 'sign_in' ? 'signing_in'
        : library.connectOutcome ?? 'idle';
    const connecting = shownStatus === 'connecting' || shownStatus === 'signing_in';

    const resetDraft = () => {
        lookupId.current++;
        setPanel(null);
        setLookup({ state: 'idle' });
        setQuery('');
        setSetup(null);
        setVpnName(null);
    };

    // A change elsewhere (including another Settings window) ends this draft.
    useEffect(() => {
        resetDraft();
        setStatus((current) => current === 'closed' ? 'idle' : current);
        return () => { lookupId.current++; };
    }, [prefix, library.name, library.kind]);

    // Follow the user's action, without pulling focus back from another setting.
    const previousPanel = useRef<SavedPanel>(null);
    useEffect(() => {
        const section = sectionRef.current;
        const previous = previousPanel.current;
        previousPanel.current = panel;
        if (!section) return;
        const doc = section.ownerDocument;
        const active = doc.activeElement;
        if (active && active !== doc.body && active !== doc.documentElement && !section.contains(active)) return;
        if (panel === 'change') {
            if (previous && active && section.contains(active)) return;
            const radio = section.querySelector<HTMLInputElement>('input[type="radio"]:checked:enabled');
            if (radio) radio.focus();
            else if (!previous) section.querySelector<HTMLButtonElement>('.library-access-saved button')?.focus();
        } else if (!panel && previous) {
            const selector = previous === 'remove' ? '.library-access-remove' : '.library-access-change';
            const target = section.querySelector<HTMLButtonElement>(selector);
            (target ?? inputRef.current ?? section.querySelector<HTMLElement>('.library-access-saved-name'))?.focus();
        }
    }, [panel, lookup]);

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
    const showResult = (label: string, view: LookupView) => {
        if (saved && view.kind === 'found') {
            const method = savedMethod(view, prefix);
            if (method && (view.name === library.name || method.name === library.name)) {
                lastLookup = { prefix, name: library.name, view };
            }
        }
        setLookup({ state: 'done', label, view });
    };

    const runLookup = async (institution: string, country: string | null) => {
        const win = sectionRef.current?.ownerDocument?.defaultView;
        const id = ++lookupId.current;
        setSetup(null);
        setLookup({ state: 'searching', label: institution, slow: false });
        const slowTimer = win?.setTimeout(() => {
            if (lookupId.current === id) setLookup((current) => current.state === 'searching' ? { ...current, slow: true } : current);
        }, SLOW_LOOKUP_MS);
        try {
            const response = await lookupLibrary(institution, country);
            if (lookupId.current !== id) return;
            showResult(institution, lookupView(response));
        } catch (error) {
            if (lookupId.current === id) setLookup({ state: 'failed', failure: lookupFailure(error), institution, country });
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

    // Editing the query clears the lookup. Until then, retry the exact
    // institution the user picked, including its country.
    const submit = () => {
        if (lookup.state === 'failed') return void runLookup(lookup.institution, lookup.country);
        void runLookup(query.trim(), match?.name === query ? match.country : null);
    };

    const pick = (institution: InstitutionEntry) => {
        changeQuery(institution.name);
        void runLookup(institution.name, institution.country);
    };

    const choose = (option: LibraryInstitutionMatch) => {
        const name = option.institution_name.trim();
        changeQuery(name);
        // An option without links may not have been searched yet: look it up on
        // its own. Without a country, that lookup would ask the same question again.
        if (!option.candidates.length && option.country) void runLookup(name, option.country);
        else showResult(name, optionView(option));
    };

    const connect = async (prefix: string, name: string) => {
        if (changing) resetDraft();
        else lookupId.current++;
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
        // The action disappears while the library window is open.
        sectionRef.current?.querySelector<HTMLElement>('.library-access-saved-name')?.focus();
        if (prefix && library.name) void connect(prefix, library.name);
    };

    const changeMethod = () => {
        setPanel('change');
        if (canChange) {
            setLookup({ state: 'done', label: methods.name, view: methods });
        } else if (!cached && library.name && canLookup) {
            void runLookup(library.name, null);
        }
    };

    const remove = () => {
        lastLookup = null;
        recovery()?.disconnect();
        setStatus('idle');
    };

    const chooseVpn = () => {
        lastLookup = null;
        recovery()?.saveVpn(vpnName.trim());
        setStatus('idle');
    };

    return (
        <div ref={sectionRef}>
            <SectionLabel>University Library</SectionLabel>
            <SectionDescription>
                For papers you add in chat, Beaver checks your library’s subscriptions if it can’t find a free PDF.
                You choose when to sign in.
            </SectionDescription>
            <div className="library-access-card">
                {saved && (!comparing || setup) && (
                    <SavedLibrary
                        panel={panel}
                        changeLabel={changeLabel}
                        onCancel={resetDraft}
                        onConfirmRemove={() => setPanel('remove')}
                        name={library.name ?? ''}
                        prefix={prefix}
                        connected={library.connected}
                        state={library.state}
                        fromCard={fromCard}
                        kind={library.kind}
                        status={shownStatus}
                        onConnect={reconnect}
                        onRemove={remove}
                        onChange={changeMethod}
                    />
                )}
                {(!saved || changing) && (
                    <>
                        <div ref={bodyRef} className="library-access-body" hidden={saved && (!!setup || lookup.state === 'idle')}>
                            {!saved && (
                                <InstitutionSearch
                                    value={query}
                                    onChange={changeQuery}
                                    onPick={pick}
                                    onSubmit={submit}
                                    suggest={suggestions.suggest}
                                    disabled={connecting}
                                    busy={lookup.state === 'searching'}
                                    inputRef={inputRef}
                                />
                            )}
                            {/* Keep the selected radio while an alternative setup is open. */}
                            <div hidden={!!setup || lookup.state === 'idle'}>
                                <LookupResult
                                    lookup={lookup}
                                    savedPrefix={prefix}
                                    current={current}
                                    savedName={library.name}
                                    onCancel={comparing ? resetDraft : undefined}
                                    previous={library.connected ? undefined : cached?.previous}
                                    connected={library.connected}
                                    disabled={connecting}
                                    onConnect={(link, name) => {
                                        if (match?.kind !== 'found') return;
                                        // A newly advertised address hasn't worked here yet.
                                        const working = current && !hasNewHosts(current, prefix) ? current : undefined;
                                        const previous = library.connected ? working : cached?.previous;
                                        lastLookup = { prefix: link, name, view: match, previous };
                                        void connect(link, name);
                                    }}
                                    onChoose={choose}
                                />
                            </div>
                            {changing && lookup.state === 'failed' && (
                                <div>
                                    <Button variant="outline" disabled={connecting} onClick={submit}>
                                        Retry lookup
                                    </Button>
                                </div>
                            )}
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
                            {setup === 'link' && changing && library.connected && (
                                <div className="font-color-primary text-sm">Connecting replaces your current method even if sign-in fails.</div>
                            )}
                            <ManualLinkSetup
                                key={prefix}
                                open={setup === 'link'}
                                disabled={connecting}
                                onConnect={(link, name) => { lastLookup = null; void connect(link, name); }}
                            />
                            {setup === 'vpn' && (
                                <>
                                    <div className="font-color-secondary text-sm">
                                        {changing && 'Saving a VPN reminder replaces your saved sign-in. '}
                                        Beaver can remind you to connect your VPN when a PDF is missing.
                                    </div>
                                    <div className="display-flex flex-row flex-wrap items-center gap-2">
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
            {library.kind !== 'vpn' && setup !== 'vpn' && (
                <div className="font-color-secondary text-sm px-1 pt-2">
                    Publishers may restrict access after unusually high download activity. To protect your access,
                    Beaver makes up to {LIBRARY_DAILY_LIMIT} PDF requests a day through your library. Failed attempts count.
                </div>
            )}
            {!saved && <Attribution sources={suggestions.sources} />}
        </div>
    );
};

export default LibraryAccessSection;
