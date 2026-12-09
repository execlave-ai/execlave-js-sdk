/**
 * Agent object returned from `exe.registerAgent()`.
 *
 * Provides prompt management methods and exposes agent metadata.
 */

import type { AgentData, AgentStatus, DeployPromptOptions, PromptVersionData } from './types';

/** Back-reference interface — avoids circular imports. */
interface ClientRef {
  _request(method: string, path: string, body?: unknown): Promise<any>;
  _apiPath(path: string): string;
}

export class Agent {
  readonly id: string;
  readonly agentId: string;
  readonly name: string;
  readonly environment: string;
  status: string;

  private _client: ClientRef;
  private _data: AgentData;

  constructor(client: ClientRef, data: AgentData) {
    this._client = client;
    this._data = data;
    this.id = data.id;
    this.agentId = data.agentId;
    this.name = data.name;
    this.environment = data.environment;
    this.status = data.status;
  }

  /** Whether this agent is currently paused via the kill switch. */
  get isPaused(): boolean {
    return this.status === 'paused';
  }

  /**
   * Submit a new prompt version for this agent. It starts as `pending`: an
   * admin approves it, then deploys it (see `promoteToProduction`).
   *
   * @returns The created PromptVersion metadata.
   */
  async deployPrompt(opts: DeployPromptOptions): Promise<PromptVersionData> {
    const { temperature, max_tokens, maxTokens, ...otherParams } = opts.modelParameters ?? {};
    const tokens = maxTokens ?? max_tokens;
    const changeSummary = opts.changeDescription ?? opts.changeType;
    // The API schema is strict and its optional fields take no null: send a
    // field only when it has a value.
    const payload: Record<string, unknown> = {
      agentId: this.id,
      promptTemplate: opts.promptTemplate,
      ...(opts.systemMessage !== undefined ? { systemMessage: opts.systemMessage } : {}),
      ...(opts.modelName !== undefined ? { modelName: opts.modelName } : {}),
      ...(typeof temperature === 'number' ? { temperature } : {}),
      ...(typeof tokens === 'number' ? { maxTokens: tokens } : {}),
      ...(Object.keys(otherParams).length > 0 ? { otherParams } : {}),
      ...(changeSummary !== undefined ? { changeSummary } : {}),
      ...(opts.versionTag !== undefined ? { versionTag: opts.versionTag } : {}),
    };

    const resp = await this._client._request('POST', this._client._apiPath('/prompt-versions'), payload);
    return resp.data as PromptVersionData;
  }

  /**
   * Get the active prompt version for this agent: the deployed version the
   * agent runs now. An agent has at most one.
   *
   * @returns PromptVersionData or null if no version is active.
   */
  async getCurrentPrompt(): Promise<PromptVersionData | null> {
    const resp = await this._client._request(
      'GET',
      `${this._client._apiPath('/prompt-versions')}?agentId=${encodeURIComponent(this.id)}&status=deployed&limit=100`
    );
    const versions = resp.data as PromptVersionData[];
    return versions.find((v) => v.isActive) ?? null;
  }

  /**
   * List all prompt versions for this agent.
   */
  async listPromptVersions(): Promise<PromptVersionData[]> {
    const resp = await this._client._request(
      'GET',
      `${this._client._apiPath('/prompt-versions')}?agentId=${encodeURIComponent(this.id)}&limit=100`
    );
    return resp.data as PromptVersionData[];
  }

  /** Refresh agent status from the API. */
  async refreshStatus(): Promise<string> {
    const resp = await this._client._request('GET', this._client._apiPath(`/agents/${this.id}/status-poll`));
    this.status = resp.data?.status ?? this.status;
    return this.status;
  }

  /**
   * Rollback to a specific prompt version.
   *
   * @param versionNumber - The version number to rollback to.
   * @param reason        - Required reason for the rollback.
   * @returns The activated PromptVersionData.
   */
  async rollbackToVersion(versionNumber: number, reason: string): Promise<PromptVersionData> {
    const versions = await this.listPromptVersions();
    const target = versions.find((v) => v.versionNumber === versionNumber);
    if (!target) {
      throw new Error(`Prompt version ${versionNumber} not found for agent ${this.agentId}`);
    }
    const resp = await this._client._request('POST', this._client._apiPath(`/prompt-versions/${target.id}/rollback`), {
      reason,
    });
    return resp.data as PromptVersionData;
  }

  /**
   * Deploy an approved prompt version to production. It becomes the agent's
   * active version. Needs the Admin role; a version that is not approved is
   * refused.
   *
   * @param versionId - The version ID to deploy.
   * @param _opts     - Deprecated and ignored: the API always requires an
   *                    approved version and stores no deployment notes.
   * @returns The deployed PromptVersionData.
   */
  async promoteToProduction(
    versionId: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _opts?: { requireApproval?: boolean; deploymentNotes?: string }
  ): Promise<PromptVersionData> {
    const resp = await this._client._request('POST', this._client._apiPath(`/prompt-versions/${versionId}/deploy`), {
      environment: 'production',
    });
    return resp.data as PromptVersionData;
  }

  /** Return raw agent data. */
  toJSON(): AgentData {
    return { ...this._data, status: this.status as AgentStatus };
  }
}
