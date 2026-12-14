# Changelog

All notable changes to `@execlave/sdk` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.15.0] - 2026-12-14

### Added

- `sessionId` on `enforcePolicy()`: the session a call belongs to. A
  `tool_invocation` policy's data-flow rules are scoped by it (a sink tool
  such as `send_email` is refused after a source tool such as
  `read_customer` in the same session; without it the scope is the agent).
  Sent only when non-empty. The framework integrations that already take a
  `sessionId` (MCP, LangChain callback handler, OpenAI Agents tracing
  processor, OpenAI chat, CrewAI) now send it with their checks.

### Fixed

- An allow the server marks `cacheable: false` (a decision that depends on
  earlier calls) is no longer served from the 60 s allow cache, and the cache
  is keyed by session. Before, "send_email allowed, read_customer, send_email
  again" could be answered from the cache without reaching the server.

## [1.14.0] - 2026-12-14

### Added

- **MCP server identity.** `instrumentMcpClient(..., { serverEndpoint })` takes
  the URL the client connects to (or `{ command, args }` for a stdio server).
  Every tool descriptor then carries `serverIdentity`, the SHA-256 of that
  endpoint; the endpoint itself is never sent. A server's name is only what
  the server reports about itself, so a malicious server could claim a pinned
  name and copy its public descriptors. A `tool_integrity` baseline pinned
  with an identity now refuses any other one. Also on
  `toolDescriptor({ ..., serverEndpoint })` and in `reportToolBaseline`
  descriptors; `serverIdentityOf()` computes it. The same endpoint gives the
  same identity as the Python SDK. A malformed endpoint throws a `TypeError`
  when the client is instrumented.

## [1.13.0] - 2026-12-14

### Added

- `enforceOutput()`: checks the agent's output before it is returned (canary
  in any encoding, protected-text overlap, credentials in the output and in
  proposed tool-call arguments) against `POST /api/v1/policies/enforce-output`.
  Outages follow `enforcementOnOutage`; results are never cached.
- `guardStream()` and `StreamLeakError`: a streaming response is held back
  by `holdBackChars` so a complete canary is never yielded; a leak throws.
- `verifyVerdicts` option and `VerdictRejectedError`: the framework
  integrations verify each allow's verdict token with the exact action before
  running the tool. Off by default (one extra request per allowed action);
  when on, allow decisions are not cached.
- `toolCalls` on `enforcePolicy()` / `verifyVerdict()` and the `ToolCall`
  type: the calls the agent is about to make, with their arguments, so a
  `tool_invocation` policy's argument rules (a JSON Schema per tool) run
  before the tool does. Every framework integration now sends the tool's
  arguments this way (a JSON-object string, as LangChain passes it, is
  parsed). The arguments are part of the allow-cache key and of the verdict
  token. A server with an argument rule refuses a governed tool named only in
  `tools`, so integrators using argument rules need this version.

### Changed

- `verifyVerdict()` no longer returns `degraded`: the platform refuses a
  token it cannot check for replay (`reason: 'replay_check_unavailable'`).

### Deprecated

- Relying on the `enforcementOnOutage` default. It stays `fail_open` in 1.x
  and logs a one-time warning when unset; it becomes `fail_closed` in 2.0.
  Set it explicitly to keep the current behaviour.

## [1.12.2] - 2026-12-09

### Changed

- Releases are published from the public repository
  [execlave-ai/execlave-js-sdk](https://github.com/execlave-ai/execlave-js-sdk)
  with npm trusted publishing (no long-lived npm token) and carry an npm
  provenance attestation. No change to the SDK itself.

### Fixed

- Two tests only passed inside the Execlave monorepo (`Array.prototype.at`
  outside the SDK's TypeScript lib; a mock of the optional peer
  `socket.io-client` that was not installed). They now pass in the public
  repository too.

## [1.12.1] - 2026-12-09

### Fixed

- **`authorizeAgentCall` works when the server's FF_A2A_AUTH flag is on.**
  With the flag on, the server requires the caller's identity credential
  and refused every SDK call with 401, because the SDK had no way to send
  one. `AuthorizeCallOptions` gains `callerCredential` (the caller's
  `exe_agt_...` credential, from `getAgentCredential(callerAgentId)`),
  `message` and `payload` (scanned by the runtime guardrails when the flag
  is on). Each is sent only when set; with the flag off the server ignores
  them.

## [1.12.0] - 2026-12-09

### Added

- **LangChain.js agent middleware.** `execlaveMiddleware(exe, { agentId })`
  from `@execlave/sdk/integrations/langchain`, for agents built with
  `createAgent` (langchain 1.x). Each tool call is checked before the tool
  runs; a refusal reaches the model as an error `ToolMessage` ("Execlave
  policy blocked this tool call: ..."), or with `onRefusal: 'raise'` stops
  the run. `require_approval` waits for the reviewer. The tool's output is
  then scanned (`tool_output_scan`) before the model sees it
  (`scanToolOutputs: false` skips it). The JavaScript counterpart of the
  Python `ExeclaveMiddleware`.
- **OpenAI Agents SDK guardrails.** From
  `@execlave/sdk/integrations/openai-agents`: `execlaveToolGuardrail` (tool
  input), `execlaveToolOutputGuardrail` (tool output),
  `execlaveInputGuardrail` (the agent's input, run before the model) and
  `guardAgentTools(agent, exe, opts)`, which adds both tool guardrails to
  every function tool of an agent. Tool guardrails need `@openai/agents`
  0.4 or later.
- **`findEnforcementError(err)`** returns the governance error itself or the
  first one along its `cause` chain, for frameworks that wrap a refusal in
  their own error (LangChain's `MiddlewareError`).
- **MCP: tool descriptors and output scanning.** `instrumentMcpClient` sends
  each tool's descriptor with the check, taken from the client's own
  `listTools` results (listed once if the app never lists them), so
  `tool_integrity` policies catch a changed or unapproved tool. The tool
  result is scanned before it is returned; a blocked result throws like a
  blocked call. New options `serverName` (the `server` in descriptors;
  default: the name the server reports, else `'mcp'`) and
  `scanToolOutputs` (default true).
- **OpenAI chat: full request context.** `instrumentOpenAI` checks the
  latest user message with the earlier turns as `conversationHistory` and
  the current turn's tool results as `toolOutputs` (trimmed to the server's
  limits), and checks each tool call in the response before the app
  receives it (`checkToolCalls`, default true; a blocked call throws).
- The LangChain callback handler's chat-model check sends the conversation
  history with the latest user message.
- `enforceToolOutput` accepts `userId`.
- Heartbeats report `lastPolicyCheckAt` per agent: the time of the agent's
  last policy decision.
- `sdk-js/frameworks`: the integrations run against real installs of the
  oldest and newest supported LangChain.js, OpenAI Agents SDK and MCP SDK
  lines, with ESM and CommonJS consumers and a `tsc` type check.

### Changed

- **`ExeclaveTracingProcessor` no longer enforces by default; `enforce` is
  deprecated.** The Agents SDK catches every error a trace processor
  throws, so a refusal from the processor never stopped a tool. Use the
  guardrails above. `enforce: true` still sends the checks (recorded in
  Execlave) and logs a deprecation warning.
- **`instrumentOpenAI` checks the tool calls the model returns** (new, on by
  default with `enforce`). A call your policies block now throws before
  your code runs it. Pass `checkToolCalls: false` for the previous
  behaviour.
- The CrewAI adapter is deprecated: there is no official JavaScript CrewAI
  SDK. It keeps working.

### Fixed

- **The policy cache key covers tool descriptors and the end user.** With
  the policy cache on, a decision cached for one `userId` or one tool
  descriptor could be reused for another.

## [1.11.1] - 2026-12-09

### Fixed

- **`fail_closed` refuses a call whose policy check failed without a
  decision.** `enforcePolicy` threw a plain `ExeclaveError` for a 400, 401,
  404 or other 4xx from the enforcement endpoint, and every integration
  (`instrumentMcpClient`, `instrumentOpenAI`, `ExeclaveCallbackHandler`,
  `instrumentCrew`, `ExeclaveTracingProcessor`, `recordLlmCall`,
  `recordToolCall`) logged any error that was not a halt decision and let the
  call run, whatever `enforcementOnOutage` said. With
  `enforcementOnOutage: 'fail_closed'`, `enforcePolicy` now throws
  `EnforcementCheckFailedError` (`EnforcementAuthError` for a 401 or a 403
  without a decision), and the integrations refuse on any unexpected error in
  their check with `EnforcementCheckFailedError` (the error is its `cause`).
  With `fail_open` they log and continue, as before; a 401 now throws
  `ExeclaveAuthError` (a subclass of the `ExeclaveError` thrown before).
- **A plan limit stops the call in every integration.** With
  `planLimitBehavior: 'fail_closed'`, `enforcePolicy` threw
  `PlanLimitExceededError`, which the integrations swallowed as a failed
  check under `enforcementOnOutage: 'fail_open'`. It now throws
  `EnforcementPlanLimitError`, a `PlanLimitExceededError` (existing handlers
  still catch it) that `isEnforcementError` treats as a halt decision. Trace
  submission keeps throwing the plain `PlanLimitExceededError`.

### Added

- `EnforcementCheckFailedError`, `EnforcementAuthError` and
  `EnforcementPlanLimitError` exports, and the read-only
  `Execlave.enforcementOnOutage` getter.

## [1.11.0] - 2026-12-01

### Added

- `enforcePolicy({ ..., userId })` names the end user the call acts for, the
  same identifier traces carry as the user ID. The violations and approval
  requests the call raises record it, so an end-user erasure in the dashboard
  reaches them even when no trace follows (a refused call). Sent only when
  non-empty: an empty ID names no end user, and sending it would make the server
  refuse the call. It needs a server that accepts the field: Execlave cloud
  does; an older self-hosted server answers 400.

### Fixed

- **Prompt helpers on `Agent`** match the API again. `deployPrompt` sent
  `null` for every option it was not given, which the API refuses (400);
  it now sends only the fields that have a value. `promoteToProduction`
  sent `requireApproval` and `deploymentNotes`, which the API refuses (400);
  it now sends only the environment, and both options are deprecated and
  ignored (a version is always approved before it deploys).
  `getCurrentPrompt` asked for `deployed=true` and looked for `isDeployed`,
  neither of which exists, so it always returned `null`; it now returns the
  version with `isActive`.
- **`PromptVersionData`** now has the fields the API returns
  (`promptTemplate`, `systemMessage`, `isActive`, `deploymentEnvironment`,
  `temperature`, `maxTokens`, `otherParams`, `changeSummary`). The old
  `promptContent`, `systemPrompt`, `modelParameters` and `isDeployed` were
  never returned by the API and are removed.

## [1.10.1] - 2026-11-21

### Fixed

- **`reportToolBaseline`** returns the pinned baseline record again. The tool-integrity
  baseline endpoint now answers `{ data: baseline }`, and 1.10.0 returned that
  wrapper as-is, so reading the baseline's `id` gave nothing. Both the wrapped
  and the bare response (older self-hosted servers) are accepted, so the SDK
  works with either server version.

## [1.10.0] - 2026-11-13

An agent can authenticate with its cloud workload identity instead of an API
key.

### Added

- **`credentialProvider`** config option: a function returning a fresh token
  from your identity provider (for Microsoft Entra, an access token for the
  Execlave API app, for example from `@azure/identity`). The SDK exchanges it
  at `POST /agent-credentials/exchange` for a short-lived `exe_agt_` API
  credential, caches it, exchanges again 60 seconds before it expires, and
  sends it as `Authorization: Bearer`. No long-lived Execlave secret is
  stored with the agent. The agent must be bound to the workload identity
  first (see the IAM binding docs).
- With `credentialProvider`, `registerAgent()` creates nothing: it names the
  bound agent in this client. One client authenticates as exactly one agent.
  The credential works on the agent's own calls: `enforcePolicy`, traces and
  their resolutions, heartbeat, status poll, approvals, `authorizeAgentCall`,
  `getAgentCredential`, bypass reports and the WebSocket control channel.
  Other calls (for example `discoverAgents`, `checkUsage`, prompt management)
  need an API key.

### Changed

- With `credentialProvider`, a token the exchange refuses makes
  `enforcePolicy` throw `ExeclaveAuthError`; it never fails open. An exchange
  or identity provider that cannot be reached is an outage and follows
  `enforcementOnOutage`.
- `credentialProvider` cannot be combined with `apiKey` or `mode: 'otlp'`, and
  `EXECLAVE_API_KEY` is ignored when it is set.

### Fixed

- `agent.status_updated` events from the WebSocket channel now update the
  matching agent's `status`. The event names the agent by its internal ID,
  which the lookup did not use.

### Requires

- An Execlave platform with agent API credentials (the managed platform has
  them since 2026-11-13).

## [1.9.1] - 2026-10-12

Security release: LangChain enforcement and client-side privacy now cover
structured input. Recommended for everyone using the LangChain integration or
`privacy.enabled`.

### Security

- **LangChain chains with structured input are now enforced.** A root chain whose
  input was a message array or a nested state object yielded no text to enforce,
  skipped its policy check, and was still recorded as enforced, so the model calls
  beneath it skipped theirs too. Text nested in arrays and objects is now read, and
  a chain is recorded as enforced only when its check ran. Inputs that are flat
  strings behave exactly as before.
- **LangChain tool calls seal their full input**, as the MCP, CrewAI and OpenAI
  adapters already did, so the authorization certificate covers the arguments and
  not only the text sent to the classifier.
- **Client-side privacy covers structured payloads.** Scrubbing now redacts PII in
  arrays, nested objects and numbers (it handled only strings and the top-level
  strings of a flat object), never modifies your own objects, and drops content it
  cannot scrub safely. `pii_scrubbed` is set from a re-scan of what is sent, so it
  is `false` when something detectable remains. The built-in injection scan reads
  structured input the same way.
- **Credit.** Reported by Dicky Mulia Fiqri under coordinated disclosure. Affects
  1.9.0 and earlier.

## [1.9.0] - 2026-10-02

A trace the platform refuses now reaches your application.

### Added

- **`onTraceRejected`** config handler. Called after a flush with the traces
  the platform refused to store, each with `traceId`, `code` and `message`.
- **`flush()` resolves with `{ sent, rejected, undelivered }`** instead of
  nothing. `rejected` lists refused traces; `undelivered` counts traces dropped
  without an answer (retries exhausted, or the trace quota is used up).
- Exported types `TraceRejection` and `FlushResult`.

### Fixed

- **A refused trace was silent in production.** Traces are sent in the
  background; a refusal was only a debug log, and a per-trace refusal inside an
  accepted batch was not read at all. With no `onTraceRejected` handler a
  refusal now goes to `console.error` whether or not `debug` is on.

### Why it matters now

Agents can be set to outcome strictness `strict`. The platform then refuses a
trace that claims `success` without evidence that the effect happened
(`code: 'OUTCOME_EVIDENCE_REQUIRED'`). The SDK never resends such a trace as
something else. Send `effectEvidence` with basis `read_back` or `callback`, or
report `effect_unconfirmed`.

## [1.8.1] - 2026-09-24

Error traces no longer take their batch down with them.

### Fixed

- **`trace.finish('error', message)` without an error type no longer loses
  traces.** The documented call omitted `errorType`; the platform rejected such
  a trace, which failed the whole ingest batch (successful traces included), and
  the SDK then retried and dropped it. Error traces now always carry a type and
  message: a missing or blank value becomes `UnspecifiedError` /
  `No error message provided`, in both `finish` overloads. Passing a real type —
  `finish('error', err.message, err.name)` — is still recommended. The platform
  applies the same placeholders server-side, so older SDK versions are covered
  too once your platform is updated.
- **Permanent ingest rejections are not retried.** A 4xx response other than
  408/429 now drops that chunk immediately with a single error log naming the
  status and the server's reason, instead of retrying a payload that cannot
  succeed. 408, 429, 5xx and network errors are retried as before.

## [1.8.0] - 2026-09-21

Enforcement bypasses now reach the platform's audit trail, and traces can carry
evidence about an action's effect.

### Added

- **Effect evidence on traces.** `trace.finish({ status, effectEvidence })`
  attaches an `EffectEvidence` (`basis`: `read_back` | `callback` |
  `acknowledgement` | `none`, plus optional `acknowledgementId`, `effectRef`,
  `confirmedAt`, `detail`) so a trace whose effect could not be confirmed says
  how the SDK knows what it claims. `acknowledgement` means the target accepted
  the request, not that it performed it; only `read_back` and `callback` are
  confirmation. The positional `finish(status, errorMessage, errorType)` form is
  unchanged.
- **`client.resolveTrace(traceId, { resolvedStatus, basis, ... })`** records a
  later observation about an unconfirmed trace. It appends to the trace's
  resolution ledger and never rewrites the original outcome.
- **Enforcement bypasses are now reported to the platform.** Until now
  `onEnforcementBypassed` told only the caller's own process, so the audit trail
  could not tell "every call was governed" from "the SDK lost contact for two
  hours". The SDK now sends each bypass to `POST /api/v1/sdk/bypass-windows`,
  where it is recorded as `enforcement.bypassed` in the org's audit chain.
  - Bypasses are coalesced into windows per (agent, reason) and only closed
    windows are sent: a window closes when the agent gets a governed decision,
    after 60 s without a bypass, or after 15 min. A long outage is many
    records, never one mutable one.
  - Reporting is off the enforcement path: it runs from an unref'd timer, retries
    with backoff (10 s, doubling to 5 min), and never delays or throws into an
    `enforcePolicy` call. Shutdown makes one bounded (3 s) attempt.
  - Unacknowledged windows are kept in a bounded buffer (500). If an outage
    outlasts it the oldest is dropped, and the loss itself is reported so the
    trail says "N bypasses were not reported" instead of staying silent.
  - Each window carries a client-generated `windowId`, so a retry after a lost
    response is idempotent.
  - **On by default.** Set `reportBypassesToPlatform: false` to keep only the
    local `onEnforcementBypassed` callback. The callback is unchanged and fires
    once per bypass regardless.
  - Requires a backend that has the endpoint. Against an older backend (404) the
    windows are kept and retried at the backoff ceiling; nothing else is affected.
  - Text sent to the platform is made storable first: a lone UTF-16 surrogate
    (for example from cutting a message mid-emoji) or NUL would make the server's
    audit write fail, and an empty `agentId` would get the whole report rejected.
    The first two are replaced with U+FFFD (a cut never splits an emoji), the
    last is sent as `unknown`.
  - A process crash during an outage loses the unsent in-memory buffer; nothing
    is spooled to disk.

### Fixed

- **A fail-open plan-limit allow now carries `source: 'fail_open_plan_limit'`**
  on the returned `EnforceResult`. It was the only fail-open allow without a
  `source`, so a caller could not tell it from a governed allow, and the
  matching `EnforcementBypassEvent.source` had no result counterpart to
  correlate with. The `EnforceResult.source` doc now lists all four fail-open
  sources.

## [1.7.0] - 2026-08-03

Production audit remediation: enforcement bypass visibility, strict schema
validation, LangChain cross-version compatibility, and approval certificate
verification evidence.

### Added

- **`onEnforcementBypassed` config option** — register a callback that fires on
  every ungoverned execution (network error, server error, circuit breaker open,
  fail-open allow). Each event carries `reason`, `agentId`, `timestamp`, and
  optional `status`/`message`, so the ungoverned window is observable even when
  the governance plane is down.
- **`EnforcementBypassEvent` and `EnforcementBypassReason` types** exported for
  strongly-typed listener implementations.
- **Approval certificate verification evidence** in compliance reports —
  `verifiedAtExecution` and `verifiedAt` fields on certificate inventory items,
  plus summary counts (verified vs unverified).
- **`alert_on_unverified_execution`** per-policy setting (default on) raises an
  `approval.execution_unverified` audit event and notification when an approved
  action's certificate is never verified within the grace window.
- **Server-Timing header** on the enforce endpoint — `enforce;dur=<ms>` for
  client-side latency attribution without adding instrumentation overhead.
- **CI enforcement-latency guard** — the build fails if p95 enforcement latency
  exceeds 0.5ms (measured by the bench-enforce-e2e suite).

### Fixed

- **Strict schema validation on all 78 request schemas** — unknown fields now
  produce a `400` rather than being silently dropped. A regression guard test
  prevents `.strict()` from being accidentally removed.
- **LangChain integration cross-version compatibility** — `resolveParentRunId`
  now discriminates on `runType` vocabulary instead of assuming UUID-shaped run
  IDs, fixing breakage with custom run ID formats. Peer dep widened to
  `>=0.3.0 <2.0.0`.
- **Semantic classifier fast-path** was unreachable for `action_type: 'general'`
  (the default from enforce). Fixed: confident-safe exit now covers all action
  types that lack dangerous context, reducing median classify time from 5.5s to
  ~300ms.
- **XSS sanitizer no longer corrupts CEL expressions** — the `on\w+\s*=` markup
  pattern matched inside `environment ==`; markup patterns now only apply when
  `<` is present in the value.
- **Injection detector regex semantics** — added `agent_directives_possessive`
  ambiguous rule with bounded regex execution to prevent ReDoS.
- **`custom` policy type rejected** — was creatable but inert (rule engine falls
  through to `default: return null`); now returns a validation error.
- **Format-string injection in log messages** — `formatLogMessage` now uses
  non-recursive `%s` substitution instead of vulnerable template interpolation.

### Changed

- Policy type count corrected from 20 to 19 across codebase and documentation.
- Trace schema field aliases (`inputData`→`input`, `outputData`→`output`,
  `estimatedCostUsd`→`costUsd`) accepted for backwards compatibility.
- Cost budget reconciliation: advisory enforcement uses discriminator field;
  FinOps aggregates default to production environment only.

## [1.6.0] - 2026-07-30

Enforcement-reliability hardening and expanded injection coverage, plus new
APIs for tool-output scanning and multi-turn evaluation.

### ⚠️ Upgrade note

- **`enforcePolicy()` now rejects unknown fields.** The server enforcement
  endpoint is now strict: a request carrying a field it does not recognize (for
  example, sending a tool name as `toolName` instead of the documented `tools`
  array) returns a `400` instead of being silently accepted. If you were relying
  on an unrecognized field being ignored, switch to the documented option names.

### Added

- **`enforceToolOutput(opts)`** — synchronously scan a tool's output _before_
  feeding it back to the model. Throws `PolicyBlockedError` when a block-mode
  `tool_output_scan` policy fires, so a poisoned or PII-laden tool result
  (indirect prompt injection) can be stopped before the agent consumes it.
- **`conversationHistory`** option on `enforcePolicy()` — pass recent turns so
  injection scanning runs over the combined conversation, catching an attack
  split across multiple turns (a "crescendo") that no single turn reveals.
- **`toolOutputs`** option on `enforcePolicy()`, plus `ConversationTurn` and
  `ToolOutput` exported types.

### Fixed

- **`enforcementOnOutage: 'fail_closed'` now blocks on the first failure.** It
  previously allowed the first calls of an outage through (the guarantee was
  gated on an internal circuit breaker that only trips after several failures),
  and re-leaked calls periodically during a sustained outage. It now raises
  `EnforcementUnavailableError` on every enforcement failure, as documented.
- **Server errors (5xx) now honor `enforcementOnOutage`.** A `502`/`503` — the
  common shape of an outage behind a proxy — previously bypassed the setting and
  threw a generic error the documented handler did not catch. It now routes
  through the same fail-open/fail-closed path as a network failure. Fail-open
  allows carry a `source` marker (`fail_open_network_error` /
  `fail_open_server_error`) so an ungoverned allow is distinguishable.
- **The kill switch is no longer bypassed by the local policy cache.** A paused
  agent could keep receiving cached `allow` decisions for up to the cache TTL;
  `enforcePolicy()` now skips the cache while the agent is paused and the cache
  is flushed the moment a pause is observed.
- **Framework adapters now enforce on their primary code path.** The LangChain
  handler previously enforced only on chain start, so a direct `model.invoke()`
  / `llm.invoke()` was traced but never gated; it now enforces at the LLM
  boundary (de-duplicated against an already-enforced parent run). The OpenAI
  Agents processor now enforces the agent's own input, not only tool calls.

Behavior change to note: after upgrading, block-mode policies will apply to
LangChain direct-invoke calls and OpenAI-Agents agent input that were previously
ungoverned. This is the intended behavior; review your policies if you relied on
those paths being unenforced.

## [1.5.0] - 2026-07-27

### Fixed

- **Certificate binding no longer stops at a hand-picked field list.** The
  OpenAI Chat adapter sealed only `{ model, messages }` into the approval
  certificate's action-binding digest — `tools`, `tool_choice`, `temperature`,
  and `response_format` could drift from what a human approved without ever
  invalidating the certificate. It now seals the **entire** request object via
  a new `sealFullRequest()` helper (exclusion-list, not inclusion-list: every
  field is covered by default, a field is only dropped by explicit, reviewed
  exclusion).
- **`sealForMetadata` no longer collapses an entire payload to a placeholder
  over one bad field.** Previously, a single non-serializable value anywhere
  in a metadata object (a circular reference, a callback, an `AbortSignal`)
  caused the _whole_ sealed value to fall back to a fixed placeholder string —
  identical at issuance and at re-execution, so certificate verification
  silently became a no-op for every other field in that payload. Sanitization
  is now per-field: only the offending field is replaced with an explicit
  `[unserializable:...]` marker.
- Added a structural contract test that fails the build if any adapter passes
  a hand-built, multi-field object literal to `sealMetadata`/
  `sealMetadataEntry` instead of a single already-complete value or
  `sealFullRequest(...)` — closing off the exact pattern that caused the
  OpenAI Chat gap from recurring in a future adapter.

## [1.4.0] - 2026-06-08

### Added

- **Optional HMAC request signing.** New `signRequests` config option (default
  `false`). When enabled, every request body is signed with HMAC-SHA256 keyed by
  the API key and sent with `X-Execlave-Timestamp` and `X-Execlave-Signature`
  (`sha256=<hex>`) headers. The server verifies the signature over the exact
  request bytes (`${timestamp}.${body}`) and rejects tampered or replayed
  requests. Defense-in-depth on top of TLS + API-key auth; opt-in and fully
  backward-compatible (unsigned requests are unaffected when the server has not
  made signing mandatory).

## [1.3.0] - 2026-06-03

### Added

- **Agent identity stamping.** New `stampIdentity` config option (default `false`).
  When enabled, the client issues and caches a short-lived RS256 `exe_agt_`
  credential per agent and attaches it to each trace on ingest (`agentCredential`
  field on `TracePayload`), so the platform can cryptographically stamp who
  produced the trace. Best-effort and non-breaking: if a credential cannot be
  issued, traces are still sent unstamped — stamping never blocks or drops ingest.
- **MCP tool-integrity surfaces.** Optional, backwards-compatible additions for
  MCP tool-supply-chain governance:
  - `toolDescriptor({ server, tool, descriptor, description? })` — computes the
    stable SHA-256 descriptor hash (canonical, key-order independent) used to pin
    and diff a tool.
  - `reportToolBaseline({ agentId, descriptors, reason? })` — pins the approved
    set of `(server, tool, descriptorHash)` tuples for an agent; re-pin with
    `reason: 'baseline_update'` after a reviewed tool update.
  - `enforcePolicy()` accepts an optional `toolDescriptors` array that is diffed
    against the agent's pinned baseline at runtime.
  - New `ToolIntegrityError` (extends `PolicyBlockedError`) is thrown when an
    enforcement is denied by a `tool_integrity` policy. `ToolDescriptorInput` and
    `ReportToolBaselineOptions` are exported from the type surface. Callers that
    do not use these fields are unaffected.

### Changed

- No telemetry. The SDK does not phone home, emit anonymous usage events, or
  fetch remote configuration. Every network call goes to the Execlave backend
  URL configured by the caller.

## [1.2.1] - 2026-05-29

### Added

- **AI Agent Management Platform (AMP) surfaces.** Optional, backwards-compatible
  additions for the governance features:
  - `registerAgent()` accepts an optional `autonomyLevel`
    (`observe` | `advise` | `act_with_approval` | `autonomous`) that maps the
    agent onto a tiered-governance template.
  - New `reportAgentMetadata()` method that records a version snapshot in the
    agent registry (`versionLabel` / `gitCommit` / `deployedAt` / `notes` /
    `activate`) — call it from a deploy pipeline to build version history for
    diff/rollback.
  - `AutonomyLevel` and `ReportAgentMetadataOptions` exported from the type
    surface. Callers that do not set these fields are unaffected.

## [1.2.0] - 2026-05-28

### Added

- **Framework integration modules** (tree-shakeable, opt-in via
  `@execlave/sdk/integrations`): Model Context Protocol (MCP) wrapper and an
  OpenAI Chat Completions wrapper that route tool calls / completions through
  policy enforcement and trace ingestion without changing the host app's call
  sites.

## [1.1.5] - 2026-05-05

### Added

- `ValidatorDeniedError` (extends `PolicyBlockedError`) for programmatic handling
  of denials originating from a Custom Validator (BYOV). The `fromViolations()`
  factory returns a `ValidatorDeniedError` when any violation is validator-sourced
  and a plain `PolicyBlockedError` otherwise, so existing `catch` sites keep working.

### Fixed

- `http://api.execlave.com` is normalized to `https://api.execlave.com` so
  POST-based calls are not downgraded to GET by an HTTP-to-HTTPS redirect.
- Policy enforcement cache keys now include environment to avoid reusing a
  development response for production, or vice versa.

## [1.1.4] - 2026-05-05

### Fixed

- `registerAgent()` now handles agent responses wrapped as `{ data: [...] }`
  by selecting the matching `agentId` instead of passing the list into `Agent`.
- `enforcePolicy()` docs/types now explicitly allow either the registered
  external `agentId` or the internal agent UUID, matching the backend
  `/policies/enforce` contract.

## [1.0.0] — 2026-04

### Added

- Initial public release of `@execlave/sdk`.
- `ExeclaveClient` with policy enforcement (`enforce`), trace ingestion
  (`ingestTrace`), and agent registration (`registerAgent`).
- TypeScript type definitions shipped alongside the compiled JavaScript.
- Zero runtime dependencies beyond `node:fetch`.
- Works in Node.js 18+ and modern browsers.
- Support for API keys via the `exe_` / `exe_test_` prefix.

### Security

- TLS certificate verification is always enabled and cannot be disabled via
  a flag. Callers who need to target a self-signed local environment must
  configure `NODE_TLS_REJECT_UNAUTHORIZED` at the process level and accept
  the risk explicitly.

[Unreleased]: https://github.com/rishitmavani/agentguard/compare/sdk-js-v1.3.0...HEAD
[1.3.0]: https://github.com/rishitmavani/agentguard/compare/sdk-js-v1.2.1...sdk-js-v1.3.0
[1.2.1]: https://github.com/rishitmavani/agentguard/compare/sdk-js-v1.2.0...sdk-js-v1.2.1
[1.2.0]: https://github.com/rishitmavani/agentguard/compare/sdk-js-v1.1.5...sdk-js-v1.2.0
[1.1.5]: https://github.com/rishitmavani/agentguard/compare/sdk-js-v1.1.4...sdk-js-v1.1.5
[1.1.4]: https://github.com/rishitmavani/agentguard/compare/sdk-js-v1.1.3...sdk-js-v1.1.4
[1.0.0]: https://github.com/rishitmavani/agentguard/releases/tag/sdk-js-v1.0.0
