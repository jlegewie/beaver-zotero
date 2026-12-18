import React from 'react';

const DraftIcon = (props: React.SVGProps<SVGSVGElement>) => (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
        <path d="M8 2H3.5A1.5 1.5 0 0 0 2 3.5v9A1.5 1.5 0 0 0 3.5 14h9a1.5 1.5 0 0 0 1.5-1.5V8" />
        <path d="m6 10 .6-2.6 5.8-5.8a1.4 1.4 0 0 1 2 2L8.6 9.4Z" />
    </svg>
);

export default DraftIcon;
