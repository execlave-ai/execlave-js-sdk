/**
 * Type definitions for the Execlave SDK.
 */

export type Environment = 'development' | 'staging' | 'production';

export type AgentStatus = 'active' | 'paused' | 'inactive' | 'archived' | 'error';

export type TraceStatus =
  | 'success'
  | 'error'
  | 'timeout'
  | 'policy_blocked'
  | 'limit_exceeded'
  | 'flagged_for_review'
  | 'effect_unconfirmed';

export type AgentType =
  | 'autonomous'
  | 'conversational'
  | 'workflow'
  | 'data_processing'
  | 'monitoring'
  | 'chatbot'
  | 'copilot'
  | 'other';

export type AgentPlatform =
  | 'openai'
  | 'openai_assistants'
  | 'azure_openai'
  | 'anthropic'
  | 'langchain'
  | 'autogen'
  | 'crewai'
  | 'google'
  | 'aws'
  | 'azure'
  | 'huggingface'
  | 'custom'
  | 'other';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'deployed';

/** A trace the platform refused. It was not stored. */
export interface TraceRejection {
  /** The `traceId` the SDK sent. */
  traceId: string;
  /**
   * Machine-readable reason when the platform gives one, for example
   * `OUTCOME_EVIDENCE_REQUIRED` (a `success` without confirming evidence, for
   * an agent whose outcome strictness is `strict`).
   */
  code?: string;
  /** The platform's explanation. */
  message: string;
}

/** What happened to the traces of one `flush()`. */
export interface FlushResult {
  /** Traces the platform stored (or, in OTLP mode, handed to the exporter). */
  sent: number;
  /** Traces the platform refused. Not stored, not retried. */
  rejected: TraceRejection[];
  /** Traces dropped without an answer: retries exhausted, or the trace quota is used up. */
  undelivered: number;
}

export interface ExeclaveConfig {
  /**
   * API key (exe_xxx). Falls back to EXECLAVE_API_KEY env var. Not used, and
   * not read from the environment, when `credentialProvider` is set.
   */
  apiKey?: string;
  /**
   * Authenticate as one agent with workload identity federation instead of an
   * API key. Return a fresh token from your identity provider (for Microsoft
   * Entra: an access token for the Execlave API app, e.g. from
   * `@azure/identity`). The SDK exchanges it at
   * `POST /agent-credentials/exchange` for a short-lived `exe_agt_` API
   * credential, caches it, exchanges again shortly before it expires, and sends
   * it as `Authorization: Bearer`.
   *
   * The credential acts only for the agent bound to the token's subject, and
   * only on the agent's own data-plane calls (enforce, trace ingest and
   * resolutions, heartbeat, status poll, approvals, A2A authorize, own identity
   * credential, bypass-window reports, the WebSocket control channel).
   * `registerAgent()` then creates nothing: it names the bound agent locally.
   * Not supported together with `apiKey` or `mode: 'otlp'`.
   */
  credentialProvider?: () => string | Promise<string>;
  /** Base URL of the Execlave API. Defaults to https://api.execlave.com */
  baseUrl?: string;
  /** API version prefix (e.g. 'v1'). Defaults to 'v1'. Set to empty string or undefined for legacy /api paths. */
  apiVersion?: string;
  /** Deployment environment. Defaults to 'production'. */
  environment?: Environment;
  /** Buffer traces and flush in background. Defaults to true. */
  asyncMode?: boolean;
  /** Max traces in a single flush batch. Defaults to 100. */
  batchSize?: number;
  /** Background flush interval in ms. Defaults to 10000. */
  flushIntervalMs?: number;
  /** Enable debug logging. Defaults to false. */
  debug?: boolean;
  /** Enable background agent status polling. Defaults to true. */
  enableControlChannel?: boolean;
  /** Status poll interval in ms. Defaults to 15000. */
  pollIntervalMs?: number;
  /** Client-side PII scrubbing configuration. */
  privacy?: PrivacyConfig;
  /** Enable client-side prompt injection scanning. Defaults to true. */
  enableInjectionScan?: boolean;
  /**
   * HMAC-sign every request body with the API key (X-Execlave-Signature +
   * X-Execlave-Timestamp). Defense-in-depth + replay protection; the server
   * verifies opt-in. Defaults to false.
   */
  signRequests?: boolean;
  /** Transport mode: 'native' (REST API) or 'otlp' (OpenTelemetry). Default: 'native' */
  mode?: 'native' | 'otlp';
  /** OTLP exporter endpoint (required when mode is 'otlp'). Example: 'http://localhost:4317' */
  otlpEndpoint?: string;
  /** Behaviour when enforcement endpoint is unreachable. Default: 'fail_open'. */
  enforcementOnOutage?: 'fail_open' | 'fail_closed';
  /**
   * Called whenever the SDK allows an action WITHOUT a server enforcement
   * decision — i.e. every moment the agent ran ungoverned.
   *
   * Under `fail_open` (the default) an outage is invisible: the call returns
   * `allowed: true` and the only trace was a debug log, which is off in
   * production. That is precisely the window an auditor needs to know about,
   * so route this to your alerting or SIEM rather than to a log file.
   *
   * The handler is called synchronously and its exceptions are swallowed — a
   * faulty listener must never break the enforcement path.
   */
  onEnforcementBypassed?: (event: EnforcementBypassEvent) => void;
  /**
   * Called after a flush with the traces the platform refused to store.
   *
   * Traces are sent in the background, so the call that created a trace has
   * long returned when the platform refuses it. Without this handler the only
   * sign is a console.error line. The case to handle is
   * `code: 'OUTCOME_EVIDENCE_REQUIRED'`: the agent's outcome strictness is
   * `strict` and the trace claimed `success` without evidence that the effect
   * happened. The SDK never resends such a trace as something else; send
   * `effectEvidence` with basis `read_back` or `callback`, or report
   * `effect_unconfirmed`.
   *
   * The handler's exceptions are swallowed: a faulty listener must never
   * break the flush.
   */
  onTraceRejected?: (rejections: TraceRejection[]) => void;
  /**
   * Also report bypasses to the platform, so they appear in your organization's
   * tamper-evident audit log. Default: `true`.
   *
   * `onEnforcementBypassed` only tells YOUR process. Without a server-side record
   * the platform cannot distinguish "every call was governed" from "the SDK lost
   * contact for two hours", and an absent record reads as fully governed.
   *
   * Bypasses are coalesced into windows (one record per agent, reason and
   * outage stretch — not one per call) and sent in the background, never on the
   * enforcement path. Limits: windows are held in memory, so a process that
   * crashes mid-outage loses them; a very long outage overflows the buffer and
   * reports how much was dropped. Set `false` to keep only the local callback.
   */
  reportBypassesToPlatform?: boolean;
  /** Behaviour when a plan limit (402) is hit. Default: 'fail_open'.
   *  fail_open: log warning and allow execution to continue unmonitored.
   *  fail_closed: throw PlanLimitExceededError and block execution. */
  planLimitBehavior?: 'fail_open' | 'fail_closed';
  /** Heartbeat ping interval in ms. Default: 600_000 (10 min). */
  heartbeatIntervalMs?: number;
  /** TTL for cached policy decisions in ms. Default: 60_000 (60s). */
  policyCacheTtlMs?: number;
  /**
   * Verify each allow's verdict token before the framework integrations run
   * the tool (hardening W1). Off by default: it adds one request per allowed
   * action. When on, allow decisions are never cached (a token is single
   * use), a refused token throws `VerdictRejectedError`, and an allow that
   * came back without a token follows `enforcementOnOutage`.
   */
  verifyVerdicts?: boolean;
  /**
   * Attach a signed agent identity credential (exe_agt_) to each trace on ingest
   * so the platform can cryptographically stamp who produced it (p3 Agent Identity).
   * Default: false. Best-effort — if a credential cannot be issued (e.g. server
   * signing keys not configured) the trace is still sent, just unstamped.
   */
  stampIdentity?: boolean;
}

export interface PrivacyConfig {
  /** Enable PII detection and scrubbing. Defaults to false. */
  enabled: boolean;
  /** Fields to scrub. Defaults to ['input', 'output']. */
  scrubFields?: string[];
  /** Include SHA-256 hashes of PII in metadata. Defaults to true. */
  hashPii?: boolean;
}

/**
 * Tiered-governance autonomy level (Gartner, 2026). When declared on
 * registration and the server has tiered governance enabled, the platform
 * auto-applies the recommended control bundle for the level.
 */
export type AutonomyLevel = 'observe' | 'advise' | 'act_with_approval' | 'autonomous';

export interface RegisterAgentOptions {
  agentId: string;
  name: string;
  type?: string;
  platform?: string;
  environment?: Environment;
  description?: string;
  ownerEmail?: string;
  allowedDataSources?: string[];
  allowedActions?: string[];
  requiresHumanApprovalFor?: string[];
  tags?: string[];
  metadata?: Record<string, unknown>;
  /** Optional tiered-governance autonomy level. Omit to leave governance unchanged. */
  autonomyLevel?: AutonomyLevel;
}

export interface AgentCredential {
  credential: string;
  expiresAt: string;
  kid?: string;
}

/**
 * Options for {@link Execlave.reportAgentMetadata} (Phase 2.1, additive).
 * Records a deployment as a new agent version in the registry.
 */
export interface ReportAgentMetadataOptions {
  /** External agent id (the one passed to registerAgent). */
  agentId: string;
  /** Human-readable version label, e.g. "v2.1.0". */
  versionLabel?: string;
  /** Source-control commit for this deployment. */
  gitCommit?: string;
  /** When the deployment happened. Date or ISO string. */
  deployedAt?: Date | string;
  /** Free-form note attached to the version. */
  notes?: string;
  /** Mark this the active version (default false). */
  activate?: boolean;
}

export interface TraceOptions {
  /** An explicit trace ID. Auto-generated if omitted. */
  traceId?: string;
  /** Session grouping ID. */
  sessionId?: string;
  /** End-user identifier. */
  userId?: string;
  /** Override agent to attribute this trace to. */
  agentId?: string;
  /** Additional metadata. */
  metadata?: Record<string, unknown>;
  /** Free-form tags for filtering / grouping. */
  tags?: string[];
  /** Override the environment for this single trace. Defaults to client environment. */
  environment?: Environment;
  /** Parent trace ID — links this trace as a child of another (multi-step / agent-to-agent). */
  parentTraceId?: string;
  /** Span type (e.g. 'llm', 'tool', 'retrieval'). */
  spanType?: string;
}

export interface DeployPromptOptions {
  promptTemplate: string;
  systemMessage?: string;
  modelName?: string;
  modelParameters?: Record<string, unknown>;
  changeType?: 'major' | 'minor' | 'patch';
  changeDescription?: string;
  versionTag?: string;
  environment?: Environment;
  requireApproval?: boolean;
}

/** A prompt version as the API returns it (GET /prompt-versions). */
export interface PromptVersionData {
  id: string;
  agentId: string;
  versionNumber: number;
  versionTag?: string | null;
  promptTemplate: string;
  systemMessage?: string | null;
  modelName?: string | null;
  temperature?: number | null;
  maxTokens?: number | null;
  otherParams?: Record<string, unknown>;
  approvalStatus: ApprovalStatus;
  /** The version the agent runs now; at most one per agent. */
  isActive: boolean;
  deploymentEnvironment?: string | null;
  deployedAt?: string | null;
  changeSummary?: string | null;
  createdAt: string;
}

export interface AgentData {
  id: string;
  agentId: string;
  name: string;
  environment: string;
  status: AgentStatus;
  [key: string]: unknown;
}

/**
 * How the emitter knows what it is claiming about an action's effect.
 *
 * `acknowledgement` means the target said it accepted the request — NOT that
 * it performed it. Only `read_back` and `callback` are confirmation.
 */
export interface EffectEvidence {
  basis: 'read_back' | 'callback' | 'acknowledgement' | 'none';
  acknowledgementId?: string;
  effectRef?: string;
  confirmedAt?: string;
  detail?: string;
}

export interface TracePayload {
  traceId: string;
  agentId?: string;
  /**
   * Internal agent UUID. Set by the SDK when it authenticates with a federated
   * agent credential, because the platform matches such traces to the
   * credential's agent by UUID; the platform prefers it over `agentId`.
   */
  agentUuid?: string;
  sessionId?: string;
  userId?: string;
  timestamp: string;
  durationMs: number;
  status: TraceStatus;
  input?: unknown;
  output?: unknown;
  errorMessage?: string;
  errorType?: string;
  modelName?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  environment?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  parentTraceId?: string;
  spanType?: string;
  /** Signed agent identity credential (exe_agt_) attached when stampIdentity is on. */
  agentCredential?: string;
  /** Evidence backing the claimed status — required context for `effect_unconfirmed`. */
  effectEvidence?: EffectEvidence;
}

// ---------------------------------------------------------------------------
// Pre-Execution Policy Enforcement
// ---------------------------------------------------------------------------

export interface EnforcePolicyOptions {
  /** Registered external agentId (for example, "my-bot") or internal agent UUID. */
  agentId: string;
  /** The user/system input to evaluate. */
  input: string;
  /** Environment context. */
  environment?: Environment;
  /** Optional metadata for richer policy evaluation. */
  metadata?: Record<string, unknown>;
  /**
   * The end user this call acts for: the same identifier you send as a
   * trace's `userId` (at most 255 characters). The violations and approval
   * requests the call raises record it, so an end-user erasure in the
   * dashboard reaches them even when no trace follows (a refused call).
   * Sent only when non-empty. Needs a server that accepts it: Execlave cloud does; an older self-hosted
   * server answers 400.
   */
  userId?: string;
  /**
   * The session this call belongs to. A `tool_invocation` policy's data-flow
   * rules are scoped by it: a sink tool (send_email) is refused after a source
   * tool (read_customer) in the same session. Without it, the scope is the
   * agent. Sent only when non-empty; needs a server that accepts it.
   */
  sessionId?: string;
  /** Estimated cost of the execution (for budget policies). */
  estimatedCost?: number;
  /** List of tool names the agent intends to use (for action_approval policies). */
  tools?: string[];
  /**
   * The tool calls the agent is about to make, with their arguments. A
   * `tool_invocation` policy's argument rules check them before the tool runs,
   * and a governed tool named only in `tools` (without arguments) is refused.
   * The arguments are bound into the verdict token. Each call's arguments may
   * be at most 100 KB as JSON.
   */
  toolCalls?: ToolCall[];
  /**
   * Tool outputs to scan BEFORE they are fed back to the model — the
   * synchronous, preventive side of `tool_output_scan` (PII / injection in a
   * tool's return value). A block-mode policy throws `PolicyBlockedError`, so
   * the caller can stop a poisoned tool result from reaching the agent. Prefer
   * {@link Execlave.enforceToolOutput} for the common single-tool case.
   */
  toolOutputs?: ToolOutput[];
  /**
   * Recent conversation turns. When provided, injection scanning runs over the
   * combined recent user turns plus `input`, so an attack split across turns (a
   * "crescendo") is caught rather than passing because no single turn trips a
   * pattern. Only user-role turns are scanned server-side. Bounded to 50 turns.
   */
  conversationHistory?: ConversationTurn[];
  /**
   * MCP tool descriptors the agent intends to use, for `tool_integrity`
   * enforcement (descriptor pinning / poisoning detection). Each is diffed
   * against the agent's pinned baseline. Prefer {@link Execlave.toolDescriptor}
   * to build these (it computes the descriptor hash for you).
   */
  toolDescriptors?: ToolDescriptorInput[];
}

/** One tool call with its arguments, for argument rules (see {@link EnforcePolicyOptions.toolCalls}). */
export interface ToolCall {
  name: string;
  arguments?: unknown;
}

/** A single conversation turn for multi-turn injection scanning. */
export interface ConversationTurn {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

/** A tool result presented for pre-delivery output scanning. */
export interface ToolOutput {
  name: string;
  /** The tool's input/arguments, for context (optional). */
  input?: unknown;
  /** The tool's return value — scanned for PII / injection before use. */
  output: unknown;
}

/**
 * A tool descriptor presented for `tool_integrity` enforcement. `descriptorHash`
 * is a SHA-256 over the canonicalised tool definition; {@link Execlave.toolDescriptor}
 * computes it from a raw MCP tool object.
 */
export interface ToolDescriptorInput {
  server: string;
  tool: string;
  descriptorHash: string;
  /** Raw description text — scanned server-side for poisoning patterns. */
  description?: string;
  /**
   * SHA-256 (hex) of the endpoint this server was reached at (see
   * `serverIdentityOf`). A server pinned with an identity must present the
   * same one, so a server that only claims a trusted name is refused.
   */
  serverIdentity?: string;
}

/**
 * Options for {@link Execlave.reportToolBaseline} — pins the approved set of
 * MCP tool descriptors for an agent (the trusted baseline future calls are
 * diffed against).
 */
export interface ReportToolBaselineOptions {
  /** External agent id (the one passed to registerAgent) or internal UUID. */
  agentId: string;
  /** The approved descriptors to pin. */
  descriptors: Array<{
    server: string;
    tool: string;
    descriptorHash: string;
    descriptionHash?: string;
    /** Pin the server's identity too (`serverIdentityOf(endpoint)`). */
    serverIdentity?: string;
  }>;
  /** Set when re-pinning after a reviewed, legitimate tool update. */
  reason?: 'manual' | 'baseline_update';
}

export interface EnforceViolation {
  policyId: string;
  policyName: string;
  policyType: string;
  message: string;
  enforcementMode: string;
}

/** Why an action was allowed without a server enforcement decision. */
export type EnforcementBypassReason =
  | 'circuit_breaker_open'
  | 'network_error'
  | 'server_error'
  | 'plan_limit_exceeded';

/**
 * Emitted every time enforcement is bypassed and the action proceeds anyway.
 *
 * Deliberately structured rather than a log string: this is compliance
 * evidence — the record of when governance was not applied — and it needs to
 * be machine-routable to an alert or SIEM.
 */
export interface EnforcementBypassEvent {
  reason: EnforcementBypassReason;
  /** Matches `EnforceResult.source` where one is set, for correlation. */
  source: string;
  agentId: string;
  /** ISO-8601, so the ungoverned window can be reconstructed after the fact. */
  timestamp: string;
  /** Human-readable cause, when the SDK has one. */
  message?: string;
  /** Consecutive enforcement failures at the time of the bypass. */
  consecutiveFailures?: number;
  /** HTTP status, when the bypass followed a server response. */
  status?: number;
}

/** Options for `enforceOutput()` (hardening W4). */
export interface EnforceOutputOptions {
  agentId: string;
  /** The model's output, before it is returned to the user (≤ 200,000 chars). */
  output: string;
  /** The input that produced it (some output policies compare against it). */
  input?: string;
  environment?: 'development' | 'staging' | 'production';
  userId?: string;
  metadata?: Record<string, unknown>;
  /** Tool calls the output proposes; their arguments get the credential scan. */
  toolCalls?: Array<{ name: string; arguments?: unknown }>;
}

/** Result of `enforceOutput()`. A blocked output throws PolicyBlockedError instead. */
export interface EnforceOutputResult {
  allowed: boolean;
  decisionId?: string;
  /** Non-blocking (warn/monitor) findings. */
  violations?: EnforceViolation[];
  /** Checks that could not run under a fail_open policy (audited server-side). */
  degraded?: string[];
  /** Set when the SDK allowed WITHOUT a server decision (fail_open outage). */
  source?: string;
}

export interface EnforceResult {
  allowed: boolean;
  /**
   * `false` when the decision depends on earlier calls (a data-flow rule):
   * the SDK then never serves the same call from its allow cache.
   */
  cacheable?: boolean;
  violations?: EnforceViolation[];
  warnings?: EnforceViolation[];
  /**
   * Set by the server on an allow it produced while a check layer was missing
   * or failed under a `fail_open` policy — e.g. `semantic_classifier_unavailable`,
   * `evaluator_error:<policyId>`. Still an allow; the server audits it as
   * `enforcement.degraded_allow` under the same decisionId. Absent on a clean pass.
   */
  degraded?: string[];
  /**
   * Signed token binding this allow to the exact action (agent, tool, input,
   * metadata, tools) for ~30 s, single use. Present it with
   * `verifyVerdict()` right before executing the tool; a different action,
   * an expired token or a replay is refused server-side. Absent when the
   * deployment has no verdict-token key.
   */
  verdictToken?: string;
  verdictExpiresAt?: string;
  requiresApproval?: boolean;
  approvalRequestId?: string;
  certificate?: Record<string, unknown>;
  /**
   * Provenance of a locally-resolved decision. Set when the SDK returns
   * `allowed: true` WITHOUT a server enforcement decision — currently
   * `fail_open_network_error`, `fail_open_server_error`,
   * `fail_open_circuit_breaker` and `fail_open_plan_limit`. Absent on normal
   * server-sourced results. Lets callers distinguish a governed allow from an
   * ungoverned fail-open allow (e.g. to alert on "enforcement bypassed").
   * The Python SDK uses the same strings.
   */
  source?: string;
  semanticCheck?: {
    intent_safe: boolean;
    confidence: number;
    reasoning: string;
    injection_signals: string[];
    data_scope_anomaly: boolean;
    goal_alignment_score: number;
  };
}

// ---------------------------------------------------------------------------
// Agent-to-Agent Authorization
// ---------------------------------------------------------------------------

export interface AuthorizeCallOptions {
  callerAgentId: string;
  calleeAgentId: string;
  action: string;
  /**
   * The caller's identity credential (`exe_agt_...`, from
   * `getAgentCredential(callerAgentId)`). Required by the server when its
   * FF_A2A_AUTH flag is on (a call without it is refused with 401); ignored
   * otherwise.
   */
  callerCredential?: string;
  /** The message the caller sends; scanned by the runtime guardrails when FF_A2A_AUTH is on. */
  message?: string;
  /** Any JSON value; scanned when FF_A2A_AUTH is on and `message` is empty. */
  payload?: unknown;
}

export interface AuthorizeResult {
  authorized: boolean;
  grant?: {
    id: string;
    callerAgentId: string;
    calleeAgentId: string;
    allowedActions: string[];
  };
}

export interface DiscoveredAgent {
  id: string;
  agentId: string;
  name: string;
  capabilities: string[];
}

export interface UsageBucket {
  current: number;
  max: number;
}

export interface UsageStatus {
  plan: string;
  agents: UsageBucket;
  traces: UsageBucket;
  users: UsageBucket;
  policies: UsageBucket;
  upgradeUrl: string;
}
