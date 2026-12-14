/**
 * Execlave JavaScript/TypeScript SDK
 *
 * Official SDK for integrating AI agents with the Execlave governance platform.
 * Provides tracing, prompt management, and governance capabilities.
 */

export { Execlave } from './client';
export { Execlave as ExeclaveClient } from './client'; // backward-compat alias
export { Agent } from './agent';
export { Trace } from './trace';
export { runOpenAIChat, runLangChain } from './connectors';
export {
  createStreamGuard,
  withCanary,
  detectCanaryLeak,
  canaryForms,
  longestVerbatimRun,
  guardStream,
  StreamLeakError,
} from './streamGuard';
export type { StreamGuard, StreamGuardOptions, StreamLeak } from './streamGuard';
export { serverIdentityOf, canonicalServerEndpoint } from './serverIdentity';
export type { McpServerEndpoint } from './serverIdentity';
export {
  ExeclaveError,
  ExeclaveAuthError,
  EnforcementHaltError,
  isEnforcementError,
  findEnforcementError,
  AgentPausedError,
  PolicyBlockedError,
  ValidatorDeniedError,
  ToolIntegrityError,
  policyBlockedErrorFromViolations,
  PolicyDeniedError,
  ApprovalTimeoutError,
  CertificateMismatchError,
  ApprovalVerificationError,
  EnforcementUnavailableError,
  EnforcementCheckFailedError,
  VerdictRejectedError,
  EnforcementAuthError,
  MetadataContractError,
  QuotaExceededError,
  PlanLimitExceededError,
  EnforcementPlanLimitError,
} from './errors';
export type {
  ExeclaveConfig,
  PrivacyConfig,
  RegisterAgentOptions,
  ReportAgentMetadataOptions,
  ReportToolBaselineOptions,
  ToolDescriptorInput,
  ToolCall,
  AutonomyLevel,
  TraceOptions,
  DeployPromptOptions,
  PromptVersionData,
  AgentData,
  AgentStatus,
  TraceStatus,
  EffectEvidence,
  Environment,
  EnforcePolicyOptions,
  EnforceResult,
  EnforceOutputOptions,
  EnforceOutputResult,
  EnforcementBypassEvent,
  TraceRejection,
  FlushResult,
  EnforcementBypassReason,
  EnforceViolation,
  AuthorizeCallOptions,
  AuthorizeResult,
  DiscoveredAgent,
  UsageBucket,
  UsageStatus,
} from './types';
