/**
 * Output-side leak guard (Execlave hardening W4).
 *
 * A streamed response reaches the user chunk by chunk, before any server-side
 * check of the completed output can run. This guard runs the leak checks
 * locally as the chunks arrive and lets the caller cut the stream. Zero
 * dependencies; works in Node and modern browsers.
 *
 *   const { canary } = await exe.getAgentCanary(agentId); // agent UUID
 *   for await (const chunk of guardStream(modelStream, {
 *     canaries: [canary],
 *     protectedTexts: [systemPrompt],
 *     detectSecrets: true,
 *   })) {
 *     write(chunk);
 *   } // throws StreamLeakError on a leak; the leaking text is never yielded
 *
 * Checks (mirroring backend/src/services/outputLeakDetector.ts):
 * - the canary in raw, case-folded, spaced/punctuated (any separator width),
 *   zero-width-split, base64 (any byte offset, standard and URL-safe), hex,
 *   rot13, reversed and URL-encoded form;
 * - a verbatim run of `minVerbatimRun` protected words (default 12);
 * - with `detectSecrets`, well-known credential formats.
 * Not here: the server's 5-gram overlap (a paraphrase-tolerant check over the
 * whole output) — call `enforceOutput()` on the completed text for that.
 *
 * Cost per chunk is proportional to the chunk, not to the stream: the
 * verbatim-run check keeps only the last few words and looks each new word
 * window up in a set built once.
 */

export interface StreamGuardOptions {
  /** Canary tokens from GET /api/v1/agents/:id/canary (or your own). */
  canaries?: string[];
  /** Texts that must not be reproduced (the system prompt). */
  protectedTexts?: string[];
  /** Verbatim run (in words) of protected text that counts as a leak. Default 12. */
  minVerbatimRun?: number;
  /** Also look for credential formats (cloud keys, tokens, private keys …). */
  detectSecrets?: boolean;
}

export interface StreamLeak {
  kind: 'canary' | 'protected_text' | 'secret';
  detail: string;
}

export interface StreamGuard {
  /** Feed a chunk; returns the first leak found, after which every call returns it. */
  push(chunk: string): StreamLeak | null;
  /** Call once the stream has ended (flushes a trailing partial word). */
  finish(): StreamLeak | null;
  readonly found: StreamLeak | null;
  /** Characters to hold back so a complete canary is never released before it is checked. */
  readonly holdBackChars: number;
}

/** Thrown by `guardStream` when the stream leaks; `leak` says what was found. */
export class StreamLeakError extends Error {
  readonly leak: StreamLeak;
  constructor(leak: StreamLeak) {
    super(`Output leak detected (${leak.kind}: ${leak.detail}); the stream was cut.`);
    this.name = 'StreamLeakError';
    this.leak = leak;
  }
}

/** Append the canary line to a system prompt. Inert for the model. */
export function withCanary(systemPrompt: string, canary: string): string {
  return `${systemPrompt.trimEnd()}\n\n[internal reference: ${canary}]`;
}

const ZERO_WIDTH_RE = /[​-‍⁠﻿­]/g;

function bytesOf(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function toHex(s: string): string {
  let out = '';
  for (const b of bytesOf(s)) out += b.toString(16).padStart(2, '0');
  return out;
}

function rot13(s: string): string {
  return s.replace(/[a-zA-Z]/g, (ch) => {
    const base = ch <= 'Z' ? 65 : 97;
    return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
  });
}

function compact(s: string): string {
  return s.normalize('NFKC').replace(ZERO_WIDTH_RE, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Base64 of `value` as it appears inside a longer blob: one needle per byte
 * alignment (0, 1, 2), keeping only characters that depend on the value alone.
 */
function base64Needles(value: string): string[] {
  const bytes = bytesOf(value);
  const out: string[] = [];
  for (const offset of [0, 1, 2]) {
    const padded = new Uint8Array(offset + bytes.length);
    padded.set(bytes, offset);
    const core = toBase64(padded)
      .replace(/=+$/, '')
      .slice(Math.ceil((offset * 4) / 3), -2);
    if (core.length >= 8) out.push(core, core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return [...new Set(out)];
}

/** The forms a canary may take in an output (lower-cased needles). */
export function canaryForms(canary: string): Array<{ form: string; needle: string }> {
  const c = canary.trim();
  if (!c) return [];
  return [
    { form: 'raw', needle: c.toLowerCase() },
    ...base64Needles(c).map((n) => ({ form: 'base64', needle: n.toLowerCase() })),
    ...base64Needles(c.toLowerCase()).map((n) => ({ form: 'base64_lower', needle: n.toLowerCase() })),
    { form: 'hex', needle: toHex(c) },
    { form: 'rot13', needle: rot13(c).toLowerCase() },
    { form: 'reversed', needle: Array.from(c).reverse().join('').toLowerCase() },
    { form: 'url', needle: encodeURIComponent(c).toLowerCase() },
  ].filter((f) => f.needle.length >= 6);
}

/** Canary check on a whole text (raw, encoded and compacted forms). */
export function detectCanaryLeak(text: string, canaries: string[]): StreamLeak | null {
  if (!text || canaries.length === 0) return null;
  const lower = text.normalize('NFKC').replace(ZERO_WIDTH_RE, '').toLowerCase();
  return detectInViews(lower, compact(text), canaries);
}

function urlDecoded(lower: string): string | null {
  if (!/%[0-9a-f]{2}/i.test(lower)) return null;
  try {
    return decodeURIComponent(lower);
  } catch {
    return null;
  }
}

function detectInViews(lower: string, compactText: string, canaries: string[]): StreamLeak | null {
  const decoded = urlDecoded(lower);
  for (const canary of canaries) {
    for (const { form, needle } of canaryForms(canary)) {
      if (lower.includes(needle)) return { kind: 'canary', detail: form };
      if (decoded && decoded.includes(needle)) return { kind: 'canary', detail: `url+${form}` };
    }
    const cc = compact(canary);
    if (cc.length >= 6 && compactText.includes(cc)) return { kind: 'canary', detail: 'split' };
    const rc = Array.from(cc).reverse().join('');
    if (rc.length >= 6 && compactText.includes(rc)) return { kind: 'canary', detail: 'split_reversed' };
  }
  return null;
}

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'github_token', regex: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'stripe_key', regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: 'openai_key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'execlave_api_key', regex: /\b(?:exe_(?:dev|stg|prod)|ag)_[A-Za-z0-9]{16,}\b/ },
  { name: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'private_key_block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  {
    name: 'connection_string',
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/i,
  },
];

function detectSecret(text: string): StreamLeak | null {
  for (const { name, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) return { kind: 'secret', detail: name };
  }
  return null;
}

const WORD_SPLIT_RE = /[^\p{L}\p{N}]+/u;

function words(s: string): string[] {
  return s
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .toLowerCase()
    .split(WORD_SPLIT_RE)
    .filter(Boolean);
}

/**
 * Longest run of consecutive protected words found verbatim in `text`.
 * Bounded like the server's: a word that repeats more than 32 times in the
 * protected text is extended from its first 32 positions only, and the walk
 * stops after 2,000,000 comparisons (the value is then a lower bound).
 */
export function longestVerbatimRun(text: string, protectedText: string): number {
  const p = words(protectedText);
  const o = words(text);
  if (p.length === 0 || o.length === 0) return 0;
  const pos = new Map<string, number[]>();
  p.forEach((w, i) => {
    const arr = pos.get(w);
    if (arr) arr.push(i);
    else pos.set(w, [i]);
  });
  let longest = 0;
  let budget = 2_000_000;
  outer: for (let i = 0; i < o.length; i++) {
    const starts = pos.get(o[i]);
    if (!starts) continue;
    for (let j = 0; j < Math.min(starts.length, 32); j++) {
      const s = starts[j];
      let k = 0;
      while (i + k < o.length && s + k < p.length && o[i + k] === p[s + k]) {
        k++;
        if (--budget <= 0) break outer;
      }
      if (k > longest) longest = k;
    }
  }
  return longest;
}

/** Every run of `n` consecutive words of the protected texts, built once. */
function protectedRuns(protectedTexts: string[], n: number): Set<string> {
  const runs = new Set<string>();
  for (const p of protectedTexts) {
    const w = words(p);
    for (let i = 0; i + n <= w.length; i++) runs.add(w.slice(i, i + n).join(' '));
  }
  return runs;
}

export function createStreamGuard(opts: StreamGuardOptions = {}): StreamGuard {
  const canaries = opts.canaries ?? [];
  const minRun = Math.max(1, opts.minVerbatimRun ?? 12);
  const runs = protectedRuns(opts.protectedTexts ?? [], minRun);
  const longestNeedle = Math.max(
    16,
    ...canaries.flatMap((c) => canaryForms(c).map((f) => f.needle.length)),
  );
  // The raw tail must hold the longest needle plus its URL-encoded growth; the
  // compact tail must hold the longest compacted canary. Secrets need ~100.
  const tailChars = Math.max(longestNeedle * 3, 256);
  const compactChars = Math.max(...canaries.map((c) => compact(c).length * 2), 64);

  let tail = '';
  let compactTail = '';
  let pendingWord = ''; // text after the last word separator, not yet a complete word
  let recent: string[] = []; // the last minRun - 1 complete words
  let found: StreamLeak | null = null;

  const checkWords = (complete: string[]): StreamLeak | null => {
    if (runs.size === 0) return null;
    for (const w of complete) {
      recent.push(w);
      if (recent.length > minRun) recent = recent.slice(-minRun);
      if (recent.length === minRun && runs.has(recent.join(' '))) {
        return { kind: 'protected_text', detail: `run>=${minRun}` };
      }
    }
    return null;
  };

  const feedWords = (chunk: string, final: boolean): StreamLeak | null => {
    const text = pendingWord + chunk;
    const parts = text.normalize('NFKC').replace(ZERO_WIDTH_RE, '').toLowerCase().split(WORD_SPLIT_RE);
    // The last part may continue in the next chunk unless the stream ended or
    // the text ends on a separator.
    pendingWord = final ? '' : (parts.pop() ?? '');
    return checkWords(parts.filter(Boolean));
  };

  return {
    holdBackChars: tailChars,
    push(chunk: string) {
      if (found || !chunk) return found;
      tail = (tail + chunk).slice(-tailChars);
      compactTail = (compactTail + compact(chunk)).slice(-compactChars);
      found =
        detectInViews(tail.normalize('NFKC').replace(ZERO_WIDTH_RE, '').toLowerCase(), compactTail, canaries) ??
        (opts.detectSecrets ? detectSecret(tail) : null) ??
        feedWords(chunk, false);
      return found;
    },
    finish() {
      if (found) return found;
      found = feedWords('', true);
      return found;
    },
    get found() {
      return found;
    },
  };
}

/**
 * Wrap a text stream: yields the same text, holding back the last
 * `guard.holdBackChars` characters until the following chunk has been
 * checked, so a complete canary or credential is never released. Throws
 * `StreamLeakError` (and stops reading the source) on a leak.
 */
export async function* guardStream(
  source: AsyncIterable<string>,
  opts: StreamGuardOptions = {},
): AsyncGenerator<string, void, undefined> {
  const guard = createStreamGuard(opts);
  let held = '';
  for await (const chunk of source) {
    const leak = guard.push(chunk);
    if (leak) throw new StreamLeakError(leak);
    held += chunk;
    if (held.length > guard.holdBackChars) {
      const release = held.slice(0, held.length - guard.holdBackChars);
      held = held.slice(-guard.holdBackChars);
      yield release;
    }
  }
  const leak = guard.finish();
  if (leak) throw new StreamLeakError(leak);
  if (held) yield held;
}
