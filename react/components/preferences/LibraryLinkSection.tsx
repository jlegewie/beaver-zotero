import React, { useEffect, useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../../src/utils/prefs';
import { canOpenCheckWindow } from '../../../src/services/pdfRecovery/checkWindow';
import { parseLibraryLink } from '../../../src/services/pdfRecovery/library/link';
import type { SignInOutcome } from '../../../src/services/pdfRecovery/library/access';
import { useLibraryAccess } from '../../host/zotero/components/pdfRecovery/useLibraryAccess';
import { SectionDescription, SectionLabel, SettingsGroup, SettingsRow } from './components/SettingsElements';

/** What the section says under its fields. */
type Status = 'idle' | 'connecting' | SignInOutcome;

const STATUS_TEXT: Record<Exclude<Status, 'idle' | 'signed_in'>, string> = {
    connecting: 'Sign in in the window. It closes when you\'re done.',
    unconfirmed: 'Couldn\'t confirm sign-in with this link.',
    closed: 'Not connected yet.',
    timed_out: 'Not connected yet: sign-in timed out.',
};

/** What a link that can't be used is missing. */
function linkProblem(link: string): string | null {
    const parsed = parseLibraryLink(link);
    if (parsed.ok || parsed.reason === 'empty') return null;
    return parsed.reason === 'ezproxy'
        ? 'EZproxy links aren\'t supported yet.'
        : 'Paste an OpenAthens link: it starts with https://go.openathens.net/redirector/';
}

/**
 * Settings for getting paywalled PDFs through the user's university library:
 * its off-campus access link (OpenAthens), its name, and Connect, which
 * signs in once in a window. Zotero 9 and later only. The link stays in
 * Zotero's local preferences.
 */
const LibraryLinkSection: React.FC = () => {
    const library = useLibraryAccess();
    const [link, setLink] = useState(() => String(getPref('libraryAccessLink') ?? ''));
    const [name, setName] = useState(() => library.name ?? '');
    const [status, setStatus] = useState<Status>('idle');
    const parsed = parseLibraryLink(link);
    const problem = linkProblem(link);

    // An empty field shows the connected library's name, or one taken from the link.
    useEffect(() => {
        if (name) return;
        if (library.connected) setName(library.name ?? '');
        else if (parsed.ok) setName(parsed.name);
    }, [library.connected, library.name, parsed.ok]);

    if (!canOpenCheckWindow()) return null;
    const recovery = () => Zotero.Beaver.pdfRecovery?.library;

    const connect = async () => {
        if (!parsed.ok) return;
        setStatus('connecting');
        try {
            const outcome = await recovery()?.connect(parsed.prefix, name.trim() || parsed.name);
            setStatus(outcome ?? 'closed');
        } catch (error) {
            logger(`LibraryLinkSection: connect failed: ${error instanceof Error ? error.name : 'error'}`, 1);
            setStatus('closed');
        }
    };

    const disconnect = () => {
        recovery()?.disconnect();
        setLink('');
        setName('');
        setStatus('idle');
    };

    const statusText = status === 'idle' || status === 'signed_in'
        ? (library.connected ? `Connected to ${library.name}` : null)
        : STATUS_TEXT[status];

    return (
        <>
            <SectionLabel>University Library</SectionLabel>
            <SectionDescription>
                Get paywalled PDFs through your library's subscriptions. Beaver tries your library last,
                only for papers you add in a chat, and signs in only when you click.
            </SectionDescription>
            <SettingsGroup>
                <SettingsRow
                    title="Library Link"
                    description="Paste your library's off-campus access link. Your library's website lists it under off-campus access or a 'Check library' bookmark."
                />
                <div className="display-flex flex-col gap-2" style={{ padding: '0 12px 10px' }}>
                    <input
                        type="text"
                        value={link}
                        onChange={(event) => setLink(event.target.value)}
                        placeholder="https://go.openathens.net/redirector/…"
                        disabled={library.connected || status === 'connecting'}
                        aria-label="Library link"
                        aria-invalid={!!problem}
                        className="p-1 m-0 preference-input text-sm"
                    />
                    {problem && <div className="font-color-red text-sm">{problem}</div>}
                    <input
                        type="text"
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        onBlur={() => {
                            if (!library.connected) return;
                            // A blank name keeps the saved one, so the field shows it again.
                            if (!name.trim()) setName(library.name ?? '');
                            else recovery()?.rename(name);
                        }}
                        placeholder="Library name"
                        aria-label="Library name"
                        disabled={status === 'connecting'}
                        className="p-1 m-0 preference-input text-sm"
                    />
                    <div className="display-flex flex-row items-center gap-3">
                        {library.connected ? (
                            <Button variant="outline" onClick={disconnect}>Disconnect</Button>
                        ) : (
                            <Button variant="outline" onClick={() => void connect()} disabled={!parsed.ok || status === 'connecting'}>
                                Connect
                            </Button>
                        )}
                        {statusText && <span className="font-color-secondary text-sm" role="status">{statusText}</span>}
                    </div>
                </div>
            </SettingsGroup>
        </>
    );
};

export default LibraryLinkSection;
