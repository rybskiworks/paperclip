# Paperclip task tools

The built-in `paperclip.task-tools` stdio template runs the pinned official
`@paperclipai/mcp-server` package on the server host. It exposes issue reads,
comment reads and writes, explicit issue updates, questions, and confirmation
requests. Schemas and API handlers come from that package. The generic API tool
and other unselected tools are rejected at dispatch as well as omitted from the
catalog.

Install the connection and select its tools through the normal connection and
tool-profile APIs. Creating a connection does not itself grant access. Existing
gateway policy, approval, audit, timeout, and process cleanup apply. The template
does not accept a command, package, API origin, credential, or environment
override from tool arguments or connection configuration.

Each call requires an active agent run bound to the exact requested issue. The
server checks the run's current responsible identity, company membership, issue
assignment, and execution ownership immediately before issuing a run JWT. The
token pins that operation's identity context; API authentication rejects it if
steering changes the context before the request. Ordinary unpinned run tokens
retain their existing behavior. Only the host
stdio child receives that token; the model and remote runtime receive tool
schemas and results. The existing issuer's expiry still applies (48 hours by
default). This integration does not create a shorter cryptographic expiry.
Reflected tokens are removed before protocol output reaches progress, results,
or audit records, and this child's raw stderr is suppressed. Identity is checked
again before returning a tool result. Cancellation and current API authorization
remain enforced by Core; the connector does not add stronger transaction
atomicity than the API routes provide.

An explicit issue update is different from an agent's final text response.
Consumers must inspect the official tool's result: it can contain an API error
JSON envelope without an MCP `isError` flag. A successful transport or a final
answer alone does not prove an issue mutation. Adapters that disclose a result
after changing task status must reconcile the same-run Core mutation and retain
identity/revocation checks.

The server dependency and lockfile pin the official package version. Upgrade
them together and run the task-tool gateway tests, including comparison with the
package's advertised schemas. Deployment-specific connection installs, agents,
profiles, and model settings belong in deployment configuration, not this
template. Deploy reviewed server packages separately from credential-bearing
configuration changes.
