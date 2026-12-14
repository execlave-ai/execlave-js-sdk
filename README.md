# @execlave/sdk

Official JavaScript/TypeScript SDK for the [Execlave](https://www.execlave.com) AI agent governance platform.

[![npm version](https://img.shields.io/npm/v/@execlave/sdk.svg)](https://www.npmjs.com/package/@execlave/sdk)
[![npm downloads](https://img.shields.io/npm/dm/@execlave/sdk.svg)](https://www.npmjs.com/package/@execlave/sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-execlave.com-0a84ff.svg)](https://www.execlave.com/docs)

> **Framework integrations** — drop-in handlers for [LangChain](https://www.execlave.com/docs/integrations/langchain), the [OpenAI Agents SDK](https://www.execlave.com/docs/integrations/openai-agents), [CrewAI](https://www.execlave.com/docs/integrations/crewai), the [OpenAI Chat Completions API](https://www.execlave.com/docs/integrations/openai-chat), and the [Model Context Protocol](https://www.execlave.com/docs/integrations/mcp), or see [all integrations](https://www.execlave.com/docs/integrations). [Get an API key](https://www.execlave.com/sign-up?utm_source=github&utm_medium=sdk&utm_campaign=js).

## Installation

```bash
npm install @execlave/sdk
```

## Quick Start

```typescript
import { Execlave, AgentPausedError, PolicyBlockedError } from '@execlave/sdk';

// Initialize the SDK
const exe = new Execlave({
  apiKey: 'exe_prod_xxx', // or set EXECLAVE_API_KEY env var
  environment: 'production',
});

// Register your agent (idempotent — call on startup)
const agent = await exe.registerAgent({
  agentId: 'my-chatbot',
  name: 'Customer Support Bot',
  type: 'chatbot',
  platform: 'custom',
});

// Canonical pattern: enforce policies BEFORE the LLM call, then trace it.
async function handleMessage(userQuestion: string) {
  const trace = exe.startTrace({ agentId: 'my-chatbot', sessionId: 'sess_123' });
  trace.setInput(userQuestion);

  try {
    // Pre-execution enforcement is SYNCHRONOUS and MUST run before the LLM call.
    // Throws PolicyBlockedError if a block-mode policy (e.g. prompt injection) fires.
    await exe.enforcePolicy({ agentId: 'my-chatbot', input: userQuestion });

    const answer = await llm.call(userQuestion);

    trace.setOutput(answer).setModel('gpt-4-turbo').setTokens(150, 300).setCost(0.012).finish();
    return answer;
  } catch (err) {
    if (err instanceof PolicyBlockedError) {
      trace.setOutput('[BLOCKED BY POLICY]').finish('error', err.message, 'PolicyBlockedError');
      return 'Your input was blocked by our content policies.';
    }
    if (err instanceof AgentPausedError) {
      trace.finish('error', err.message, 'AgentPausedError');
      return 'Service temporarily unavailable.';
    }
    trace.finish('error', String(err), err instanceof Error ? err.name : 'UnknownError');
    throw err;
  }
}

// Prompt management
const version = await agent.deployPrompt({
  promptTemplate: 'You are a helpful assistant. Answer: {question}',
  systemMessage: 'Be concise.',
  modelName: 'gpt-4-turbo',
  changeSummary: 'Improved conciseness',
});

// Graceful shutdown (flushes remaining traces)
await exe.shutdown();
```

> **Important:** tracing alone does NOT block LLM calls. Trace ingestion creates incidents post-hoc. To block requests before they reach the LLM, you MUST call `exe.enforcePolicy()` and handle `PolicyBlockedError` as shown above. The `enableInjectionScan` option only tags traces with an injection score — it does not block.

## Framework integrations

Each integration is a subpath export, so the base package pulls in no framework.

| Framework                                   | Import from                                | Enforcement                                                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LangChain.js (`createAgent`, langchain 1.x) | `@execlave/sdk/integrations/langchain`     | `execlaveMiddleware(exe, { agentId })` checks each tool call before it runs and scans its output before the model sees it. `ExeclaveCallbackHandler` traces the run.                                        |
| OpenAI Agents SDK (`@openai/agents` 0.4+)   | `@execlave/sdk/integrations/openai-agents` | `guardAgentTools(agent, exe, { agentId })` adds tool input and tool output guardrails to every function tool; `execlaveInputGuardrail` checks the agent's input. `ExeclaveTracingProcessor` traces the run. |
| OpenAI Chat Completions                     | `@execlave/sdk/integrations/openai-chat`   | `instrumentOpenAI(client, exe, { agentId })` checks each request (with the conversation history and tool results) and each tool call in the response.                                                       |
| Model Context Protocol                      | `@execlave/sdk/integrations/mcp`           | `instrumentMcpClient(client, exe, { agentId })` checks each `callTool` with the tool's descriptor before the server is contacted, and scans the result.                                                     |

With the LangChain middleware and the Agents guardrails, a refusal reaches the model as the reason, so it can tell the user or choose another action; with `onRefusal: 'raise'` the run stops instead. The OpenAI chat and MCP wrappers throw `PolicyBlockedError` (and the other errors below). The integrations run in CI against real installs of the oldest and newest supported version of each framework. Guides: [integrations](https://www.execlave.com/docs/integrations).

## Workload identity (no API key)

From 1.10.0 an agent running in Azure can authenticate with its Microsoft Entra
workload identity instead of an API key. Bind the agent to the identity first
([IAM binding docs](https://www.execlave.com/docs/governance/iam-binding)), then
pass a function that returns a fresh Entra token:

```typescript
import { DefaultAzureCredential } from '@azure/identity';
import { Execlave } from '@execlave/sdk';

const azure = new DefaultAzureCredential();
const exe = new Execlave({
  credentialProvider: async () =>
    (await azure.getToken('api://<API app client ID>/.default')).token,
});

// Names the bound agent in this client; creates nothing.
await exe.registerAgent({ agentId: 'support-bot', name: 'Support bot' });
```

The SDK exchanges the token for a short-lived `exe_agt_` API credential,
exchanges again a minute before it expires, and sends it as the bearer. One
client acts for exactly one agent. Enforcement, traces, heartbeats, the kill
switch (polling and WebSocket), approvals, `authorizeAgentCall`,
`getAgentCredential` and bypass reports work with it; `discoverAgents`,
`checkUsage`, `reportAgentMetadata`, `reportToolBaseline` and prompt management
need an API key. A token the exchange refuses makes `enforcePolicy` throw
`ExeclaveAuthError` (never fail-open); an exchange or Entra outage follows
`enforcementOnOutage`. Not available with `apiKey` or `mode: 'otlp'`.

## Configuration

| Option                     | Type                              | Default                    | Description                                                                                                                                                                                                                                                                                                      |
| -------------------------- | --------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                   | `string`                          | `EXECLAVE_API_KEY` env     | API key (`exe_prod_xxx`). Not used with `credentialProvider`                                                                                                                                                                                                                                                     |
| `credentialProvider`       | `() => string \| Promise<string>` | --                         | Authenticate as one agent with an identity provider token instead of an API key; see [Workload identity](#workload-identity-no-api-key). 1.10.0+                                                                                                                                                                 |
| `baseUrl`                  | `string`                          | `https://api.execlave.com` | Execlave API URL                                                                                                                                                                                                                                                                                                 |
| `environment`              | `string`                          | `production`               | Deployment environment                                                                                                                                                                                                                                                                                           |
| `asyncMode`                | `boolean`                         | `true`                     | Buffer traces for background flush                                                                                                                                                                                                                                                                               |
| `batchSize`                | `number`                          | `100`                      | Max traces per flush batch                                                                                                                                                                                                                                                                                       |
| `flushIntervalMs`          | `number`                          | `10000`                    | Background flush interval                                                                                                                                                                                                                                                                                        |
| `debug`                    | `boolean`                         | `false`                    | Enable debug logging                                                                                                                                                                                                                                                                                             |
| `enableControlChannel`     | `boolean`                         | `true`                     | Poll agent status for kill-switch                                                                                                                                                                                                                                                                                |
| `pollIntervalMs`           | `number`                          | `15000`                    | Status poll interval                                                                                                                                                                                                                                                                                             |
| `enableInjectionScan`      | `boolean`                         | `true`                     | Client-side injection scoring; tags traces with metadata. **Does NOT block LLM calls** — use a `block`-mode injection policy + `enforcePolicy()` to block.                                                                                                                                                       |
| `enforcementOnOutage`      | `string`                          | `fail_open`                | Behavior when a policy check cannot be made: `fail_open` allows the call, `fail_closed` refuses it (`EnforcementUnavailableError` when the API is unreachable, `EnforcementCheckFailedError` when the check fails without a decision). Left unset, the SDK warns once: the default becomes `fail_closed` in 2.0. |
| `onEnforcementBypassed`    | `(event) => void`                 | --                         | Called once for every call that ran without a server enforcement decision (network error, 5xx, circuit breaker open, or plan limit under fail-open).                                                                                                                                                             |
| `reportBypassesToPlatform` | `boolean`                         | `true`                     | Also record each ungoverned window (coalesced per agent and reason) in your organisation's audit log as `enforcement.bypassed`. Set `false` to keep only the local callback. Requires 1.8.0+ and a platform that supports it.                                                                                    |
| `onTraceRejected`          | `(rejections) => void`            | --                         | Called with each trace the platform refused (`{ traceId, code?, message }`), for example `OUTCOME_EVIDENCE_REQUIRED` for a strict agent. A refused trace is never resent. Without a handler the SDK writes to `console.error`. 1.9.0+.                                                                           |
| `policyCacheTtlMs`         | `number`                          | `60000`                    | TTL for cached policy decisions                                                                                                                                                                                                                                                                                  |

## API Reference

### `Execlave`

- `ping()` — Check API connectivity
- `registerAgent(opts)` — Register an AI agent. Accepts an optional `autonomyLevel` (`'observe' | 'advise' | 'act_with_approval' | 'autonomous'`) that maps the agent onto a tiered-governance template.
- `reportAgentMetadata(opts)` — Record a version snapshot in the agent registry (`versionLabel`, `gitCommit`, `deployedAt`, `notes`, `activate`). Optional; call from your deploy pipeline on each release to build a version history for diff/rollback.
- `enforcePolicy(opts)` — **Synchronous pre-execution policy check.** Call this BEFORE every LLM invocation. Throws `PolicyBlockedError` on a block-mode violation (`ValidatorDeniedError` when the denial came from a Custom Validator), `AgentPausedError` if the agent is kill-switched, `EnforcementUnavailableError` only when configured `fail_closed`. `opts`: `{ agentId, input, model?, metadata? }`. An allow the server produced while a check layer was unavailable under a `fail_open` policy carries `degraded: string[]` (for example `['semantic_classifier_unavailable']`); it is still an allow, and the server audits it as `enforcement.degraded_allow`. Policies created from 2026-12-09 default to `fail_closed`, so such allows come only from policies explicitly set to `fail_open`.
- `startTrace(opts)` — Start a manual trace (post-hoc; does not block)
- `wrap(fn, opts)` — Wrap a function with automatic tracing
- `checkAgentStatus(agentId?)` — Get agent status
- `flush()` — Flush buffered traces. Resolves to `{ sent, rejected, undelivered }` (1.9.0+): `rejected` lists traces the platform refused and did not store.
- `resolveTrace(traceId, { resolvedStatus, basis, effectRef?, acknowledgementId?, detail?, observedAt? })` — Append a later observation about a trace whose effect was unconfirmed. Never rewrites the trace.
- `shutdown()` — Flush and shut down

### Errors

- `PolicyBlockedError` — A block-mode policy fired. Has a `violations: PolicyViolation[]` field with `policyType`, `policyName`, `severity`, `message`, `enforcementMode`.
- `ValidatorDeniedError` — Extends `PolicyBlockedError`; raised when the denial originated from a Custom Validator (BYOV). Existing `catch (err instanceof PolicyBlockedError)` blocks keep working.
- `AgentPausedError` — Agent is kill-switched.
- `EnforcementUnavailableError` — Enforcement API unreachable AND `enforcementOnOutage: 'fail_closed'`.
- `EnforcementCheckFailedError` — The check reached the API but failed without a decision (400, 404, or an unexpected error inside an integration's check) AND `enforcementOnOutage: 'fail_closed'`. `EnforcementAuthError` for a 401 or a 403 without a decision. 1.11.1+.
- `EnforcementPlanLimitError` — Extends `PlanLimitExceededError`; thrown by `enforcePolicy` when the plan limit is reached AND `planLimitBehavior: 'fail_closed'`. A halt decision for `isEnforcementError`. 1.11.1+.
- `findEnforcementError(err)` — Returns the governance error itself, or the first one along its `cause` chain, else `undefined`. For frameworks that wrap a refusal in their own error (LangChain.js rejects with a `MiddlewareError` whose `cause` is the refusal). `isEnforcementError(err)` tests one error. 1.12.0+.

### `Agent`

- `deployPrompt(opts)` — Submit a new prompt version (starts `pending`; an admin approves it)
- `promoteToProduction(versionId)` — Deploy an approved version to production (admin)
- `rollbackToVersion(versionNumber, reason)` — Roll back to an earlier approved or deployed version (admin)
- `getCurrentPrompt()` — Get the active (deployed) prompt version, or `null`
- `listPromptVersions()` — List all versions
- `refreshStatus()` — Refresh agent status
- `isPaused` — Whether agent is kill-switched

### `Trace`

- `setInput(data)` — Set input data (chainable)
- `setOutput(data)` — Set output data (chainable)
- `setModel(name)` — Set model name (chainable)
- `setTokens(prompt, completion)` — Set token counts (chainable)
- `setCost(usd)` — Set cost (chainable)
- `addMetadata(meta)` — Add metadata (chainable)
- `finish(status?, error?, errorType?)` — Submit the trace
- `finish({ status, errorMessage?, errorType?, effectEvidence? })` — Submit with evidence of the action's effect (1.8.0+)

## Action-bound verdict tokens

An allow from `enforcePolicy` carries `verdictToken`, a signed, single-use token (≈30 s) bound to the
agent, tool, input, metadata and tools list that were checked. Present it immediately before the
side-effecting call; a different action, an expired token or a replay is refused:

```typescript
const verdict = await exe.enforcePolicy({ agentId, input, tools: ['send_email'], metadata });
// ...build the exact call...
const check = await exe.verifyVerdict({ token: verdict.verdictToken!, agentId, input, tools: ['send_email'], metadata });
if (!check.valid) throw new Error(`verdict refused: ${check.reason}`); // action_mismatch | expired | replayed | ...
await sendEmail(...);
```

Other refusals: `replay_check_unavailable` (the replay store, Redis, could not record the use, so the
token is refused rather than accepted unchecked), `agent_mismatch`, `tenant_mismatch`,
`bad_signature`, `malformed`. The server records every refusal as `enforcement.verdict_rejected` in
the audit log. `verdictToken` is absent only when the deployment has no token key
(`VERDICT_TOKEN_SECRET`); that allow then carries `degraded: ['verdict_token_unavailable']` and is
audited as a degraded allow.

**Let the framework integrations do it.** With `verifyVerdicts: true` every adapter (LangChain,
OpenAI Agents, CrewAI, MCP, OpenAI chat) verifies the allow with the exact action before it runs the
tool, and allow decisions are no longer cached (a token is single use):

```typescript
const exe = new Execlave({ apiKey, verifyVerdicts: true, enforcementOnOutage: 'fail_closed' });
```

A refused token throws `VerdictRejectedError` (an `EnforcementHaltError`). When the verification
cannot run (network, 5xx) or the allow carried no token, the action follows `enforcementOnOutage`:
`fail_closed` throws `EnforcementCheckFailedError`; `fail_open` reports a bypass and returns
`{ allowed: true, source: 'fail_open_verdict_check' }`. Off by default: it adds one request per
allowed action. Without it, call `verifyVerdict` yourself as above and set `policyCacheTtlMs: 0`,
because a cached allow returns an already-used token.

## Output-side leak prevention (canary + stream guard)

Check every output before it is returned. `enforceOutput` runs the server's output-side
policies (`output_classifier`: canary in any encoding, 5-gram overlap with protected text,
credential patterns in the output and in proposed tool-call arguments; plus `quality_threshold`
and `groundedness`) and throws `PolicyBlockedError` on a leak. Outages follow
`enforcementOnOutage` exactly like `enforcePolicy`.

```typescript
import { Execlave, withCanary, guardStream, StreamLeakError } from '@execlave/sdk';

const { canary } = await exe.getAgentCanary(agentId); // agent UUID; derived per agent, never stored
const systemPrompt = withCanary(SYSTEM_PROMPT, canary); // appends "[internal reference: EXC-…]"

// Complete responses: check, then return.
const answer = await runModel(systemPrompt, userMessage);
await exe.enforceOutput({ agentId, output: answer, input: userMessage }); // throws on a leak
return answer;

// Streamed responses: guardStream holds back the last few hundred characters until the next
// chunk is checked, so a complete canary or credential never reaches the user; it throws
// StreamLeakError on a leak. It checks the canary, verbatim runs of protected text and (with
// detectSecrets) credentials — not the server's 5-gram overlap, so also call enforceOutput on
// the completed text.
for await (const chunk of guardStream(modelStream, {
  canaries: [canary],
  protectedTexts: [SYSTEM_PROMPT],
  detectSecrets: true,
})) {
  write(chunk);
}
```

Completed outputs recorded as traces are also checked after the fact (a violation, not a stopped
response). `getAgentCanary` throws `503 CANARY_UNCONFIGURED` on a deployment without a canary
secret.

## Effect evidence

An accepted request is not a performed action. Say how you know what you report, and report `effect_unconfirmed` when the target accepted but nobody saw it happen:

```ts
const job = await payments.refund(orderId, amount); // 202 + job id
trace.finish({
  status: 'effect_unconfirmed',
  effectEvidence: { basis: 'acknowledgement', acknowledgementId: job.id },
});

// Later, when you learn the outcome:
await exe.resolveTrace(trace.traceId, {
  resolvedStatus: 'success',
  basis: 'callback',
  acknowledgementId: job.id,
  effectRef: 'refund_8Hc2',
});
```

`basis` is `read_back` or `callback` (confirmation; needs `effectRef` or `acknowledgementId`), `acknowledgement` or `none` (not confirmation). An agent whose outcome strictness is `strict` has every `success` without `read_back` or `callback` evidence refused with `OUTCOME_EVIDENCE_REQUIRED`; handle it in `onTraceRejected`. See [Effect Confirmation](https://www.execlave.com/docs/governance/effect-confirmation).

## Zero Dependencies

This SDK has **zero runtime dependencies**. It uses Node.js built-in `http`/`https` modules for network requests.

## Legal

By using this SDK, you agree to the [Execlave Terms of Service](https://www.execlave.com/terms).

- [Privacy Policy](https://www.execlave.com/privacy)
- [Acceptable Use Policy](https://www.execlave.com/acceptable-use)
- [Responsible AI](https://www.execlave.com/responsible-ai)
- [Security](https://www.execlave.com/security)

## License

MIT — see [LICENSE](../LICENSE) for details.
