import React, { useMemo } from "react";
import { RenderErrorNotice } from "@beaver/agent-ui/chat/RenderErrorBoundary";
import { CONNECTION_TROUBLESHOOTING_URL } from "@beaver/agent-core/transport/connectionFailure";

/**
 * Failed attempts after which a connecting page gives up its spinner for this
 * notice. Earlier failures are usually a brief outage or a network still
 * waking up after sleep, and resolve on their own.
 */
export const CONNECTION_NOTICE_MIN_ATTEMPT = 4;

interface ConnectionFailureNoticeProps {
    /** Why the last attempt failed; folded away under "Details" for support. */
    message: string;
    /** The page's way out ("Try again", "Sign in again"). */
    actions: React.ReactNode;
    /** Says the saved sign-in is intact, for the page that is still restoring it. */
    signedIn?: boolean;
}

/**
 * Shown in place of a connecting page once retries keep failing while the
 * computer is online. A blocked network otherwise looks exactly like a server
 * outage and spins forever, with nothing the user can act on or report. Uses
 * the same notice as a part of the UI that failed to render, so failures read
 * alike everywhere; Beaver keeps retrying behind it.
 */
const ConnectionFailureNotice: React.FC<ConnectionFailureNoticeProps> = ({ message, actions, signedIn = false }) => {
    const error = useMemo(() => new Error(message || "Connection failed"), [message]);
    return (
        <div className="display-flex flex-col flex-1 min-h-0 min-w-0 justify-center overflow-y-auto">
            <RenderErrorNotice
                error={error}
                summary="Beaver can't reach its server."
                detail={`${signedIn ? "You're still signed in. " : ""}A VPN, proxy, firewall or security app may be blocking the connection. Beaver keeps trying in the background.`}
                actions={actions}
                help={{ label: "Help", url: CONNECTION_TROUBLESHOOTING_URL }}
                reportable={false}
                layout="page"
            />
        </div>
    );
};

export default ConnectionFailureNotice;
