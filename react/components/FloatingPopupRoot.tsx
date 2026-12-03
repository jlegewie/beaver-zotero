import React, { useRef } from 'react';
import FloatingPopupContainer from './ui/popup/FloatingPopupContainer';
import QuickPromptPopup from './quickPrompt/QuickPromptPopup';
import RunStatusPopup from './runStatusPopup/RunStatusPopup';

const FloatingPopupRoot: React.FC = () => {
    const containerRef = useRef<HTMLDivElement>(null);

    return (
        <div ref={containerRef} className="display-flex flex-col">
            <FloatingPopupContainer />
            {/* The quick prompt's composer is the front card of the status stack. */}
            <RunStatusPopup composer={<QuickPromptPopup />} />
        </div>
    );
};

export default FloatingPopupRoot;
