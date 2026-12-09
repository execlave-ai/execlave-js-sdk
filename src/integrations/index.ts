/**
 * Framework adapters for @execlave/sdk.
 *
 * Each integration is intentionally not re-exported from the SDK root
 * so installing `@execlave/sdk` does not pull framework peerDeps.
 * Import directly:
 *
 *     import { ExeclaveCallbackHandler } from '@execlave/sdk/integrations/langchain';
 */

export { ExeclaveCallbackHandler } from './langchain';
export type { ExeclaveCallbackHandlerOptions } from './langchain';
export { execlaveMiddleware } from './langchain-middleware';
export type { ExeclaveMiddlewareOptions, ExeclaveAgentMiddleware } from './langchain-middleware';

export { ExeclaveTracingProcessor } from './openai-agents';
export type { ExeclaveTracingProcessorOptions } from './openai-agents';
export {
  execlaveToolGuardrail,
  execlaveToolOutputGuardrail,
  execlaveInputGuardrail,
  guardAgentTools,
} from './openai-agents';
export type { ExeclaveGuardrailOptions, GuardAgentToolsOptions } from './openai-agents';

export { instrumentCrew } from './crewai';
export type { InstrumentCrewOptions } from './crewai';

export { instrumentOpenAI } from './openai-chat';
export type { InstrumentOpenAIOptions } from './openai-chat';

export { instrumentMcpClient } from './mcp';
export type { InstrumentMcpClientOptions } from './mcp';
