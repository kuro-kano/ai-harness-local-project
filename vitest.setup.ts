/**
 * Tests never reach the network: fetch to anything but loopback throws, so a missed
 * fake can never call the real Anthropic API or a real Ollama.
 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const realFetch = globalThis.fetch;

function targetUrl(input: Parameters<typeof fetch>[0]): URL | null {
  try {
    if (typeof input === 'string') return new URL(input, 'http://localhost/');
    if (input instanceof URL) return input;
    return new URL(input.url, 'http://localhost/');
  } catch {
    return null;
  }
}

globalThis.fetch = (async (input, init) => {
  const url = targetUrl(input);
  if (!url || !LOOPBACK.has(url.hostname)) {
    throw new Error(`Blocked network access in tests: ${url?.origin ?? String(input)}`);
  }
  return realFetch(input, init);
}) as typeof fetch;
