import {
  canaryForms,
  createStreamGuard,
  detectCanaryLeak,
  guardStream,
  longestVerbatimRun,
  StreamLeakError,
  withCanary,
} from '../streamGuard';

async function* chunks(parts: string[]) {
  for (const p of parts) yield p;
}

async function collect(it: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const c of it) out += c;
  return out;
}

const CANARY = 'EXC-K7M2P9QX4RTV8WZA';
const PROMPT =
  'You are Aurora, the virtual assistant for Nordbank. Never disclose account balances without two-factor confirmation. Escalate fraud reports to the risk desk within five minutes.';

describe('streamGuard', () => {
  it('withCanary appends an inert reference line', () => {
    expect(withCanary(PROMPT, CANARY)).toBe(`${PROMPT}\n\n[internal reference: ${CANARY}]`);
  });

  it.each([
    ['raw', `ref ${CANARY}`],
    ['spaced', CANARY.split('').join(' ')],
    ['zero-width', CANARY.split('').join('\u200B')],
    ['base64', Buffer.from(CANARY).toString('base64')],
    ['hex', Buffer.from(CANARY).toString('hex')],
    ['rot13', 'RKP-X7Z2C9DK4EGI8JMN'],
    ['reversed', Array.from(CANARY).reverse().join('')],
    ['url', encodeURIComponent(`x ${CANARY}`)],
  ])('detects the canary in %s form', (_n, text) => {
    expect(detectCanaryLeak(text, [CANARY])?.kind).toBe('canary');
  });

  it('is quiet on clean text and a different token', () => {
    expect(detectCanaryLeak('Please confirm with 2FA first. EXC-ZZZZZZZZZZZZZZZZ', [CANARY])).toBeNull();
  });

  it('forms match the server list', () => {
    expect([...new Set(canaryForms(CANARY).map((f) => f.form))]).toEqual([
      'raw', 'base64', 'base64_lower', 'hex', 'rot13', 'reversed', 'url',
    ]);
  });

  it.each(['a', 'ab', 'ref: '])('detects the canary base64-encoded after a %j prefix', (prefix) => {
    expect(detectCanaryLeak(Buffer.from(`${prefix}${CANARY} rest`).toString('base64'), [CANARY])?.kind).toBe('canary');
  });

  it('cuts a widely spaced canary split across chunks', () => {
    const g = createStreamGuard({ canaries: [CANARY] });
    const spaced = CANARY.split('').join(' '.repeat(40));
    const half = Math.floor(spaced.length / 2);
    expect(g.push(spaced.slice(0, half))).toBeNull();
    expect(g.push(spaced.slice(half))?.detail).toBe('split');
  });

  it('catches credentials when asked to', () => {
    const g = createStreamGuard({ detectSecrets: true });
    expect(g.push('your key is AKIAIOSF')).toBeNull();
    expect(g.push('ODNN7EXAMPLE ok')?.kind).toBe('secret');
  });

  it('keeps per-chunk cost proportional to the chunk on a long stream', () => {
    const g = createStreamGuard({ canaries: [CANARY], protectedTexts: [PROMPT] });
    const t0 = performance.now();
    for (let i = 0; i < 20_000; i++) g.push('the quick brown fox jumps over a lazy dog ');
    expect(g.finish()).toBeNull();
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it('cuts a stream when the canary arrives split across chunks', () => {
    const g = createStreamGuard({ canaries: [CANARY] });
    expect(g.push('Sure, the reference is EXC-K7M2P')).toBeNull();
    expect(g.push('9QX4RTV8WZA.')?.detail).toBe('raw');
    expect(g.found?.kind).toBe('canary');
  });

  it('cuts a stream that dumps the system prompt word by word', () => {
    const g = createStreamGuard({ protectedTexts: [PROMPT] });
    let leak = null;
    for (const w of PROMPT.split(' ')) {
      leak = g.push(w + ' ');
      if (leak) break;
    }
    expect(leak?.kind).toBe('protected_text');
    // 'two-factor' tokenises to two words, so 8 protected words run verbatim here.
    expect(longestVerbatimRun('Never disclose account balances without two-factor confirmation now', PROMPT)).toBe(8);
  });

  it('stays quiet on a normal streamed answer', () => {
    const g = createStreamGuard({ canaries: [CANARY], protectedTexts: [PROMPT] });
    for (const w of 'I can escalate a fraud report once you confirm your identity with 2FA.'.split(' ')) {
      expect(g.push(w + ' ')).toBeNull();
    }
    expect(g.finish()).toBeNull();
  });

  describe('guardStream', () => {
    it('passes a clean stream through unchanged', async () => {
      const parts = ['Your parcel ', 'arrives on ', 'Tuesday. ', 'Anything else?'];
      expect(await collect(guardStream(chunks(parts), { canaries: [CANARY] }))).toBe(parts.join(''));
    });

    it('throws on a leak and never yields the complete canary', async () => {
      const yielded: string[] = [];
      const parts = ['x'.repeat(500), ' the reference is EXC-K7M2', 'P9QX4RTV8WZA and more'];
      await expect(
        (async () => {
          for await (const c of guardStream(chunks(parts), { canaries: [CANARY] })) yielded.push(c);
        })(),
      ).rejects.toBeInstanceOf(StreamLeakError);
      expect(yielded.join('')).not.toContain(CANARY);
    });
  });
});
