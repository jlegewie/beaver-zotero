import React from "react";

type ExpandIconProps = React.SVGProps<SVGSVGElement>;

const ExpandIcon: React.FC<ExpandIconProps> = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width={24} height={24} color="currentColor" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" {...props}>
        <path d="M14.5 3H21V9.5" />
        <path d="M9.5 21H3V14.5" />
        <path d="M21 3L14 10" />
        <path d="M3 21L10 14" />
    </svg>
);

export default ExpandIcon;
