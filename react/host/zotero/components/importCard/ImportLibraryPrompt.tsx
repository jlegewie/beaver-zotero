import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { CancelIcon } from '../../../../components/icons/icons';
import { dismissLibraryPrompt, openLibrarySettings } from '../pdfRecovery/libraryPrompt';

/**
 * The line under an import card header whose papers still lack PDFs a
 * university library might give, while no library is connected: Connect
 * opens the library's settings; × hides the line for good.
 */
export const ImportLibraryPrompt: React.FC<{
    count: number;
    linkDisabled: boolean;
    expanded: boolean;
}> = ({ count, linkDisabled, expanded }) => (
    <div className="import-card-tray">
        <span className="import-card-tray-text">
            {expanded ? (linkDisabled ? 'Library link disabled' : 'University access?')
                : linkDisabled ? 'OpenAthens disabled this library link.'
                : `Your university may have ${count === 1 ? 'this PDF' : 'these PDFs'}.`}
        </span>
        <Button variant="solid" onClick={openLibrarySettings} className="flex-none whitespace-nowrap">
            {linkDisabled ? 'Library settings' : 'Connect library'}
        </Button>
        {!linkDisabled && <Tooltip content="Don't show again" singleLine openOnFocus>
            <IconButton
                variant="ghost"
                icon={CancelIcon}
                className="font-color-secondary flex-none"
                iconClassName="scale-90"
                ariaLabel="Don't show again"
                onClick={dismissLibraryPrompt}
                style={{ padding: '2px' }}
            />
        </Tooltip>}
    </div>
);
