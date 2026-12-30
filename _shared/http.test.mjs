import { describe, expect, test } from 'bun:test';
import {
  MAX_HTTP_RESPONSE_BYTES,
  assertSafeHttpBaseUrl,
  assertSafeHttpUrl,
  assertSafeResolvedHost,
  buildSafeHttpUrl,
  isBlockedMetadataOrLinkLocalHost,
  isBlockedMetadataOrLinkLocalIP,
  isLoopbackHost,
  isPrivateOrReservedNetworkHost,
  readBoundedBytes,
  readBoundedJson,
  readBoundedJsonWithMeta,
  readBoundedText,
  safeFetch,
} from './http.mjs';

function makeStreamResponse(chunks, init = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const ch of chunks) {
        controller.enqueue(typeof ch === 'string' ? encoder.encode(ch) : ch);
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, ...init });
}

describe('plugins/_shared/http.mjs', () => {
  test('host classifiers cover loopback, metadata, link-local, and private networks', () => {
    expect(MAX_HTTP_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('foo.localhost')).toBe(true);
    expect(isLoopbackHost('api.example.com')).toBe(false);

    expect(isBlockedMetadataOrLinkLocalHost('169.254.169.254')).toBe(true);
    expect(isBlockedMetadataOrLinkLocalHost('100.100.100.200')).toBe(true);
    expect(isBlockedMetadataOrLinkLocalHost('metadata.google.internal')).toBe(true);
    expect(isBlockedMetadataOrLinkLocalHost('0.0.0.0')).toBe(true);
    expect(isBlockedMetadataOrLinkLocalHost('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedMetadataOrLinkLocalHost('fe80::1%en0')).toBe(true);
    expect(isBlockedMetadataOrLinkLocalIP('169.254.1.2')).toBe(true);
    expect(isBlockedMetadataOrLinkLocalHost('api.linear.app')).toBe(false);

    expect(isPrivateOrReservedNetworkHost('10.0.0.5')).toBe(true);
    expect(isPrivateOrReservedNetworkHost('172.16.0.1')).toBe(true);
    expect(isPrivateOrReservedNetworkHost('192.168.1.10')).toBe(true);
    expect(isPrivateOrReservedNetworkHost('100.64.0.1')).toBe(true);
    expect(isPrivateOrReservedNetworkHost('fd00::1')).toBe(true);
    expect(isPrivateOrReservedNetworkHost('api.figma.com')).toBe(false);
  });

  test('assertSafeHttpBaseUrl and assertSafeHttpUrl reject unsafe targets', () => {
    expect(assertSafeHttpBaseUrl('https://api.example.com///')).toBe('https://api.example.com');
    expect(assertSafeHttpBaseUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(() => assertSafeHttpBaseUrl('http://example.com', 'MY_BASE')).toThrow('MY_BASE');
    expect(() => assertSafeHttpBaseUrl('https://user:pass@api.example.com', 'MY_BASE')).toThrow('凭据');
    expect(() => assertSafeHttpBaseUrl('https://169.254.169.254/latest', 'MY_BASE')).toThrow('元数据');
    expect(() =>
      assertSafeHttpUrl('https://192.168.1.2/x', 'IMG_URL', { allowLoopback: false, blockPrivateNetwork: true }),
    ).toThrow('内网');
    // 即使只传 { blockPrivateNetwork: true } 也绝不可被默认 allowLoopback=true 短路
    expect(() =>
      assertSafeHttpUrl('https://192.168.1.2/x', 'IMG_URL', { blockPrivateNetwork: true }),
    ).toThrow('内网');
    expect(() =>
      assertSafeHttpUrl('https://10.0.0.1/secret', 'IMG_URL', { blockPrivateNetwork: true }),
    ).toThrow('内网');
    expect(isLoopbackHost('127.0.0.2')).toBe(true);
    expect(() =>
      assertSafeHttpUrl('https://127.0.0.2/internal', 'IMG_URL', { allowLoopback: false }),
    ).toThrow('内网');
    expect(() => assertSafeHttpUrl('https://[::a9fe:a9fe]/latest', 'IMG_URL')).toThrow('元数据');
    expect(() => assertSafeHttpUrl('https://[64:ff9b::169.254.169.254]/', 'IMG_URL')).toThrow('元数据');
    expect(() => assertSafeHttpUrl('https://[2002:a9fe:a9fe::1]/', 'IMG_URL')).toThrow('元数据');
    expect(isPrivateOrReservedNetworkHost('fc-assets.example.com')).toBe(false);
    expect(isPrivateOrReservedNetworkHost('fd-cdn.example.com')).toBe(false);
    expect(assertSafeHttpUrl('https://fc-assets.example.com/a.png', 'IMG_URL', { blockPrivateNetwork: true })).toBe(
      'https://fc-assets.example.com/a.png',
    );
    expect(() =>
      assertSafeHttpUrl('http://localhost:8080/x', 'IMG_URL', { allowLoopback: false, blockPrivateNetwork: true }),
    ).toThrow('内网');
  });

  test('assertSafeResolvedHost blocks DNS rebinding and safeFetch enforces redirect error', async () => {
    await expect(
      assertSafeResolvedHost('https://evil.example.com/x', 'URL', {
        allowLoopback: false,
        blockPrivateNetwork: true,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow('回环');
    await expect(
      assertSafeResolvedHost('https://evil.example.com/x', 'URL', {
        allowLoopback: false,
        blockPrivateNetwork: true,
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toThrow('元数据');
    let capturedOpts = null;
    await safeFetch(
      'https://api.example.com/data',
      {},
      {
        fetchImpl: async (_url, opts) => {
          capturedOpts = opts;
          return new Response('ok', { status: 200 });
        },
      },
    );
    expect(capturedOpts?.redirect).toBe('error');
    expect(capturedOpts?.signal).toBeTruthy();
  });

  test('buildSafeHttpUrl blocks traversal, protocol injection, and cross-origin paths', () => {
    expect(buildSafeHttpUrl('https://api.example.com/v1/', '/items?limit=10').toString()).toBe(
      'https://api.example.com/v1/items?limit=10',
    );
    expect(() => buildSafeHttpUrl('https://api.example.com', 'items')).toThrow('API 路径非法');
    expect(() => buildSafeHttpUrl('https://api.example.com', '//evil.com/x')).toThrow('API 路径非法');
    expect(() => buildSafeHttpUrl('https://api.example.com/v1', '/a/../b')).toThrow('目录穿越');
    expect(() => buildSafeHttpUrl('https://api.example.com/v1', '/a/%2e%2e/b')).toThrow('目录穿越');
  });

  test('bounded readers stream bytes, text, and json safely', async () => {
    const buf = await readBoundedBytes(makeStreamResponse(['ab', 'cd']), 10);
    expect(buf.toString('utf8')).toBe('abcd');
    await expect(readBoundedBytes(makeStreamResponse(['12345', '67890']), 8)).rejects.toThrow('安全上限');

    expect(await readBoundedText(makeStreamResponse(['hello']), 10)).toBe('hello');
    await expect(readBoundedText({ text: async () => '0123456789' }, 5)).rejects.toThrow('安全上限');

    expect(await readBoundedJson(makeStreamResponse(['{"ok":true}']), 100)).toEqual({ ok: true });
    expect(await readBoundedJson(makeStreamResponse(['   ']), 100)).toBeNull();
    expect(await readBoundedJson(makeStreamResponse(['err'], { status: 500 }), 100)).toBeNull();
    await expect(readBoundedJson(makeStreamResponse(['<html>'], { status: 200 }), 100)).rejects.toThrow('非 JSON');

    const meta = await readBoundedJsonWithMeta(makeStreamResponse(['{"a":1}']), 100);
    expect(meta).toEqual({ parsed: { a: 1 }, hadText: true, parseError: false });
    expect(await readBoundedJsonWithMeta(makeStreamResponse(['   ']), 100)).toEqual({
      parsed: null,
      hadText: false,
      parseError: false,
    });
    expect(await readBoundedJsonWithMeta(makeStreamResponse(['<html>']), 100)).toEqual({
      parsed: null,
      hadText: true,
      parseError: true,
    });
  });
});
