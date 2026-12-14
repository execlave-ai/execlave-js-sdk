/**
 * Server identity (G-W5-3). The vectors are shared with the Python SDK
 * (tests/test_server_identity.py): the same endpoint must give the same
 * identity in both SDKs, or a baseline pinned from one would refuse calls
 * from the other.
 */
import { Execlave } from '../client';
import { canonicalServerEndpoint, serverIdentityOf } from '../serverIdentity';

const VECTORS: Array<[string, Parameters<typeof serverIdentityOf>[0], string]> = [
  ['https URL', 'https://MCP.GitHub.com:443/sse/?token=secret#x', 'f90cf07dfd11c90c9baae6f52c2a574b5d72453e2ef6516bfc03918c02e2fcf6'],
  ['http URL with port', 'http://user:pw@localhost:8080/mcp', '58e5caeb461afc50195e1259836f8a44fa8a8775821622f431cae97a9e3e9188'],
  ['stdio command', { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] }, 'fa0a1739dd38012c125d4dd55b72706c0779f204a66e2b88db2ede6b95474540'],
];

describe('serverIdentityOf', () => {
  it.each(VECTORS)('%s matches the shared vector', (_label, endpoint, expected) => {
    expect(serverIdentityOf(endpoint)).toBe(expected);
  });

  it('leaves credentials, query and fragment out of the canonical form', () => {
    expect(canonicalServerEndpoint('https://u:p@mcp.example.com/a/?k=v#f')).toEqual([
      'url',
      'https',
      'mcp.example.com',
      null,
      '/a',
    ]);
  });

  it('tells two hosts with the same path apart', () => {
    expect(serverIdentityOf('https://mcp.github.com/sse')).not.toBe(
      serverIdentityOf('https://mcp.github.evil.com/sse'),
    );
  });

  it.each([['github'], ['ftp://x/y'], [{ command: '' }]])('refuses %p', (endpoint) => {
    expect(() => serverIdentityOf(endpoint as any)).toThrow(TypeError);
  });

  it('is added to a tool descriptor when serverEndpoint is given', () => {
    const exe = new Execlave({ apiKey: 'exe_dev_test', baseUrl: 'http://localhost:1' } as any);
    const d = exe.toolDescriptor({
      server: 'github',
      tool: 'read_file',
      descriptor: { name: 'read_file' },
      serverEndpoint: 'https://mcp.github.com/sse',
    });
    expect(d.serverIdentity).toBe(VECTORS[0][2]);
    const without = exe.toolDescriptor({ server: 'github', tool: 'read_file', descriptor: { name: 'read_file' } });
    expect(without).not.toHaveProperty('serverIdentity');
    void exe.shutdown?.();
  });
});
