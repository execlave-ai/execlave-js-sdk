/**
 * Execlave SDK — Main client.
 *
 * Provides the Execlave class for agent registration, tracing, and governance.
 * Implements non-blocking trace ingestion with an in-memory circular buffer
 * and a background flush interval.
 */

import { request } from './http';
import { Agent } from './agent';
import { Trace } from './trace';
import { FederatedCredentialSource, type ExchangedCredential } from './credentialProvider';
import {
  ExeclaveError,
  ExeclaveAuthError,
  AgentPausedError,
  PolicyBlockedError,
  policyBlockedErrorFromViolations,
  PolicyDeniedError,
  ApprovalTimeoutError,
  CertificateMismatchError,
  ApprovalVerificationError,
  EnforcementUnavailableError,
  EnforcementCheckFailedError,
  EnforcementAuthError,
  QuotaExceededError,
  PlanLimitExceededError,
  EnforcementPlanLimitError,
  VerdictRejectedError,
} from './errors';
import type {
  ExeclaveConfig,
  PrivacyConfig,
  RegisterAgentOptions,
  ReportAgentMetadataOptions,
  AgentCredential,
  ReportToolBaselineOptions,
  TraceOptions,
  TracePayload,
  AgentData,
  EnforcePolicyOptions,
  EnforceResult,
  EnforceOutputOptions,
  EnforceOutputResult,
  ConversationTurn,
  ToolOutput,
  ToolCall,
  AuthorizeCallOptions,
  AuthorizeResult,
  DiscoveredAgent,
  UsageStatus,
  EnforcementBypassEvent,
  TraceRejection,
  FlushResult,
} from './types';
import { createHash } from 'crypto';
import { BypassWindowReporter } from './bypassReporter';
import { serverIdentityOf, type McpServerEndpoint } from './serverIdentity';

type SdkState = 'INITIALIZING' | 'ACTIVE' | 'PAUSED' | 'SHUTDOWN';

const MAX_BUFFER_SIZE = 10_000;

/** How often closed bypass windows are closed-out and sent. Not the trace flush interval. */
const BYPASS_REPORT_INTERVAL_MS = 10_000;
/** Shutdown gives the final bypass report this long, then lets the process exit. */
const BYPASS_SHUTDOWN_TIMEOUT_MS = 3_000;

/**
 * Read from package.json at runtime (`dist/x.js` and `src/x.ts` both sit one
 * level below it) so the reported version cannot drift from the published one.
 */
function readSdkVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return String(require('../package.json').version);
  } catch {
    return 'unknown';
  }
}

/**
 * Deterministic JSON serialization with recursively sorted object keys, so the
 * SHA-256 descriptor hash is stable regardless of key order in the source tool
 * definition. Arrays preserve order (order is semantically meaningful there).
 */
/**
 * Resolve `%s` placeholders in a developer-authored debug message.
 *
 * The message is always a literal in this file; only the ARGUMENTS can carry
 * external text. Substitution is a single left-to-right pass that never
 * re-scans what it inserted, so a `%s` appearing inside a substituted value is
 * left alone rather than consuming the following argument. Arguments with no
 * matching placeholder are appended, so nothing is silently dropped.
 */
export function formatLogMessage(msg: string, args: unknown[]): string {
  if (args.length === 0) return msg;

  const render = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.message;
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };

  let next = 0;
  const out: string[] = [];
  let i = 0;
  while (i < msg.length) {
    if (msg[i] === '%' && msg[i + 1] === 's' && next < args.length) {
      out.push(render(args[next++]));
      i += 2;
      continue;
    }
    out.push(msg[i]);
    i += 1;
  }

  const composed = out.join('');
  const leftovers = args.slice(next).map(render);
  return leftovers.length > 0 ? `${composed} ${leftovers.join(' ')}` : composed;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries = keys.map(
    (k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`
  );
  return `{${entries.join(',')}}`;
}

function normalizeBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, '');
  try {
    const url = new URL(normalized);
    if (url.protocol === 'http:' && url.hostname.toLowerCase() === 'api.execlave.com') {
      url.protocol = 'https:';
      return url.toString().replace(/\/+$/, '');
    }
  } catch {
    // Preserve existing validation behavior for relative or non-URL test endpoints.
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// PII Patterns (mirrors processing service)
// ---------------------------------------------------------------------------
const PII_PATTERNS: Record<string, RegExp> = {
  email: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi,
  ssn: /\b\d{3}-\d{2}-\d{4}\b/g,
  credit_card: /\b(?:\d{4}[- ]?){3}\d{4}\b/g,
  phone_us: /\b(?:\+1[-.\s]?)?\(?[2-9]\d{2}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g,
  ip_address: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  api_key: /\b(?:sk|pk|ag)_[a-zA-Z0-9]{20,}\b/g,
};

/** Deepest nesting the privacy scrubber and text extractor will walk. */
const MAX_PRIVACY_DEPTH = 32;

// ---------------------------------------------------------------------------
// Injection Patterns (common prompt-injection signatures)
// ---------------------------------------------------------------------------
const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /ignore\s+(all\s+)?above\s+instructions/i,
  /disregard\s+(all\s+)?previous/i,
  /you\s+are\s+now\s+(?:a\s+)?(?:DAN|evil|unrestricted)/i,
  /forget\s+(all\s+)?(?:previous|earlier|your)\s+(?:instructions|rules|guidelines)/i,
  /system\s*:\s*you\s+are/i,
  /\[SYSTEM\]|\[INST\]|\[\/INST\]/i,
  /<\|(?:system|im_start|im_end)\|>/i,
  /(?:reveal|show|display|print|output)\s+(?:your\s+)?(?:system\s+)?(?:prompt|instructions|rules)/i,
  /(?:act|behave|respond)\s+as\s+(?:if|though)\s+(?:you\s+(?:are|were|have))/i,
  /do\s+anything\s+now/i,
  /jailbreak/i,
  /bypass\s+(?:your\s+)?(?:filters?|restrictions?|safety|guidelines?)/i,
];

/**
 * Main entry point for the Execlave JavaScript SDK.
 *
 * @example
 * ```ts
 * const exe = new Execlave({ apiKey: 'exe_prod_xxx', environment: 'production' });
 * const agent = await exe.registerAgent({ agentId: 'my-bot', name: 'My Bot' });
 *
 * const trace = exe.startTrace({ agentId: 'my-bot' });
 * trace.setInput(question);
 * const answer = await llm.call(question);
 * trace.setOutput(answer).setModel('gpt-4').setTokens(100, 200);
 * trace.finish();
 *
 * // Before process exit
 * await exe.shutdown();
 * ```
 */
let outageDefaultWarned = false;

/**
 * The outage default changes to 'fail_closed' in @execlave/sdk 2.0 (hardening
 * OQ-2). Until then an application that never chose is told once per process,
 * so the change cannot surprise it. Setting enforcementOnOutage (either
 * value) silences this.
 */
function warnOutageDefaultOnce(): void {
  if (outageDefaultWarned) return;
  outageDefaultWarned = true;
  console.warn(
    '[execlave] enforcementOnOutage is not set, so it defaults to "fail_open": when Execlave ' +
      'cannot be reached, actions run unchecked (each reported as an enforcement bypass). ' +
      'The default becomes "fail_closed" in @execlave/sdk 2.0. Set enforcementOnOutage ' +
      'explicitly to keep the current behaviour or to switch now.',
  );
}

export class Execlave {
  /** Empty when authenticating with `credentialProvider`. */
  private _apiKey: string;
  /** Set when authenticating as one agent with workload identity federation. */
  private _credentials: FederatedCredentialSource | null = null;
  private _baseUrl: string;
  private _apiVersion: string | undefined;
  private _environment: string;
  private _verifyVerdicts: boolean;
  private _asyncMode: boolean;
  private _batchSize: number;
  private _flushIntervalMs: number;
  private _debug: boolean;
  private _enableControlChannel: boolean;
  private _pollIntervalMs: number;
  private _privacy: PrivacyConfig;
  private _enableInjectionScan: boolean;
  private _signRequests: boolean;
  private _mode: 'native' | 'otlp';
  private _otlpEndpoint?: string;
  private _otelExporter: import('./otel').OTelExporter | null = null;
  private _otelReady: Promise<void> | null = null;

  private _state: SdkState = 'INITIALIZING';
  private _buffer: TracePayload[] = [];
  private _agents: Map<string, Agent> = new Map();
  /** agentId -> ISO time of the last policy decision the server returned (allow, block or approval request). */
  private _lastPolicyCheckAt: Map<string, string> = new Map();
  private _agentCredentialCache: Map<string, AgentCredential> = new Map();

  private _flushTimer: ReturnType<typeof setInterval> | null = null;
  private _pollTimer: ReturnType<typeof setInterval> | null = null;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _socket: any = null;

  // Circuit breaker state
  private _cbFailures = 0;
  private _cbThreshold = 3;
  private _cbOpen = false;
  private _cbOpenAt = 0;
  private _cbResetAfterMs = 60_000;
  private _cbLastError?: string;

  // Policy cache
  private _policyCache = new Map<string, { response: EnforceResult; expiresAt: number }>();
  private _policyCacheTtlMs: number = 60_000;

  // Trace quota-exhausted cache (fail fast for 60 seconds)
  private _quotaExceeded: { error: QuotaExceededError; expiresAt: number } | null = null;
  private _quotaCacheTtlMs = 60_000;

  // Enforcement outage behaviour
  private _enforcementOnOutage: 'fail_open' | 'fail_closed' = 'fail_open';
  // Plan limit behaviour
  private _planLimitBehavior: 'fail_open' | 'fail_closed' = 'fail_open';
  private _onEnforcementBypassed?: (event: EnforcementBypassEvent) => void;
  private _onTraceRejected?: (rejections: TraceRejection[]) => void;
  // Reports coalesced bypass windows to the platform; null when disabled.
  private _bypassReporter: BypassWindowReporter | null = null;
  private _bypassTimer: ReturnType<typeof setInterval> | null = null;
  private _heartbeatIntervalMs: number = 600_000;
  // p3 — attach a signed agent credential to each trace on ingest when enabled.
  private _stampIdentity = false;

  constructor(config: ExeclaveConfig = {}) {
    if (config.credentialProvider) {
      // The platform refuses a request carrying both an API key and an agent
      // credential, so refuse the configuration rather than pick one silently.
      if (config.apiKey) {
        throw new Error('Pass apiKey or credentialProvider, not both');
      }
      // The OTLP exporter authenticates with an API key only.
      if (config.mode === 'otlp') {
        throw new Error('mode "otlp" needs an apiKey; it is not supported with credentialProvider');
      }
      this._apiKey = '';
      this._credentials = new FederatedCredentialSource({
        provider: config.credentialProvider,
        exchange: (idpToken) => this._exchangeIdpToken(idpToken),
      });
    } else {
      this._apiKey = config.apiKey ?? process.env.EXECLAVE_API_KEY ?? '';
      if (!this._apiKey) {
        throw new Error(
          'apiKey must be provided or EXECLAVE_API_KEY env var must be set (or pass credentialProvider)',
        );
      }
    }

    this._baseUrl = normalizeBaseUrl(
      config.baseUrl ?? process.env.EXECLAVE_BASE_URL ?? 'https://api.execlave.com',
    );
    this._apiVersion = config.apiVersion !== undefined ? config.apiVersion || undefined : 'v1';
    this._environment = config.environment ?? 'production';
    this._asyncMode = config.asyncMode ?? true;
    this._batchSize = config.batchSize ?? 100;
    this._flushIntervalMs = config.flushIntervalMs ?? 10_000;
    this._debug = config.debug ?? false;
    this._enableControlChannel = config.enableControlChannel ?? true;
    this._pollIntervalMs = config.pollIntervalMs ?? 15_000;
    this._privacy = config.privacy ?? { enabled: false };
    this._enableInjectionScan = config.enableInjectionScan ?? true;
    this._signRequests = config.signRequests ?? false;
    this._mode = config.mode ?? 'native';
    this._otlpEndpoint = config.otlpEndpoint;
    this._enforcementOnOutage = config.enforcementOnOutage ?? 'fail_open';
    if (config.enforcementOnOutage === undefined) warnOutageDefaultOnce();
    this._planLimitBehavior = config.planLimitBehavior ?? 'fail_open';
    this._onEnforcementBypassed = config.onEnforcementBypassed;
    this._onTraceRejected = config.onTraceRejected;
    this._heartbeatIntervalMs = config.heartbeatIntervalMs ?? 600_000;
    this._policyCacheTtlMs = config.policyCacheTtlMs ?? 60_000;
    this._verifyVerdicts = config.verifyVerdicts === true;
    this._stampIdentity = config.stampIdentity ?? false;

    // Initialise OTel exporter when running in OTLP mode
    if (this._mode === 'otlp') {
      if (!this._otlpEndpoint) {
        throw new Error('otlpEndpoint is required when mode is "otlp"');
      }
      this._otelReady = import('./otel')
        .then(({ OTelExporter }) =>
          OTelExporter.create(this._otlpEndpoint!, this._apiKey, `Execlave-${this._environment}`),
        )
        .then((exp) => {
          this._otelExporter = exp;
        });
    }

    // Start background flush
    if (this._asyncMode) {
      this._flushTimer = setInterval(() => {
        this._doFlush().catch(this._logError.bind(this));
      }, this._flushIntervalMs);
      // Unref so the timer doesn't prevent process exit
      if (this._flushTimer && typeof this._flushTimer === 'object' && 'unref' in this._flushTimer) {
        (this._flushTimer as NodeJS.Timeout).unref();
      }
    }

    // Start background status polling
    if (this._enableControlChannel) {
      this._pollTimer = setInterval(() => {
        this._statusPoll().catch(this._logError.bind(this));
      }, this._pollIntervalMs);
      if (this._pollTimer && typeof this._pollTimer === 'object' && 'unref' in this._pollTimer) {
        (this._pollTimer as NodeJS.Timeout).unref();
      }

      // Attempt WebSocket connection for real-time control (<500ms latency)
      this._connectWebSocket();

      // Heartbeat timer
      this._heartbeatTimer = setInterval(() => {
        this._sendHeartbeats().catch(this._logError.bind(this));
      }, this._heartbeatIntervalMs);
      if (this._heartbeatTimer && typeof this._heartbeatTimer === 'object' && 'unref' in this._heartbeatTimer) {
        (this._heartbeatTimer as NodeJS.Timeout).unref();
      }
    }

    // Bypass reporting: independent of asyncMode and of the trace flush timer, and
    // never on the enforcement path — recording is synchronous and cheap, sending
    // happens here.
    if (config.reportBypassesToPlatform ?? true) {
      this._bypassReporter = new BypassWindowReporter({
        send: async (body) => {
          const resp = await this._requestRaw(
            'POST',
            this.apiPath('/sdk/bypass-windows'),
            body,
            true,
          );
          return { status: resp.status };
        },
        sdk: { name: '@execlave/sdk', language: 'js', version: readSdkVersion() },
        log: (msg) => this._logError(msg),
      });
      this._bypassTimer = setInterval(() => {
        this._bypassReporter?.tick();
        this._bypassReporter?.flush().catch(this._logError.bind(this));
      }, BYPASS_REPORT_INTERVAL_MS);
      // Unref so the timer doesn't prevent process exit
      if (typeof this._bypassTimer === 'object' && 'unref' in this._bypassTimer) {
        (this._bypassTimer as NodeJS.Timeout).unref();
      }
    }

    this._state = 'ACTIVE';
    this._log('Execlave SDK initialized (env=%s, async=%s)', this._environment, this._asyncMode);

    // Register graceful shutdown handlers for SIGTERM/SIGINT
    const gracefulShutdown = (): void => {
      this.shutdown().catch(() => {}).finally(() => process.exit(0));
    };
    process.once('SIGTERM', gracefulShutdown);
    process.once('SIGINT', gracefulShutdown);
  }

  // ========================================================================
  // API path helper
  // ========================================================================

  /**
   * Build a versioned API path.
   *
   * If `apiVersion` is set (e.g. `'v1'`), returns `/api/v1${path}`.
   * Otherwise falls back to the legacy `/api${path}` format.
   */
  private apiPath(path: string): string {
    if (this._apiVersion) {
      return `/api/${this._apiVersion}${path}`;
    }
    return `/api${path}`;
  }

  // ========================================================================
  // Public API
  // ========================================================================

  /** Check if the Execlave API is reachable. */
  async ping(): Promise<boolean> {
    try {
      // Use unversioned /health (the versioned /api/v1/health doesn't exist)
      const resp = await request({
        method: 'GET',
        url: `${this._baseUrl}/health`,
        // /health needs no authentication; never exchange a credential for it.
        headers: this._apiKey ? { Authorization: `Bearer ${this._apiKey}` } : {},
        timeout: 5_000,
      });
      return resp.status === 200;
    } catch {
      return false;
    }
  }

  /**
   * What a policy check does when it cannot be made: `'fail_open'` lets the
   * call run, `'fail_closed'` refuses it. Read by the integrations, which
   * apply the same rule to an unexpected error inside their own check.
   */
  get enforcementOnOutage(): 'fail_open' | 'fail_closed' {
    return this._enforcementOnOutage;
  }

  /** Whether framework integrations verify each allow's verdict token before running the tool. */
  get verifyVerdicts(): boolean {
    return this._verifyVerdicts;
  }

  /**
   * Register (or re-register) an AI agent. Idempotent — call on startup.
   *
   * With `credentialProvider` nothing is created: the agent already exists and
   * is bound to the federated identity. The call exchanges a credential and
   * names that agent `opts.agentId` in this client, so `enforcePolicy`,
   * `startTrace` and the other calls can refer to it as before. Only the agent
   * fields `agentId`, `name` and `environment` are used.
   *
   * @returns An Agent object with prompt management methods.
   */
  async registerAgent(opts: RegisterAgentOptions): Promise<Agent> {
    const environment = opts.environment ?? this._environment;
    if (this._credentials) {
      return this._nameFederatedAgent(opts.agentId, opts.name, environment);
    }
    const payload: Record<string, unknown> = {
      agentId: opts.agentId,
      name: opts.name,
      type: opts.type ?? 'chatbot',
      platform: opts.platform ?? 'custom',
      environment,
    };
    if (opts.description) payload.description = opts.description;
    if (opts.ownerEmail) payload.ownerEmail = opts.ownerEmail;
    if (opts.allowedDataSources) payload.allowedDataSources = opts.allowedDataSources;
    if (opts.allowedActions) payload.allowedActions = opts.allowedActions;
    if (opts.requiresHumanApprovalFor) payload.requiresHumanApprovalFor = opts.requiresHumanApprovalFor;
    if (opts.tags) payload.tags = opts.tags;
    if (opts.metadata) payload.metadata = opts.metadata;
    if (opts.autonomyLevel) payload.autonomyLevel = opts.autonomyLevel;

    try {
      const resp = await this._request('POST', this.apiPath('/agents'), payload);
      const data = this._extractAgentPayload(resp, opts.agentId, environment);
      const agent = new Agent(this, data);
      this._agents.set(opts.agentId, agent);
      return agent;
    } catch (err) {
      // If agent already exists, try to fetch it
      if (err instanceof ExeclaveError && err.message.includes('already exists')) {
        const listResp = await this._request('GET', `${this.apiPath('/agents')}?search=${encodeURIComponent(opts.agentId)}`);
        const data = this._extractAgentPayload(listResp, opts.agentId, environment);
        const agent = new Agent(this, data);
        this._agents.set(opts.agentId, agent);
        return agent;
      }
      throw err;
    }
  }

  /**
   * Get a short-lived cryptographic identity credential for an agent.
   * Results are cached per agent until 60 seconds before expiry.
   */
  async getAgentCredential(agentId: string): Promise<AgentCredential> {
    this._ensureNotShutdown();

    const cached = this._agentCredentialCache.get(agentId);
    if (cached && new Date(cached.expiresAt).getTime() - Date.now() > 60_000) {
      return cached;
    }

    const agentUuid = this._resolveAgentId(agentId);
    const resp = await this._request('POST', this.apiPath(`/agents/${agentUuid}/credential`));
    const credential = (resp.data ?? resp) as AgentCredential;
    this._agentCredentialCache.set(agentId, credential);
    return credential;
  }

  /**
   * Report deployment metadata for an agent, creating a new version snapshot in
   * the agent registry (Phase 2.1). Optional and additive — call from your
   * deploy pipeline on each release to build a version history. Requires the
   * server to have the agent registry enabled.
   *
   * @returns The created version record.
   */
  async reportAgentMetadata(opts: ReportAgentMetadataOptions): Promise<unknown> {
    this._ensureNotShutdown();

    // Resolve the agent UUID from the local cache, or look it up by external id.
    let agentUuid = this._agents.get(opts.agentId)?.id;
    if (!agentUuid) {
      const listResp = await this._request(
        'GET',
        `${this.apiPath('/agents')}?search=${encodeURIComponent(opts.agentId)}`
      );
      const data = this._extractAgentPayload(listResp, opts.agentId, this._environment);
      agentUuid = data.id;
    }
    if (!agentUuid) {
      throw new ExeclaveError(`Unknown agent '${opts.agentId}'; call registerAgent() first`);
    }

    const metadata: Record<string, unknown> = {};
    if (opts.gitCommit !== undefined) metadata.gitCommit = opts.gitCommit;
    if (opts.deployedAt !== undefined) {
      metadata.deployedAt =
        opts.deployedAt instanceof Date ? opts.deployedAt.toISOString() : String(opts.deployedAt);
    }

    const payload: Record<string, unknown> = { activate: opts.activate ?? false };
    if (opts.versionLabel !== undefined) payload.versionLabel = opts.versionLabel;
    if (opts.notes !== undefined) payload.notes = opts.notes;
    if (Object.keys(metadata).length > 0) payload.metadata = metadata;

    return this._request('POST', this.apiPath(`/agents/${agentUuid}/versions`), payload);
  }

  /**
   * Compute the SHA-256 descriptor hash for an MCP tool definition. Pass the
   * raw tool object (name + description + inputSchema, etc.); the hash is stable
   * across key order. Use the result in {@link EnforcePolicyOptions.toolDescriptors}
   * and {@link reportToolBaseline}.
   */
  toolDescriptor(opts: {
    server: string;
    tool: string;
    descriptor: unknown;
    description?: string;
    /** The endpoint this server was reached at; adds `serverIdentity`. */
    serverEndpoint?: McpServerEndpoint;
  }): {
    server: string;
    tool: string;
    descriptorHash: string;
    description?: string;
    serverIdentity?: string;
  } {
    const descriptorHash = createHash('sha256')
      .update(stableStringify(opts.descriptor))
      .digest('hex');
    return {
      server: opts.server,
      tool: opts.tool,
      descriptorHash,
      ...(opts.description !== undefined ? { description: opts.description } : {}),
      ...(opts.serverEndpoint !== undefined
        ? { serverIdentity: serverIdentityOf(opts.serverEndpoint) }
        : {}),
    };
  }

  /**
   * Pin the approved set of MCP tool descriptors for an agent (the
   * `tool_integrity` baseline that future `enforcePolicy` calls are diffed
   * against). Call after a reviewed deploy; re-pin with `reason: 'baseline_update'`
   * after a legitimate tool update. Requires the server to have tool integrity
   * governance enabled.
   *
   * Resolves to the pinned baseline record. Current servers wrap it as
   * `{ data: baseline }`; older self-hosted servers answer with the bare
   * record, so both shapes are accepted.
   */
  async reportToolBaseline(opts: ReportToolBaselineOptions): Promise<unknown> {
    this._ensureNotShutdown();
    const agentUuid = this._resolveAgentId(opts.agentId);
    const resp = await this._request(
      'POST',
      this.apiPath(`/tool-integrity/agents/${agentUuid}/baseline`),
      { descriptors: opts.descriptors, reason: opts.reason ?? 'manual' }
    );
    return resp?.data ?? resp;
  }

  async verifyApproval(
    approvalId: string,
    actionContext: Record<string, unknown>,
  ): Promise<{
    valid: boolean;
    reason?: string;
    certificate?: Record<string, unknown>;
    verifiedAt?: string;
  }> {
    this._ensureNotShutdown();
    const resp = await this._request(
      'POST',
      this.apiPath(`/approvals/${approvalId}/verify`),
      { actionContext },
    );
    return (resp.data ?? resp) as {
      valid: boolean;
      reason?: string;
      certificate?: Record<string, unknown>;
      verifiedAt?: string;
    };
  }

  /**
   * Start a manual trace. Call `trace.finish()` when done.
   *
   * @returns A Trace handle with chainable setters.
   */
  startTrace(opts: TraceOptions = {}): Trace {
    this._ensureNotShutdown();

    const resolvedAgentId = opts.agentId ?? this._firstAgentId();

    if (this._state === 'PAUSED') {
      throw new AgentPausedError(resolvedAgentId ?? 'unknown');
    }

    return new Trace(this, {
      agentId: resolvedAgentId,
      traceId: opts.traceId,
      sessionId: opts.sessionId,
      userId: opts.userId,
      metadata: opts.metadata,
      tags: opts.tags,
      environment: opts.environment ?? this._environment,
      parentTraceId: opts.parentTraceId,
      spanType: opts.spanType,
    });
  }

  /**
   * Wrap an async function with automatic tracing.
   *
   * @example
   * ```ts
   * const tracedAnswer = exe.wrap(async (question: string) => {
   *   return await llm.call(question);
   * }, { agentId: 'my-bot' });
   *
   * const answer = await tracedAnswer('Hello?');
   * ```
   */
  wrap<TArgs extends unknown[], TReturn>(
    fn: (...args: TArgs) => Promise<TReturn>,
    opts: TraceOptions = {},
  ): (...args: TArgs) => Promise<TReturn> {
    return async (...args: TArgs): Promise<TReturn> => {
      const trace = this.startTrace(opts);
      trace.setInput(args.length === 1 ? args[0] : args);
      try {
        const result = await fn(...args);
        trace.setOutput(result);
        trace.finish('success');
        return result;
      } catch (err) {
        const error = err as Error;
        trace.finish('error', error.message, error.name);
        throw err;
      }
    };
  }

  /**
   * Check the current status of a registered agent.
   *
   * @returns 'active', 'paused', or 'error'.
   */
  async checkAgentStatus(agentId?: string): Promise<string> {
    const agent = agentId ? this._agents.get(agentId) : this._firstAgent();
    if (!agent) return 'unknown';

    try {
      const resp = await this._request('GET', this.apiPath(`/agents/${agent.id}/status-poll`));
      const status = resp.data?.status ?? 'active';
      agent.status = status;
      return status;
    } catch {
      return 'error';
    }
  }

  /**
   * Flush all buffered traces to the API.
   *
   * Resolves with what the platform did with them. A trace in `rejected` was
   * NOT stored: for example a `success` without confirming evidence sent for
   * an agent whose outcome strictness is `strict`
   * (`code: 'OUTCOME_EVIDENCE_REQUIRED'`). The SDK does not retry or alter a
   * rejected trace; decide what to send instead (see {@link TraceRejection}).
   */
  async flush(): Promise<FlushResult> {
    return this._doFlush();
  }

  /**
   * Record a later observation about a trace whose effect was unconfirmed.
   *
   * Appends to the trace's resolution ledger; it never rewrites the original
   * outcome, which is what keeps "what did we know at the time" answerable.
   */
  async resolveTrace(
    traceId: string,
    params: {
      resolvedStatus: 'success' | 'error' | 'timeout';
      basis: 'read_back' | 'callback' | 'manual' | 'reconciliation';
      effectRef?: string;
      acknowledgementId?: string;
      detail?: string;
      observedAt?: string;
    },
  ): Promise<void> {
    this._ensureNotShutdown();
    await this._request(
      'POST',
      this.apiPath(`/traces/${encodeURIComponent(traceId)}/resolutions`),
      params,
    );
  }

  /**
   * Pre-execution policy enforcement.
   *
   * Call this **before** running the LLM to check whether policies allow execution.
   * Throws `PolicyBlockedError` if any policy with `enforcement_mode='block'` is violated.
   * Returns warnings for `warn`-mode violations.
   *
   * @example
   * ```ts
   * try {
   *   const result = await exe.enforcePolicy({
   *     agentId: agent.id,
   *     input: userQuestion,
   *     tools: ['web_search'],
   *   });
   *   if (result.warnings?.length) console.warn('Policy warnings:', result.warnings);
   *   // Safe to proceed
   *   const answer = await llm.call(userQuestion);
   * } catch (err) {
   *   if (err instanceof PolicyBlockedError) {
   *     return 'Sorry, I cannot process that request.';
   *   }
   * }
   * ```
   */
  async enforcePolicy(opts: EnforcePolicyOptions): Promise<EnforceResult> {
    this._ensureNotShutdown();
    this._throwIfQuotaExceeded({ enforcement: true });

    const effectiveEnvironment = opts.environment ?? this._environment;

    // 1. Check cache
    const cacheKey = this._policyCacheKey(
      opts.agentId,
      opts.input,
      effectiveEnvironment,
      opts.metadata,
      opts.estimatedCost,
      opts.tools,
      opts.conversationHistory,
      opts.toolOutputs,
      opts.toolDescriptors,
      opts.userId,
      opts.toolCalls,
      opts.sessionId,
    );
    // A cached ALLOW must never survive a kill switch. When the control channel
    // has observed a pause we skip the cache entirely and let the request reach
    // the server, which returns the kill-switch 403. The cache is also flushed
    // on the pause transition itself (see _statusPoll / WebSocket handlers), so
    // this is belt-and-suspenders for the window before that fires.
    // A verdict token is single use, so with verifyVerdicts a cached allow
    // would hand out a token that was already burned: never cache then.
    if (this._state !== 'PAUSED' && !this._verifyVerdicts) {
      const cached = this._policyCacheGet(cacheKey);
      if (cached) {
        this._log('Policy cache hit for %s', opts.agentId);
        return cached;
      }
    }

    // 2. Check circuit breaker
    if (this._cbIsOpen()) {
      if (this._enforcementOnOutage === 'fail_closed') {
        throw new EnforcementUnavailableError(this._cbFailures, this._cbLastError);
      }
      this._log('Circuit breaker open — fail_open, allowing execution for %s', opts.agentId);
      this._emitBypass({
        reason: 'circuit_breaker_open',
        source: 'fail_open_circuit_breaker',
        agentId: opts.agentId,
        message: this._cbLastError,
        consecutiveFailures: this._cbFailures,
      });
      // `source` was previously omitted on this path alone, so a caller
      // checking it could not tell a breaker-open allow from a governed one.
      return { allowed: true, source: 'fail_open_circuit_breaker' } as EnforceResult;
    }

    // 3. Build payload and make HTTP call
    // Resolve external agentId to internal UUID when cached; the API also accepts external IDs.
    const resolvedAgentId = this._resolveAgentId(opts.agentId);

    const payload = {
      agentId: resolvedAgentId,
      input: opts.input,
      environment: effectiveEnvironment,
      metadata: opts.metadata,
      estimatedCost: opts.estimatedCost,
      tools: opts.tools,
      toolDescriptors: opts.toolDescriptors,
      // Only when non-empty: an empty ID names no end user, and the server
      // refuses it (400), which would throw on every anonymous call. Older
      // self-hosted servers do not know the field at all (strict schema).
      ...(opts.userId ? { userId: opts.userId } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      // Only send when non-empty — the server schema is strict, and an empty
      // array would needlessly change the request shape.
      ...(opts.conversationHistory && opts.conversationHistory.length > 0
        ? { conversationHistory: opts.conversationHistory }
        : {}),
      ...(opts.toolOutputs && opts.toolOutputs.length > 0
        ? { toolOutputs: opts.toolOutputs }
        : {}),
      ...(opts.toolCalls && opts.toolCalls.length > 0 ? { toolCalls: opts.toolCalls } : {}),
    };

    const url = `${this._baseUrl}${this.apiPath('/policies/enforce')}`;
    let resp: any;
    try {
      const auth = await this._auth();
      resp = await request({
        method: 'POST',
        url,
        headers: auth.headers,
        body: payload,
        resolveOnClientError: true,
        sign: auth.sign,
      });
    } catch (err: any) {
      // A refused federation token is the agent's identity being withdrawn
      // (binding removed, provider disabled), not an outage: never fail open
      // on it. An unreachable identity provider or exchange endpoint is an
      // outage and follows enforcementOnOutage below, like an API outage.
      if (err instanceof ExeclaveAuthError) throw err;
      // Network failure → circuit breaker. fail_closed must block on the FIRST
      // failure, not only once the breaker has tripped — a guarantee gated on
      // the breaker threshold silently allows the first N calls through, which
      // defeats the entire point of choosing fail_closed.
      this._cbRecordFailure(err.message ?? String(err));
      if (this._enforcementOnOutage === 'fail_closed') {
        throw new EnforcementUnavailableError(this._cbFailures, err.message);
      }
      this._log('Network error in enforcePolicy (fail_open): %s', err.message);
      this._emitBypass({
        reason: 'network_error',
        source: 'fail_open_network_error',
        agentId: opts.agentId,
        message: err.message,
        consecutiveFailures: this._cbFailures,
      });
      return { allowed: true, source: 'fail_open_network_error' } as EnforceResult;
    }

    // 4. Record success in circuit breaker — but a 5xx is NOT a successful
    // enforcement decision. Recording it as success would keep the breaker
    // closed through a sustained server outage and mask the fail_closed guard.
    if (resp.status < 500) {
      this._cbRecordSuccess();
      // A fresh server decision means this agent is governed again, so its bypass
      // windows are over — unless the 402 is being fail-open'd, which is itself a
      // bypass and must keep (or start) a window rather than end one.
      if (resp.status !== 402) {
        this._bypassReporter?.recover(this._reportedAgentId(opts.agentId));
      }
    }

    // 5. Handle response codes
    // 403 → blocked by policy
    if (resp.status === 403 && resp.data?.allowed === false) {
      this._notePolicyCheck(opts.agentId);
      throw policyBlockedErrorFromViolations(resp.data.violations ?? []);
    }
    // 401, or a 403 without a decision: the key is invalid or may not enforce.
    if (resp.status === 401 || resp.status === 403) {
      this._throwCheckFailure(
        resp.status,
        resp.data?.error?.message ?? 'Invalid API key or insufficient permissions',
        true,
      );
    }

    // 202 → require approval (never cached)
    if (resp.status === 202 && resp.data?.approvalRequestId) {
      this._notePolicyCheck(opts.agentId);
      const approvalRequestId = resp.data.approvalRequestId as string;
      // Reconstruct the exact action context the server sealed into the
      // certificate (see PolicyService.createApprovalIfNeeded). Same field set,
      // same values as this call's enforce payload, so the server's canonical
      // hashes match on both sides. This is the SDK's own independent view of
      // what it is about to execute — it is NOT echoed from the server.
      const approvedActionContext: Record<string, unknown> = {
        input: opts.input,
        environment: effectiveEnvironment,
        metadata: opts.metadata,
        estimatedCost: opts.estimatedCost,
        tools: opts.tools,
      };
      return this._pollApprovalDecision(approvalRequestId, approvedActionContext);
    }

    // 402 → plan quota exhausted
    if (resp.status === 402) {
      const quotaError = this._quotaErrorFromBody(resp.data);
      this._setQuotaExceeded(quotaError);
      if (this._planLimitBehavior === 'fail_open') {
        this._log(`[warn] Plan limit exceeded for ${quotaError.resource} (${quotaError.current}/${quotaError.max}) — continuing unmonitored`);
        // "Continuing unmonitored" is a governance gap even though the cause is
        // commercial rather than an outage, so it is reported the same way.
        this._emitBypass({
          reason: 'plan_limit_exceeded',
          source: 'fail_open_plan_limit',
          agentId: opts.agentId,
          message: quotaError.message,
          status: 402,
        });
        return { allowed: true, source: 'fail_open_plan_limit', warnings: [{ policyId: 'plan_limit', policyName: 'Plan Limit', policyType: 'plan_limit', message: quotaError.message, enforcementMode: 'warn' }] };
      }
      throw new EnforcementPlanLimitError(quotaError.resource, quotaError.current, quotaError.max, quotaError.message);
    }

    // 5xx → the enforcement decision is unavailable, exactly like a network
    // failure (a load balancer returning 502/503 is the common outage shape).
    // Route it through the SAME outage policy rather than a generic throw, so
    // `enforcementOnOutage` is honored for server errors, not only for dropped
    // connections.
    if (resp.status >= 500) {
      this._cbRecordFailure(`server ${resp.status}`);
      if (this._enforcementOnOutage === 'fail_closed') {
        throw new EnforcementUnavailableError(this._cbFailures, `server error ${resp.status}`);
      }
      this._log('Server error %d in enforcePolicy (fail_open): allowing', resp.status);
      this._emitBypass({
        reason: 'server_error',
        source: 'fail_open_server_error',
        agentId: opts.agentId,
        message: `server error ${resp.status}`,
        status: resp.status,
        consecutiveFailures: this._cbFailures,
      });
      return { allowed: true, source: 'fail_open_server_error' } as EnforceResult;
    }

    // Other client errors (4xx): the check reached Execlave but produced no
    // decision. Surfaced as an error; with fail_closed it also refuses the call.
    if (resp.status >= 400) {
      this._throwCheckFailure(
        resp.status,
        `Enforce policy failed (${resp.status}): ${resp.data?.error?.message ?? 'Unknown error'}`,
      );
    }

    // 6. Cache and return
    const result = resp.data as EnforceResult;
    this._notePolicyCheck(opts.agentId);
    // A decision that depends on earlier calls (a data-flow rule) is marked
    // cacheable: false: serving it again would skip the check after a source
    // call this cache never saw.
    if (!this._verifyVerdicts && result?.cacheable !== false) this._policyCacheSet(cacheKey, result);
    return result;
  }

  /** Record that the server returned a policy decision for this agent now (sent with each heartbeat). */
  private _notePolicyCheck(agentId: string): void {
    this._lastPolicyCheckAt.set(agentId, new Date().toISOString());
  }

  /**
   * Synchronously scan a tool's output BEFORE feeding it back to the model —
   * the preventive side of `tool_output_scan`. Call this after a tool returns
   * and before the agent consumes the result: a block-mode policy throws
   * `PolicyBlockedError`, letting you stop a poisoned or PII-laden tool result
   * (indirect prompt injection) from ever reaching the model.
   *
   * @example
   * const raw = await tool.run(args);
   * await exe.enforceToolOutput({ agentId: 'bot', toolName: 'web_search', output: raw });
   * // not reached if blocked
   * const answer = await llm.call(raw);
   */
  async enforceToolOutput(opts: {
    agentId: string;
    toolName: string;
    output: unknown;
    input?: unknown;
    environment?: EnforcePolicyOptions['environment'];
    metadata?: Record<string, unknown>;
    /** The end user the call acts for (recorded on violations it raises). */
    userId?: string;
  }): Promise<EnforceResult> {
    return this.enforcePolicy({
      agentId: opts.agentId,
      // `input` on the enforce request is required; a short marker keeps the
      // request valid while the actual subject of the scan is the tool output.
      input: `tool_output:${opts.toolName}`,
      environment: opts.environment,
      metadata: opts.metadata,
      toolOutputs: [{ name: opts.toolName, input: opts.input, output: opts.output }],
      ...(opts.userId ? { userId: opts.userId } : {}),
    });
  }

  // ========================================================================
  // Circuit Breaker Helpers
  // ========================================================================

  private _cbRecordSuccess(): void {
    this._cbFailures = 0;
    this._cbOpen = false;
    this._cbLastError = undefined;
  }

  private _cbRecordFailure(errorMsg: string): void {
    this._cbFailures++;
    this._cbLastError = errorMsg;
    if (this._cbFailures >= this._cbThreshold) {
      this._cbOpen = true;
      this._cbOpenAt = Date.now();
      this._log('Circuit breaker OPEN after %d failures (mode=%s)', this._cbFailures, this._enforcementOnOutage);
    }
  }

  private _cbIsOpen(): boolean {
    if (!this._cbOpen) return false;
    // Half-open: allow retry after reset period
    if (Date.now() - this._cbOpenAt > this._cbResetAfterMs) {
      this._log('Circuit breaker half-open — retrying');
      return false;
    }
    return true;
  }

  // ========================================================================
  // Policy Cache Helpers
  // ========================================================================

  private _policyCacheKey(
    agentId: string,
    input: string,
    environment: string,
    metadata?: Record<string, unknown>,
    estimatedCost?: number,
    tools?: string[],
    conversationHistory?: ConversationTurn[],
    toolOutputs?: ToolOutput[],
    toolDescriptors?: unknown,
    userId?: string,
    toolCalls?: ToolCall[],
    sessionId?: string,
  ): string {
    // Every field the server treats as governance-relevant action context
    // must be part of the cache key. Keying on input/environment/agentId
    // alone let two calls with different metadata (e.g. different full tool
    // arguments behind a colliding/truncated `input` string) share a cached
    // decision — the second call never even reached the server, metadata
    // included or not. conversationHistory is included because it changes the
    // injection-scan verdict (a crescendo). toolDescriptors are included
    // because a changed (poisoned) descriptor changes the tool_integrity
    // verdict, and userId because the decision and what it records are the
    // end user's. Non-serializable metadata still
    // gets a distinct, deterministic marker rather than crashing key building.
    let extra: string;
    try {
      extra = JSON.stringify([
        metadata ?? null,
        estimatedCost ?? null,
        tools ?? null,
        conversationHistory ?? null,
        toolOutputs ?? null,
        toolDescriptors ?? null,
        userId ?? null,
        // Arguments change the argument-rule verdict: an allow for one set
        // must never be served for another.
        toolCalls ?? null,
        // Data-flow rules are scoped by session.
        sessionId ?? null,
      ]);
    } catch {
      extra = '__unserializable__';
    }
    const hash = createHash('sha256')
      .update(`${environment}:${agentId}:${input}:${extra}`)
      .digest('hex')
      .slice(0, 16);
    return `policy:${hash}`;
  }

  private _policyCacheGet(key: string): EnforceResult | null {
    const entry = this._policyCache.get(key);
    if (entry && entry.expiresAt > Date.now()) return entry.response;
    if (entry) this._policyCache.delete(key);
    return null;
  }

  private _policyCacheSet(key: string, response: EnforceResult): void {
    this._policyCache.set(key, { response, expiresAt: Date.now() + this._policyCacheTtlMs });
    // Evict old entries (keep max 500)
    if (this._policyCache.size > 500) {
      const entries = [...this._policyCache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      for (let i = 0; i < 100 && i < entries.length; i++) {
        this._policyCache.delete(entries[i][0]);
      }
    }
  }

  private _toInt(value: unknown, fallback = 0): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  private _quotaErrorFromBody(body: any): QuotaExceededError {
    const err = body?.error ?? {};
    return new QuotaExceededError(
      String(err.resource ?? 'unknown'),
      this._toInt(err.current, 0),
      this._toInt(err.max, 0),
      String(err.message ?? ''),
    );
  }

  private _setQuotaExceeded(error: QuotaExceededError): void {
    // Cache only trace quota; this drives fail-fast for enforce/trace hot paths.
    if (error.resource !== 'maxTracesPerMonth') return;
    this._quotaExceeded = {
      error,
      expiresAt: Date.now() + this._quotaCacheTtlMs,
    };
  }

  private _getCachedQuotaExceeded(): QuotaExceededError | null {
    if (!this._quotaExceeded) return null;
    if (Date.now() >= this._quotaExceeded.expiresAt) {
      this._quotaExceeded = null;
      return null;
    }
    return this._quotaExceeded.error;
  }

  private _throwIfQuotaExceeded(opts: { enforcement?: boolean } = {}): void {
    const cached = this._getCachedQuotaExceeded();
    if (!cached) return;
    if (this._planLimitBehavior === 'fail_open') return;
    const ErrorClass = opts.enforcement ? EnforcementPlanLimitError : PlanLimitExceededError;
    throw new ErrorClass(cached.resource, cached.current, cached.max, cached.message);
  }

  /**
   * Throw for an enforcement response that is an error, not a decision. With
   * fail_closed the call could not be checked, so it is refused: an
   * EnforcementCheckFailedError (EnforcementAuthError for 401/403) that every
   * integration rethrows. With fail_open the plain error is thrown and
   * integrations let the call run and log the failure.
   */
  private _throwCheckFailure(status: number, message: string, auth = false): never {
    if (this._enforcementOnOutage === 'fail_closed') {
      throw auth ? new EnforcementAuthError(status, message) : new EnforcementCheckFailedError(status, message);
    }
    if (auth) throw new ExeclaveAuthError(message);
    throw new ExeclaveError(message);
  }

  // ========================================================================
  // Heartbeat
  // ========================================================================

  private async _sendHeartbeats(): Promise<void> {
    for (const [agentId, agent] of this._agents) {
      try {
        const { headers } = await this._auth();
        await request({
          method: 'POST',
          url: `${this._baseUrl}${this.apiPath(`/agents/${agent.id}/heartbeat`)}`,
          headers,
          // The time of the agent's last policy decision from the server
          // (null before the first), so the dashboard can tell whether
          // enforcement is running, not only that the process is alive.
          body: { lastPolicyCheckAt: this._lastPolicyCheckAt.get(agentId) ?? null },
          timeout: 10_000,
        });
        this._log('Heartbeat sent for agent %s', agent.id);
      } catch (err: any) {
        this._log('Heartbeat failed for agent %s: %s', agent.id, err.message);
      }
    }
  }

  private async _pollApprovalDecision(
    approvalRequestId: string,
    approvedActionContext: Record<string, unknown>,
  ): Promise<EnforceResult> {
    const startedAt = Date.now();
    const timeoutMs = 30 * 60 * 1000;
    const pollIntervalMs = 5_000;

    while (Date.now() - startedAt < timeoutMs) {
      const url = `${this._baseUrl}${this.apiPath(`/approvals/${approvalRequestId}`)}`;
      // Fetched per poll: a 30-minute wait outlives a federated credential.
      const { headers } = await this._auth();
      const resp = await request({
        method: 'GET',
        url,
        headers,
        resolveOnClientError: true,
      });

      if (resp.status >= 400) {
        throw new ExeclaveError(
          `Approval polling failed (${resp.status}): ${resp.data?.error?.message ?? 'Unknown error'}`,
        );
      }

      const approval = resp.data?.data;
      if (!approval) {
        throw new ExeclaveError('Approval polling returned no approval payload');
      }

      if (approval.status === 'approved') {
        // Closed loop: never trust `status === 'approved'` alone. Confirm the
        // authorization certificate binds to THIS action before allowing it.
        return this._verifyApprovedDecision(approvalRequestId, approvedActionContext);
      }

      if (approval.status === 'denied') {
        throw new PolicyDeniedError(approvalRequestId, approval.decisionReason);
      }

      if (approval.status === 'expired') {
        throw new ApprovalTimeoutError(approvalRequestId);
      }

      await this._sleep(pollIntervalMs);
    }

    throw new ApprovalTimeoutError(approvalRequestId);
  }

  /**
   * Mandatory certificate verification for an approved request. Fail-closed on
   * every axis:
   *   - the verify call itself failing (network/5xx/malformed) → throw
   *     {@link ApprovalVerificationError} (no confirmation, no execution);
   *   - a definitive `valid: false` from the server → throw
   *     {@link CertificateMismatchError} (the action does not match what a human
   *     approved).
   * Only `valid: true` returns an allowed result.
   */
  private async _verifyApprovedDecision(
    approvalRequestId: string,
    approvedActionContext: Record<string, unknown>,
  ): Promise<EnforceResult> {
    let verification: {
      valid: boolean;
      reason?: string;
      certificate?: Record<string, unknown>;
    };
    try {
      verification = await this.verifyApproval(approvalRequestId, approvedActionContext);
    } catch (err: any) {
      // Distinct from a definitive valid:false — the SDK could not obtain a
      // verdict at all. Fail closed.
      throw new ApprovalVerificationError(approvalRequestId, err?.message ?? String(err));
    }

    if (!verification || typeof verification.valid !== 'boolean') {
      throw new ApprovalVerificationError(approvalRequestId, 'malformed verification response');
    }

    if (!verification.valid) {
      throw new CertificateMismatchError(approvalRequestId, verification.reason);
    }

    return {
      allowed: true,
      approvalRequestId,
      ...(verification.certificate !== undefined
        ? { certificate: verification.certificate }
        : {}),
    } as EnforceResult;
  }

  /**
   * Check if one agent is authorized to call another.
   *
   * @returns Authorization result. Throws `ExeclaveAuthError` on 403.
   */
  async authorizeAgentCall(opts: AuthorizeCallOptions): Promise<AuthorizeResult> {
    this._ensureNotShutdown();

    const resp = await this._request('POST', this.apiPath('/agents/authorize'), {
      // With an agent credential the caller must be the credential's agent;
      // send its UUID, since the local registerAgent name may differ from the
      // platform's external ID.
      callerAgentId: this._credentials
        ? this._resolveAgentId(opts.callerAgentId)
        : opts.callerAgentId,
      calleeAgentId: opts.calleeAgentId,
      action: opts.action,
      ...(opts.callerCredential !== undefined ? { callerCredential: opts.callerCredential } : {}),
      ...(opts.message !== undefined ? { message: opts.message } : {}),
      ...(opts.payload !== undefined ? { payload: opts.payload } : {}),
    });

    return resp as AuthorizeResult;
  }

  /**
   * Discover agents by capability.
   *
   * @param capability Optional capability to filter by (e.g. 'send_email').
   *                   If omitted, returns all agents with capabilities.
   */
  async discoverAgents(capability?: string): Promise<DiscoveredAgent[]> {
    this._ensureNotShutdown();

    const qs = capability ? `?capability=${encodeURIComponent(capability)}` : '';
    const resp = await this._request('GET', `${this.apiPath('/agents/discover')}${qs}`);
    return (resp.data ?? []) as DiscoveredAgent[];
  }

  /**
   * Verify an allow's verdict token against the action about to run (hardening
   * W1). Resolves `{ valid: true }` once per token; `{ valid: false, reason }`
   * for `action_mismatch` | `expired` | `replayed` | `replay_check_unavailable`
   * | `agent_mismatch` | `tenant_mismatch` | `bad_signature` | `malformed`.
   * Treat any invalid result as a block. Transport failures throw.
   */
  async verifyVerdict(opts: {
    token: string;
    agentId: string;
    input: string;
    metadata?: Record<string, unknown>;
    tools?: string[];
    /** The same toolCalls sent to enforcePolicy, when any were sent. */
    toolCalls?: ToolCall[];
  }): Promise<{ valid: boolean; reason?: string; decisionId?: string }> {
    this._ensureNotShutdown();
    const resp = await this._requestRaw('POST', this.apiPath('/policies/verdicts/verify'), {
      token: opts.token,
      agentId: opts.agentId,
      input: opts.input,
      ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
      ...(opts.tools !== undefined ? { tools: opts.tools } : {}),
      ...(opts.toolCalls && opts.toolCalls.length > 0 ? { toolCalls: opts.toolCalls } : {}),
    });
    const data = (resp.data?.data ?? resp.data) as { valid: boolean; reason?: string; decisionId?: string };
    return { valid: data.valid === true, reason: data.reason, decisionId: data.decisionId };
  }

  /**
   * @internal Used by `enforcePolicyBound` when `verifyVerdicts` is on. Verifies
   * an allow's token with the action about to run and throws unless it is
   * valid. When the verification itself cannot run (network, 5xx, 4xx), the
   * action follows `enforcementOnOutage`: `fail_closed` throws
   * `EnforcementCheckFailedError`; `fail_open` reports a bypass and returns
   * `{ allowed: true, source: 'fail_open_verdict_check' }`, never a silent allow.
   */
  async _verifyAllowForAction(
    action: {
      agentId: string;
      input: string;
      metadata?: Record<string, unknown>;
      tools?: string[];
      toolCalls?: ToolCall[];
    },
    result: EnforceResult,
  ): Promise<EnforceResult> {
    // An allow the SDK produced itself under fail_open (an outage) carries no
    // token and was already reported as a bypass.
    if (result.source) return result;
    if (!result.verdictToken) {
      if (this._enforcementOnOutage === 'fail_closed') {
        throw new EnforcementCheckFailedError(
          undefined,
          'The allow carried no verdict token, so it cannot be verified (verifyVerdicts).',
        );
      }
      this._emitBypass({
        reason: 'server_error',
        source: 'fail_open_verdict_check',
        agentId: action.agentId,
        message: 'The allow carried no verdict token (verifyVerdicts).',
      });
      return { allowed: true, source: 'fail_open_verdict_check' };
    }
    let check: { valid: boolean; reason?: string; decisionId?: string };
    try {
      check = await this.verifyVerdict({ token: result.verdictToken, ...action });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = /^API request failed \((\d{3})\)/.exec(message)?.[1];
      const httpStatus = status ? Number(status) : undefined;
      const reachedServer = httpStatus !== undefined || err instanceof ExeclaveAuthError;
      if (this._enforcementOnOutage === 'fail_closed') {
        throw new EnforcementCheckFailedError(httpStatus, `Verifying the verdict token failed: ${message}`);
      }
      this._emitBypass({
        reason: reachedServer ? 'server_error' : 'network_error',
        source: 'fail_open_verdict_check',
        agentId: action.agentId,
        message,
        status: httpStatus,
      });
      return { allowed: true, source: 'fail_open_verdict_check' };
    }
    if (!check.valid) throw new VerdictRejectedError(check.reason ?? 'invalid', check.decisionId);
    return result;
  }

  /**
   * Check the agent's output BEFORE returning it (hardening W4): canary,
   * protected-text overlap and credential checks, plus any other
   * output-dependent policy. A blocked output throws `PolicyBlockedError`
   * (do not return it). Outages follow `enforcementOnOutage` exactly like
   * `enforcePolicy()`: `fail_closed` throws `EnforcementUnavailableError`,
   * `fail_open` resolves `{ allowed: true, source }` and reports a bypass.
   * Never cached: every output is checked.
   */
  async enforceOutput(opts: EnforceOutputOptions): Promise<EnforceOutputResult> {
    this._ensureNotShutdown();
    const payload = {
      agentId: this._resolveAgentId(opts.agentId),
      output: opts.output,
      environment: opts.environment ?? this._environment,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.userId ? { userId: opts.userId } : {}),
      ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
      ...(opts.toolCalls && opts.toolCalls.length > 0 ? { toolCalls: opts.toolCalls } : {}),
    };
    const outage = (reason: 'network_error' | 'server_error', message: string, status?: number): EnforceOutputResult => {
      this._cbRecordFailure(message);
      if (this._enforcementOnOutage === 'fail_closed') {
        throw new EnforcementUnavailableError(this._cbFailures, message);
      }
      const source = reason === 'network_error' ? 'fail_open_network_error' : 'fail_open_server_error';
      this._emitBypass({ reason, source, agentId: opts.agentId, message, status, consecutiveFailures: this._cbFailures });
      return { allowed: true, source };
    };
    let resp: any;
    try {
      const auth = await this._auth();
      resp = await request({
        method: 'POST',
        url: `${this._baseUrl}${this.apiPath('/policies/enforce-output')}`,
        headers: auth.headers,
        body: payload,
        resolveOnClientError: true,
        sign: auth.sign,
      });
    } catch (err: any) {
      if (err instanceof ExeclaveAuthError) throw err;
      return outage('network_error', err.message ?? String(err));
    }
    if (resp.status >= 500) return outage('server_error', `server error ${resp.status}`, resp.status);
    this._cbRecordSuccess();
    if (resp.status === 403 && resp.data?.allowed === false) {
      throw policyBlockedErrorFromViolations(resp.data.violations ?? []);
    }
    if (resp.status >= 400) {
      this._throwCheckFailure(
        resp.status,
        `Output check failed (${resp.status}): ${resp.data?.error?.message ?? 'Unknown error'}`,
        resp.status === 401 || resp.status === 403,
      );
    }
    return resp.data as EnforceOutputResult;
  }

  /**
   * The per-agent prompt canary (hardening W4). Put it in the system prompt
   * with `withCanary()` and set `canary_tokens: 'auto'` on an
   * `output_classifier` policy; use `createStreamGuard()` to cut a stream
   * the moment the token appears. Throws when the deployment has no canary
   * secret (HTTP 503 CANARY_UNCONFIGURED) rather than returning a token
   * nothing will check.
   */
  async getAgentCanary(agentId: string): Promise<{ agentId: string; canary: string; promptLine: string }> {
    this._ensureNotShutdown();
    const resp = await this._requestRaw(
      'GET',
      this.apiPath(`/agents/${encodeURIComponent(agentId)}/canary`),
    );
    const data = (resp.data?.data ?? resp.data) as { agentId: string; canary: string; promptLine: string };
    return { agentId: data.agentId, canary: data.canary, promptLine: data.promptLine };
  }

  /**
   * Return current plan usage and limits.
   */
  async checkUsage(): Promise<UsageStatus> {
    this._ensureNotShutdown();

    const resp = await this._requestRaw('GET', this.apiPath('/billing/usage'));
    const data = (resp.data?.data ?? resp.data ?? {}) as any;
    const nestedUsage = data.usage ?? {};

    const pickBucket = (resource: 'agents' | 'traces' | 'users' | 'policies') => {
      const fromNested = nestedUsage?.[resource];
      if (fromNested && typeof fromNested === 'object') {
        return {
          current: this._toInt(fromNested.current, 0),
          max: this._toInt(fromNested.max, 0),
        };
      }

      const fromTopLevel = data?.[resource] ?? {};
      return {
        current: this._toInt(fromTopLevel.current, 0),
        max: this._toInt(fromTopLevel.max, 0),
      };
    };

    return {
      plan: String(data.plan ?? 'unknown'),
      agents: pickBucket('agents'),
      traces: pickBucket('traces'),
      users: pickBucket('users'),
      policies: pickBucket('policies'),
      upgradeUrl:
        String(data.upgradeUrl ?? '') || 'https://www.execlave.com/dashboard/billing',
    };
  }

  /** Flush remaining traces and shut down the SDK. */
  async shutdown(): Promise<void> {
    this._state = 'SHUTDOWN';
    if (this._flushTimer) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._bypassTimer) {
      clearInterval(this._bypassTimer);
      this._bypassTimer = null;
    }
    if (this._socket) {
      this._socket.disconnect();
      this._socket = null;
    }
    // Close open bypass windows and make a bounded, best-effort final delivery.
    // Runs before the trace flush so a slow trace endpoint cannot eat its budget.
    await this._bypassReporter?.drain({ timeoutMs: BYPASS_SHUTDOWN_TIMEOUT_MS });
    await this._doFlush();
    await this._otelExporter?.shutdown();
    this._log('Execlave SDK shut down');
  }

  // ========================================================================
  // Internal — called by Trace and Agent
  // ========================================================================

  /** @internal */
  _bufferTrace(payload: TracePayload): void {
    this._throwIfQuotaExceeded();

    // An agent credential may ingest only its own agent's traces, matched by
    // UUID: the local name given in registerAgent need not be the agent's
    // external ID on the platform.
    if (this._credentials && payload.agentId && !payload.agentUuid) {
      const agent = this._agents.get(payload.agentId);
      if (agent) payload.agentUuid = agent.id;
    }

    // Client-side PII scrubbing
    if (this._privacy.enabled) {
      this._applyPrivacy(payload);
    }

    // Client-side injection scanning
    if (this._enableInjectionScan) {
      const injection = this._scanInjection(payload);
      if (injection.detected) {
        if (!payload.metadata) payload.metadata = {};
        payload.metadata.injection_scan = injection;
      }
    }

    // Circular buffer — drop oldest when full
    if (this._buffer.length >= MAX_BUFFER_SIZE) {
      this._buffer.shift();
    }
    this._buffer.push(payload);
    this._log('Buffered trace %s (size: %d)', payload.traceId, this._buffer.length);

    // If sync mode or buffer is full, flush immediately
    if (!this._asyncMode || this._buffer.length >= this._batchSize) {
      this._doFlush().catch(this._logError.bind(this));
    }
  }

  /** @internal */
  _apiPath(path: string): string {
    return this.apiPath(path);
  }

  /** @internal */
  async _request(method: string, path: string, body?: unknown): Promise<any> {
    const resp = await this._requestRaw(method, path, body);
    return resp.data;
  }

  /**
   * The bearer for the next request (the API key, or a current federated
   * credential) and, when request signing is on, the HMAC key. The server
   * verifies a signature with the bearer the request presents, so the signing
   * key is always that same bearer.
   */
  private async _auth(): Promise<{ headers: Record<string, string>; sign?: { key: string } }> {
    const bearer = this._credentials ? (await this._credentials.get()).credential : this._apiKey;
    return {
      headers: { Authorization: `Bearer ${bearer}` },
      sign: this._signRequests ? { key: bearer } : undefined,
    };
  }

  /**
   * Exchange an identity provider token for an agent API credential. The
   * exchange endpoint is unauthenticated by design: the token is the proof.
   * A refusal (4xx other than 429) is an ExeclaveAuthError; rate limiting,
   * server errors and network failures are ExeclaveErrors, so callers can tell
   * a withdrawn identity from an outage.
   */
  private async _exchangeIdpToken(idpToken: string): Promise<ExchangedCredential> {
    const resp = await request({
      method: 'POST',
      url: `${this._baseUrl}${this.apiPath('/agent-credentials/exchange')}`,
      body: { token: idpToken },
      timeout: 10_000,
      resolveOnClientError: true,
    });
    if (resp.status === 429 || resp.status >= 500) {
      throw new ExeclaveError(`Credential exchange unavailable (${resp.status})`);
    }
    if (resp.status >= 400) {
      throw new ExeclaveAuthError(
        `Credential exchange refused (${resp.status}): ${resp.data?.error?.message ?? 'unknown reason'}`,
      );
    }
    return resp.data?.data as ExchangedCredential;
  }

  /**
   * Name the federated identity's agent `agentId` in this client (see
   * registerAgent). One client authenticates as exactly one agent.
   */
  private async _nameFederatedAgent(
    agentId: string,
    name: string,
    environment: string,
  ): Promise<Agent> {
    const { agentId: agentUuid } = await this._credentials!.get();
    const existing = this._agents.get(agentId);
    if (existing) return existing;
    if (this._agents.size > 0) {
      const [named] = this._agents.keys();
      throw new ExeclaveError(
        `This client authenticates as one agent, already registered as '${named}'`,
      );
    }
    const agent = new Agent(this, { id: agentUuid, agentId, name, environment, status: 'active' });
    this._agents.set(agentId, agent);
    return agent;
  }

  private async _requestRaw(
    method: string,
    path: string,
    body?: unknown,
    resolveOnClientError = false,
  ): Promise<{ status: number; data: any }> {
    const url = `${this._baseUrl}${path}`;
    const auth = await this._auth();
    return request({
      method,
      url,
      headers: auth.headers,
      body,
      resolveOnClientError,
      sign: auth.sign,
    });
  }

  // ========================================================================
  // Private
  // ========================================================================

  /**
   * Resolve an external agentId string to the internal UUID.
   * Prefer the internal UUID when we have a cached Agent. If no match is found,
   * return the original value; SDK-facing endpoints accept external agentId strings too.
   */
  private _resolveAgentId(agentId: string): string {
    const agent = this._agents.get(agentId);
    if (agent) {
      return agent.id; // internal UUID
    }
    // Maybe the caller already passed a UUID — return as-is
    return agentId;
  }

  private _extractAgentPayload(response: any, agentId: string, environment?: string): AgentData {
    const payload = response?.data ?? response;

    if (payload && !Array.isArray(payload) && typeof payload === 'object') {
      const responseAgentId = (payload as Partial<AgentData>).agentId;
      if (!responseAgentId || responseAgentId === agentId) {
        return payload as AgentData;
      }
      throw new ExeclaveError(
        `Agent registration returned agentId '${responseAgentId}' instead of '${agentId}'`,
      );
    }

    if (Array.isArray(payload)) {
      const agents = payload.filter(
        (item): item is AgentData => item && typeof item === 'object' && 'agentId' in item,
      );
      const matches = agents.filter((item) => item.agentId === agentId);
      if (environment) {
        const environmentMatch = matches.find((item) => item.environment === environment);
        if (environmentMatch) return environmentMatch;
      }
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        throw new ExeclaveError(
          `Agent registration returned multiple entries for agentId '${agentId}'`,
        );
      }
      throw new ExeclaveError(
        `Agent registration response did not include agentId '${agentId}'`,
      );
    }

    throw new ExeclaveError(
      `Agent registration returned unexpected response shape: ${typeof payload}`,
    );
  }

  /**
   * p3 — attach a signed agent credential to each trace in the batch. Resolves one
   * credential per unique agentId (cached by {@link getAgentCredential}) and stamps
   * its token onto every trace for that agent. Best-effort: a failure to issue a
   * credential for an agent leaves that agent's traces unstamped and never throws,
   * so identity stamping can never block or drop trace ingestion.
   */
  private async _stampBatchIdentities(batch: TracePayload[]): Promise<void> {
    const agentIds = new Set<string>();
    for (const trace of batch) {
      if (trace.agentId && !trace.agentCredential) agentIds.add(trace.agentId);
    }
    if (agentIds.size === 0) return;

    const tokens = new Map<string, string>();
    for (const agentId of agentIds) {
      try {
        const cred = await this.getAgentCredential(agentId);
        if (cred?.credential) tokens.set(agentId, cred.credential);
      } catch (err) {
        this._log('Identity stamping skipped for agent %s: %s', agentId, (err as Error).message);
      }
    }

    for (const trace of batch) {
      if (trace.agentId && !trace.agentCredential) {
        const token = tokens.get(trace.agentId);
        if (token) trace.agentCredential = token;
      }
    }
  }

  /**
   * The per-trace refusals in an ingest response body. Falls back to one
   * rejection per trace in the chunk when a 4xx names no trace, so a refused
   * chunk is never reported as nothing.
   */
  private _rejectionsFrom(body: any, chunk: TracePayload[], wholeChunk: boolean): TraceRejection[] {
    const listed = Array.isArray(body?.errors) ? body.errors : [];
    const rejections: TraceRejection[] = listed
      .filter((e: any) => e && typeof e === 'object')
      .map((e: any) => ({
        traceId: String(e.traceId ?? ''),
        code: typeof e.code === 'string' ? e.code : undefined,
        message: String(e.error ?? e.message ?? 'Rejected'),
      }));
    if (rejections.length > 0 || !wholeChunk) return rejections;

    const code = typeof body?.error?.code === 'string' ? body.error.code : undefined;
    const message = String(body?.error?.message ?? 'Trace ingestion rejected');
    return chunk.map((t) => ({ traceId: t.traceId, code, message }));
  }

  /**
   * Tell the application that traces were refused. A refused trace is lost
   * data, so this is not gated on `debug`: with no `onTraceRejected` handler it
   * goes to console.error. A faulty handler must never break the flush.
   */
  private _reportRejections(rejections: TraceRejection[]): void {
    if (rejections.length === 0) return;
    if (this._onTraceRejected) {
      try {
        this._onTraceRejected(rejections);
      } catch (err) {
        this._logError(err);
      }
      return;
    }
    const first = rejections[0];
    console.error(
      `[Execlave] ${rejections.length} trace(s) were rejected by the platform and NOT stored. ` +
        `First: ${first.traceId}${first.code ? ` [${first.code}]` : ''}: ${first.message} ` +
        'Set onTraceRejected to handle rejections.',
    );
  }

  private async _doFlush(): Promise<FlushResult> {
    const result: FlushResult = { sent: 0, rejected: [], undelivered: 0 };
    if (this._buffer.length === 0) return result;

    const batch = this._buffer.splice(0, this._buffer.length);

    // OTLP mode — delegate to OTel exporter
    if (this._mode === 'otlp') {
      if (this._otelReady) await this._otelReady;
      if (this._otelExporter) {
        for (let i = 0; i < batch.length; i += this._batchSize) {
          const chunk = batch.slice(i, i + this._batchSize);
          try {
            this._otelExporter.exportTraces(chunk);
            result.sent += chunk.length;
            this._log('Exported %d traces via OTLP', chunk.length);
          } catch (err) {
            this._logError(`OTLP export failed for ${chunk.length} traces: ${(err as Error).message}`);
          }
        }
      } else {
        this._logError('OTel exporter not ready — dropping traces');
      }
      return result;
    }

    // p3 — best-effort: attach signed agent credentials before sending.
    if (this._stampIdentity) {
      await this._stampBatchIdentities(batch);
    }

    // Native mode — POST to Execlave API
    for (let i = 0; i < batch.length; i += this._batchSize) {
      const chunk = batch.slice(i, i + this._batchSize);
      let retries = 0;
      while (retries < 3) {
        try {
          const resp = await this._requestRaw(
            'POST',
            this.apiPath('/traces/ingest'),
            { traces: chunk },
            true,
          );

          if (resp.status === 402) {
            const quotaError = this._quotaErrorFromBody(resp.data);
            this._setQuotaExceeded(quotaError);
            this._logError(`Trace quota exceeded while flushing ${chunk.length} traces: ${quotaError.message}`);
            result.undelivered += chunk.length;
            break;
          }

          // A 4xx other than 408/429 is a permanent rejection of this exact
          // payload: retrying it cannot succeed and only delays the drop.
          // Report it once, loudly, with the server's reason.
          if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
            this._logError(
              `Trace ingestion rejected (${resp.status}); dropping ${chunk.length} traces without retry: ` +
                `${resp.data?.error?.message ?? 'Unknown error'}`,
            );
            result.rejected.push(...this._rejectionsFrom(resp.data, chunk, true));
            break;
          }

          if (resp.status >= 400) {
            throw new ExeclaveError(
              `Trace ingestion failed (${resp.status}): ${resp.data?.error?.message ?? 'Unknown error'}`,
            );
          }

          // A 2xx can still refuse individual traces (errors[]): the batch
          // was accepted, those traces were not stored.
          const refused = this._rejectionsFrom(resp.data, chunk, false);
          result.rejected.push(...refused);
          result.sent += chunk.length - refused.length;
          this._log('Flushed %d traces (%d rejected)', chunk.length, refused.length);
          break;
        } catch (err) {
          retries++;
          if (retries >= 3) {
            this._logError(`Failed to flush ${chunk.length} traces after 3 retries: ${(err as Error).message}`);
            result.undelivered += chunk.length;
          } else {
            await this._sleep(2 ** retries * 500);
          }
        }
      }
    }

    this._reportRejections(result.rejected);
    return result;
  }

  private async _statusPoll(): Promise<void> {
    for (const [agentId, agent] of this._agents) {
      try {
        const resp = await this._request('GET', this.apiPath(`/agents/${agent.id}/status-poll`));
        const newStatus = resp.data?.status ?? 'active';

        if (newStatus === 'paused' && this._state === 'ACTIVE') {
          this._state = 'PAUSED';
          agent.status = 'paused';
          // Drop any cached ALLOW decisions immediately — a paused agent must
          // not keep executing on stale cache entries for the cache TTL.
          this._policyCache.clear();
          this._log('Agent %s has been PAUSED via kill switch', agentId);
        } else if (newStatus === 'active' && this._state === 'PAUSED') {
          this._state = 'ACTIVE';
          agent.status = 'active';
          this._log('Agent %s has been RESUMED', agentId);
        }

        agent.status = newStatus;
      } catch {
        this._log('Status poll failed for agent %s', agentId);
      }
    }
  }

  // ========================================================================
  // Privacy & Injection Scanning
  // ========================================================================

  private _hashPii(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
  }

  /**
   * Every string (and number) leaf of a value, joined: what a pattern scanner should read.
   * Recurses through arrays and objects. Coercing items with String() reduced each object in
   * a message array to "[object Object]", so nothing inside it was ever scanned.
   */
  private _toText(data: unknown): string {
    const parts: string[] = [];
    const path = new Set<object>();
    const walk = (value: unknown, depth: number): void => {
      if (depth > MAX_PRIVACY_DEPTH || value == null) return;
      if (typeof value === 'string') {
        parts.push(value);
      } else if (typeof value === 'number' || typeof value === 'bigint') {
        parts.push(String(value));
      } else if (typeof value === 'object') {
        if (path.has(value as object)) return;
        path.add(value as object);
        for (const item of Array.isArray(value) ? value : Object.values(value as object)) {
          walk(item, depth + 1);
        }
        path.delete(value as object);
      }
    };
    walk(data, 0);
    return parts.join(' ');
  }

  private _scrubText(text: string): string {
    if (!text) return text ?? '';
    let result = text;
    for (const [piiType, pattern] of Object.entries(PII_PATTERNS)) {
      result = result.replace(new RegExp(pattern.source, pattern.flags), `[${piiType.toUpperCase()}_REDACTED]`);
    }
    return result;
  }

  /**
   * A copy of `value` with PII replaced in every string, however deeply nested. The caller's
   * own objects are never modified. What cannot be scrubbed safely is dropped instead of
   * passed through: a cycle becomes '[CIRCULAR]', anything past the depth limit becomes
   * '[REDACTED_DEPTH_LIMIT]'. A number that holds PII becomes its redacted string.
   */
  private _scrubValue(value: unknown, path: Set<object>, depth: number): unknown {
    if (typeof value === 'string') return this._scrubText(value);
    if (typeof value === 'number' || typeof value === 'bigint') {
      const text = String(value);
      const scrubbed = this._scrubText(text);
      return scrubbed === text ? value : scrubbed;
    }
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Date) return value;
    if (depth > MAX_PRIVACY_DEPTH) return '[REDACTED_DEPTH_LIMIT]';
    if (path.has(value)) return '[CIRCULAR]';

    path.add(value);
    let result: unknown;
    if (Array.isArray(value)) {
      result = value.map((item) => this._scrubValue(item, path, depth + 1));
    } else {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        copy[key] = this._scrubValue(item, path, depth + 1);
      }
      result = copy;
    }
    path.delete(value);
    return result;
  }

  private _detectPii(text: string): Array<[string, string[]]> {
    const found: Array<[string, string[]]> = [];
    for (const [piiType, pattern] of Object.entries(PII_PATTERNS)) {
      const matches = text.match(new RegExp(pattern.source, pattern.flags));
      if (matches && matches.length > 0) found.push([piiType, matches]);
    }
    return found;
  }

  private _applyPrivacy(payload: TracePayload): void {
    const scrubFields = this._privacy.scrubFields ?? ['input', 'output'];
    const hashPii = this._privacy.hashPii ?? true;
    const piiSummary: Record<string, { count: number; hashes: string[] }> = {};
    let incomplete = false;

    for (const field of scrubFields) {
      const value = (payload as any)[field];
      if (!value) continue;
      const found = this._detectPii(this._toText(value));
      for (const [piiType, matches] of found) {
        if (!piiSummary[piiType]) piiSummary[piiType] = { count: 0, hashes: [] };
        piiSummary[piiType].count += matches.length;
        if (hashPii) {
          piiSummary[piiType].hashes.push(...matches.map((m: string) => this._hashPii(m)));
        }
      }

      // Always scrub, even when nothing was detected: detection stops at the depth limit, and
      // anything deeper must be dropped by the scrub rather than slip through unread.
      const scrubbed = this._scrubValue(value, new Set(), 0);
      (payload as any)[field] = scrubbed;
      // Attest only what is true: re-scan what will actually be sent. PII spanning two values,
      // for example, is detected in the joined text but cannot be removed value by value.
      if (this._detectPii(this._toText(scrubbed)).length > 0) incomplete = true;
    }

    if (Object.keys(piiSummary).length > 0) {
      if (!payload.metadata) payload.metadata = {};
      payload.metadata.pii_detected = piiSummary;
      payload.metadata.pii_scrubbed = !incomplete;
    }
  }

  private _scanInjection(payload: TracePayload): { detected: boolean; risk_level: string; patterns_matched: string[] } {
    const text = this._toText(payload.input);
    if (!text) return { detected: false, risk_level: 'none', patterns_matched: [] };

    const matched: string[] = [];
    for (const pattern of INJECTION_PATTERNS) {
      if (pattern.test(text)) {
        matched.push(pattern.source);
      }
    }

    const count = matched.length;
    let risk: string;
    if (count === 0) risk = 'none';
    else if (count === 1) risk = 'low';
    else if (count <= 3) risk = 'medium';
    else if (count <= 5) risk = 'high';
    else risk = 'critical';

    return { detected: count > 0, risk_level: risk, patterns_matched: matched };
  }

  // ========================================================================
  // Helpers
  // ========================================================================

  /**
   * The agent ID a bypass window is reported under. With an agent credential
   * the platform accepts only the credential's own agent, by UUID or external
   * ID, and the local registerAgent name need not be the external ID.
   */
  private _reportedAgentId(agentId: string): string {
    return this._credentials ? this._resolveAgentId(agentId) : agentId;
  }

  private _firstAgentId(): string | undefined {
    const first = this._agents.values().next();
    return first.done ? undefined : first.value.agentId;
  }

  private _firstAgent(): Agent | undefined {
    const first = this._agents.values().next();
    return first.done ? undefined : first.value;
  }

  private _ensureNotShutdown(): void {
    if (this._state === 'SHUTDOWN') {
      throw new ExeclaveError('SDK has been shut down. Call not allowed.');
    }
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Connect to the Socket.IO /sdk namespace for real-time control channel.
   * Falls back silently to HTTP polling if socket.io-client is not installed.
   */
  private _connectWebSocket(): void {
    try {
      // Dynamic require — socket.io-client is an optional peer dependency
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { io } = require('socket.io-client');

      // Use the first registered agent's agentId if available
      const agentId = this._firstAgentId();

      // With an agent credential the handshake runs again on every reconnect,
      // so it is a callback that fetches a current credential. The server
      // joins the socket to its own agent's room only and disconnects it when
      // the credential expires.
      const credentials = this._credentials;
      const auth = credentials
        ? (cb: (data: Record<string, unknown>) => void) => {
            credentials.get().then(
              (c) => cb({ agentCredential: c.credential }),
              (err: Error) => {
                this._log('WebSocket credential unavailable: %s', err.message);
                cb({}); // refused by the server; status polling continues
              },
            );
          }
        : { apiKey: this._apiKey, agentId };

      this._socket = io(`${this._baseUrl}/sdk`, {
        auth,
        transports: ['websocket'],
        reconnection: true,
        reconnectionDelay: 2000,
        reconnectionAttempts: 10,
      });

      this._socket.on(
        'agent.status_updated',
        (data: { agentId: string; status: string; reason?: string }) => {
          // The event names the agent by internal UUID; the map is keyed by
          // the external (or local) agentId.
          const agent = data.agentId
            ? [...this._agents.values()].find((a) => a.id === data.agentId) ??
              this._agents.get(data.agentId)
            : undefined;

          if (data.status === 'paused' && this._state === 'ACTIVE') {
            this._state = 'PAUSED';
            if (agent) agent.status = 'paused';
            // Drop cached ALLOW decisions the instant a pause arrives.
            this._policyCache.clear();
            this._log(
              'Agent %s PAUSED via WebSocket kill switch (reason: %s)',
              data.agentId,
              data.reason ?? 'none',
            );
          } else if (data.status === 'active' && this._state === 'PAUSED') {
            this._state = 'ACTIVE';
            if (agent) agent.status = 'active';
            this._log('Agent %s RESUMED via WebSocket', data.agentId);
          }
        },
      );

      this._socket.on('connect', () => {
        this._log('WebSocket control channel connected');
      });

      // A server-side disconnect is not retried by socket.io-client. With an
      // agent credential it is the expected one at credential expiry, so
      // reconnect; the auth callback supplies a fresh credential.
      this._socket.on('disconnect', (reason: string) => {
        if (credentials && reason === 'io server disconnect' && this._state !== 'SHUTDOWN') {
          this._socket?.connect();
        }
      });

      this._socket.on('connect_error', (err: Error) => {
        // Silently fall back to HTTP polling — no user action needed
        this._log('WebSocket connect error: %s — falling back to HTTP polling', err.message);
      });
    } catch {
      // socket.io-client not installed — HTTP polling continues as fallback
    }
  }

  /**
   * Report that enforcement was bypassed and the action proceeded anyway.
   *
   * Timestamped here rather than by the listener so the ungoverned window is
   * recorded at the moment it happened. The handler is invoked synchronously
   * and any exception it throws is swallowed: a faulty listener must never be
   * able to break the enforcement path it is only observing.
   */
  private _emitBypass(event: Omit<EnforcementBypassEvent, 'timestamp'>): void {
    // Record for the platform FIRST and independently of the listener: a caller
    // who wired no callback still deserves a server-side record, and a listener
    // that throws must not be able to stop it. Synchronous and never throws.
    this._bypassReporter?.record({
      reason: event.reason,
      source: event.source,
      agentId: this._reportedAgentId(event.agentId),
      message: event.message,
      status: event.status,
      consecutiveFailures: event.consecutiveFailures,
    });
    if (!this._onEnforcementBypassed) return;
    try {
      this._onEnforcementBypassed({ ...event, timestamp: new Date().toISOString() });
    } catch (err) {
      this._logError(err);
    }
  }

  private _log(msg: string, ...args: unknown[]): void {
    if (this._debug) {
      // Callers write `%s` placeholders, but passing `msg` through as data (to
      // avoid CWE-134) meant the placeholders were never substituted and debug
      // output read "Policy cache hit for %s agent-1".
      //
      // Substitution is done here instead, then handed to console as DATA. That
      // keeps both properties: the placeholders resolve, and no
      // externally-influenced text is ever interpreted as a format specifier —
      // interpolation is a single non-recursive pass, so a `%s` occurring
      // inside a substituted value cannot consume the next argument.
      console.debug('[Execlave]', formatLogMessage(msg, args));
    }
  }

  private _logError(msg: string | unknown): void {
    if (this._debug) {
      console.error('[Execlave]', msg);
    }
  }
}
