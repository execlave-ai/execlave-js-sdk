// A local stand-in for the Execlave API, so the framework tests run against
// real framework installs with no credentials and no live service. It answers
// the enforcement endpoint with allow or block, records every request, and
// accepts traces.
import http from 'node:http';

export async function startPolicyServer({ decide = () => 'allow', blockViolation } = {}) {
  const requests = [];
  const violation = blockViolation ?? {
    policyId: 'p1',
    policyName: 'Block refunds',
    policyType: 'tool_invocation',
    message: 'Tool invocation denied for: issue_refund',
    enforcementMode: 'block',
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method, url: req.url, body });
      const send = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.url.endsWith('/policies/enforce')) {
        if (decide(body) === 'block') return send(403, { allowed: false, violations: [violation] });
        return send(200, { allowed: true });
      }
      if (req.url.includes('/traces')) return send(200, { accepted: 1 });
      return send(200, {});
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    enforced: () => requests.filter((r) => r.url.endsWith('/policies/enforce')).map((r) => r.body),
    close: () => new Promise((r) => server.close(r)),
  };
}

export function clientOptions(baseUrl, extra = {}) {
  return {
    apiKey: 'exe_test_key_0123456789',
    baseUrl,
    asyncMode: false,
    enableControlChannel: false,
    enableInjectionScan: false,
    reportBypassesToPlatform: false,
    ...extra,
  };
}
