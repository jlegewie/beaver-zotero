import React, { useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import {
    canSyncLink,
    libraryName,
    libraryLinkPlace,
    parseLibraryLink,
    type ParsedLibraryLink,
} from '../../../../src/services/pdfRecovery/library/link';

/** What a link that can't be used is missing. */
function linkProblem(parsed: ParsedLibraryLink): string | null {
    if (parsed.ok) return canSyncLink(parsed.prefix) ? null : 'This sign-in address is too long.';
    if (parsed.reason === 'empty') return null;
    return 'Paste an OpenAthens link (https://go.openathens.net/redirector/…) or an EZproxy link (…/login?url=…).';
}

export const NAME_HINT = 'Use a name of up to 200 characters without links or control characters.';

interface ManualLinkSetupProps {
    open: boolean;
    switching: boolean;
    disabled?: boolean;
    onConnect(prefix: string, name: string): void;
}

const ManualLinkSetup: React.FC<ManualLinkSetupProps> = ({ open, switching, disabled = false, onConnect }) => {
    const [link, setLink] = useState('');
    // Null until the user names it: the library is named from its link.
    const [nameOverride, setNameOverride] = useState<string | null>(null);
    if (!open) return null;
    const parsed = parseLibraryLink(link);
    const problem = linkProblem(parsed);
    const name = nameOverride ?? (parsed.ok ? parsed.name : '');
    const invalidName = !!name.trim() && !libraryName(name);
    return (
        <div className="display-flex flex-col gap-2">
            <div className="font-color-secondary text-sm">
                Paste your library's OpenAthens or EZproxy link. Your library's website lists it under off-campus
                access, or as a link generator or bookmarklet.
            </div>
            <input
                type="text"
                value={link}
                onChange={(event) => setLink(event.target.value)}
                placeholder="https://go.openathens.net/redirector/… or https://ezproxy…/login?url="
                disabled={disabled}
                aria-label="Library link"
                aria-invalid={!!problem}
                spellCheck={false}
                className="library-access-input preference-input text-base"
            />
            {problem && <div className="font-color-red text-sm" role="alert">{problem}</div>}
            {parsed.ok && (
                <div className="font-color-secondary text-sm" role="status">
                    Signs in at {libraryLinkPlace(parsed.prefix)}
                </div>
            )}
            <input
                type="text"
                value={name}
                onChange={(event) => setNameOverride(event.target.value)}
                placeholder="Library or university name"
                aria-label="Library name"
                aria-invalid={invalidName}
                disabled={disabled}
                className="library-access-input preference-input text-base"
            />
            {invalidName && <div role="alert" className="font-color-red text-sm">{NAME_HINT}</div>}
            <div className="library-access-actions">
                <Button
                    variant="outline"
                    disabled={disabled || !parsed.ok || !!problem || invalidName}
                    onClick={() => { if (parsed.ok) onConnect(parsed.prefix, name.trim() || parsed.name); }}
                >
                    {switching ? 'Switch' : 'Connect'}
                </Button>
            </div>
        </div>
    );
};

export default ManualLinkSetup;
