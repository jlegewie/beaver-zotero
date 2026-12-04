import React from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { CancelIcon } from '../../../../components/icons/icons';
import { dismissLibraryPrompt, openLibrarySettings } from '../pdfRecovery/libraryPrompt';

/**
 * The line under a collapsed import card whose papers still lack PDFs a
 * university library might give, while no library is connected: Connect
 * opens the library's settings; × hides the line for good.
 */
export const ImportLibraryPrompt: React.FC<{ count: number }> = ({ count }) => (
    <div className="import-card-tray">
        <span className="import-card-tray-text">
            {`Have university access? Your library may have ${count === 1 ? 'this PDF' : 'these PDFs'}.`}
        </span>
        <Button variant="outline" onClick={openLibrarySettings} className="flex-none whitespace-nowrap">
            Connect library
        </Button>
        <Tooltip content="Don't show again" singleLine>
            <IconButton
                variant="ghost"
                icon={CancelIcon}
                className="font-color-secondary flex-none"
                iconClassName="scale-90"
                ariaLabel="Don't show again"
                onClick={dismissLibraryPrompt}
                style={{ padding: '2px' }}
            />
        </Tooltip>
    </div>
);
