import React from 'react';
import PopupMessageContainer from './ui/popup/PopupMessageContainer';

const PopupOverlayContainer: React.FC = () => {
    return (
        <div className="beaver-popup-overlay absolute -top-4 inset-x-0 -translate-y-full px-3 pointer-events-none">
            <PopupMessageContainer className="pointer-events-auto" />
        </div>
    );
};

export default PopupOverlayContainer;
