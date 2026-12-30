# Document clients

Would another client use this unchanged? If not, it belongs in its client.
The host owns its document format, limits, validators, tools, UI and fixed error
messages. The shared packages provide the following hooks.

## Check the prompt

Register a `DocumentClient` with `AgentService.setDocumentClient` before connecting.
Its `clientType` must match the handshake. After the server is ready, `checkPrompt`
checks the outgoing request and the negotiated capabilities. Return `false` to
refuse the send with the host's `unavailable` error, `{}` for ordinary chat or
`{ sessionId }` for a validated snapshot. A document requires a successful check
and a nonempty session id. A standalone quote grants no document access.

## Serve a request

Use a dedicated `*_request` event with a request id and operation name (`op`).
Register its name as `requestEvent` and provide an entry in the service's data
provider map. The client's `checkRequest` validates the operation and parameters.
Return `null` to ignore malformed input, `{ error: reply }` for a fixed refusal
or `{ runId, sessionId }` to request access. The service compares both ids to
the original send before invoking the handler. Check `context.assertCurrent`
around asynchronous work and validate the reply in the handler before returning it.

Document requests bypass the run reply cache. Closing or replacing the socket,
ending the run or cancelling it invalidates access. Reattaching cannot restore
it. A provider socket refuses client operations with a matching `*_response`
and `access_denied`. Shared artifact operations use the ordinary provider path.

## Keep content private

Transport logs omit frame bodies, close reasons and callback exceptions from
the start of a connection. Keep prompts, attachments, tool data and native errors
out of host diagnostics too. Use fixed error replies in `errorResponse`.

## Extend the client

Augment `ClientExtensions` in `@beaver/agent-core/protocol/agentProtocol` with
the host's `document`, `applicationState` and `attachment` types as needed. Use
distinct literal discriminants for state and attachment variants. Register tool
labels with `setClientToolLabels` in `run-state/toolCallRequest`. Use
`setClientAttachmentKey` in `types/attachments/apiTypes` for a stable, opaque
deduplication key. Never put text in the key. Unrecognized attachments get
per-object keys and unknown tools fall back to their humanized names.
