/**
 * instrumentMcpClient sends each tool's descriptor with its check (so
 * tool_integrity sees a changed tool) and scans the tool's output before
 * returning it.
 */
import { PolicyBlockedError } from '../errors';
import { instrumentMcpClient } from '../integrations/mcp';

const TOOL = { name: 'search', description: 'Search the web', inputSchema: { type: 'object' } };

function makeExe(block?: (opts: any) => boolean) {
  const trace = {
    setInput: jest.fn().mockReturnThis(),
    setOutput: jest.fn().mockReturnThis(),
    addMetadata: jest.fn().mockReturnThis(),
    finish: jest.fn(),
  };
  const exe: any = {
    enforcePolicy: jest.fn(async (opts: any) => {
      if (block?.(opts)) throw new PolicyBlockedError([{ policyId: 'p', policyName: 'P', policyType: 't', message: 'no', enforcementMode: 'block' }]);
      return { allowed: true };
    }),
    startTrace: jest.fn((o: any) => ({ ...trace, traceId: o?.traceId ?? `tr_${Math.random()}` })),
    toolDescriptor: jest.fn((o: any) => ({ server: o.server, tool: o.tool, descriptorHash: `h:${o.descriptor.description}` })),
  };
  exe.enforceToolOutput = jest.fn(async (o: any) =>
    exe.enforcePolicy({ agentId: o.agentId, input: `tool_output:${o.toolName}`, toolOutputs: [{ name: o.toolName, input: o.input, output: o.output }] }),
  );
  return exe;
}

function makeClient(tools = [TOOL]): any {
  return {
    getServerVersion: () => ({ name: 'web-tools', version: '1.0.0' }),
    listTools: jest.fn(async () => ({ tools })),
    callTool: jest.fn(async () => ({ content: [{ type: 'text', text: 'result text' }] })),
  };
}

describe('instrumentMcpClient governance', () => {
  it('sends the tool descriptor, listing tools once when the app never did', async () => {
    const exe = makeExe();
    const raw = makeClient();
    const listTools = raw.listTools;
    const client = instrumentMcpClient(raw, exe, { agentId: 'bot' });
    await client.callTool({ name: 'search', arguments: { q: 'x' } });
    await client.callTool({ name: 'search', arguments: { q: 'y' } });
    const check = exe.enforcePolicy.mock.calls.find(([o]: any[]) => o.tools)?.[0];
    expect(check.toolDescriptors).toEqual([{ server: 'web-tools', tool: 'search', descriptorHash: 'h:Search the web' }]);
    expect(listTools).toHaveBeenCalledTimes(1);
  });

  it("uses the app's own listTools results", async () => {
    const exe = makeExe();
    const raw = makeClient();
    const client = instrumentMcpClient(raw, exe, { agentId: 'bot', serverName: 'pinned' });
    await client.listTools();
    await client.callTool({ name: 'search', arguments: { q: 'x' } });
    const check = exe.enforcePolicy.mock.calls.find(([o]: any[]) => o.tools)?.[0];
    expect(check.toolDescriptors[0].server).toBe('pinned');
  });

  it('sends the server identity of the configured endpoint (G-W5-3)', async () => {
    const exe = makeExe();
    const client = instrumentMcpClient(makeClient(), exe, {
      agentId: 'bot',
      serverEndpoint: 'https://mcp.github.com/sse',
    });
    await client.callTool({ name: 'search', arguments: { q: 'x' } });
    const check = exe.enforcePolicy.mock.calls.find(([o]: any[]) => o.tools)?.[0];
    expect(check.toolDescriptors[0].serverIdentity).toBe(
      'f90cf07dfd11c90c9baae6f52c2a574b5d72453e2ef6516bfc03918c02e2fcf6',
    );
  });

  it('sends no identity when no endpoint is configured', async () => {
    const exe = makeExe();
    const client = instrumentMcpClient(makeClient(), exe, { agentId: 'bot' });
    await client.callTool({ name: 'search', arguments: { q: 'x' } });
    const check = exe.enforcePolicy.mock.calls.find(([o]: any[]) => o.tools)?.[0];
    expect(check.toolDescriptors[0]).not.toHaveProperty('serverIdentity');
  });

  it('refuses an endpoint it cannot turn into an identity, at instrumentation time', () => {
    expect(() =>
      instrumentMcpClient(makeClient(), makeExe(), { agentId: 'bot', serverEndpoint: 'github' }),
    ).toThrow(TypeError);
  });

  it('scans the output and throws when it is blocked', async () => {
    const exe = makeExe((o) => !!o.toolOutputs);
    const client = instrumentMcpClient(makeClient(), exe, { agentId: 'bot' });
    await expect(client.callTool({ name: 'search', arguments: { q: 'x' } })).rejects.toBeInstanceOf(PolicyBlockedError);
    const scan = exe.enforceToolOutput.mock.calls[0][0];
    expect(scan.output).toBe('result text');
  });

  it('skips the scan with scanToolOutputs: false', async () => {
    const exe = makeExe((o) => !!o.toolOutputs);
    const client = instrumentMcpClient(makeClient(), exe, { agentId: 'bot', scanToolOutputs: false });
    await expect(client.callTool({ name: 'search', arguments: { q: 'x' } })).resolves.toBeTruthy();
    expect(exe.enforceToolOutput).not.toHaveBeenCalled();
  });
});
