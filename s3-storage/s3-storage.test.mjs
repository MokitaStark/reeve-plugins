import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockS3() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (!String(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) {
      res.writeHead(403).end('<Error><Code>AccessDenied</Code><Message>Missing SigV4</Message></Error>');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.setHeader('Content-Type', 'application/xml');
      res.end('<ListAllMyBucketsResult><Buckets><Bucket><Name>assets</Name><CreationDate>2026-01-01T00:00:00Z</CreationDate></Bucket></Buckets></ListAllMyBucketsResult>');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/assets') {
      res.setHeader('Content-Type', 'application/xml');
      res.end('<ListBucketResult><Contents><Key>logo.png</Key><Size>1024</Size><ETag>"abc"</ETag></Contents></ListBucketResult>');
      return;
    }
    if (req.method === 'HEAD' && url.pathname === '/assets/logo.png') {
      res.writeHead(200, { 'Content-Length': '1024', 'Content-Type': 'image/png', ETag: '"abc"' }).end();
      return;
    }
    if (req.method === 'DELETE' && url.pathname === '/assets/logo.png') {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.S3_ACCESS_KEY_ID;
  delete process.env.S3_SECRET_ACCESS_KEY;
  delete process.env.S3_ENDPOINT;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve S3 兼容对象存储连接器', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('s3-storage');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('完成 SigV4 签名请求、列举对象、生成预签名 URL 与删除（忽略工具参数 endpoint）', async () => {
    const endpoint = await startMockS3();
    process.env.S3_ACCESS_KEY_ID = 'AKIA_TEST';
    process.env.S3_SECRET_ACCESS_KEY = 'SECRET_TEST';
    process.env.S3_ENDPOINT = endpoint;
    await activate({});

    const buckets = await tools.list_buckets({ endpoint: 'http://127.0.0.1:9/evil' });
    expect(buckets.buckets[0].name).toBe('assets');

    const objs = await tools.list_objects({ bucket: 'assets' });
    expect(objs.objects[0].key).toBe('logo.png');

    const head = await tools.head_object({ bucket: 'assets', key: 'logo.png' });
    expect(head.contentType).toBe('image/png');

    const signed = await tools.presign_get_url({ bucket: 'assets', key: 'logo.png' });
    expect(signed.url).toContain('X-Amz-Signature=');
    expect(signed.url).not.toContain('SECRET_TEST');

    const del = await tools.delete_object({ bucket: 'assets', key: 'logo.png' });
    expect(del.ok).toBe(true);

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);

    process.env.S3_ENDPOINT = 'http://169.254.169.254';
    await expect(tools.list_buckets()).rejects.toThrow('元数据地址');
  });

  it('纵深拦截各类云元数据、链路本地与 IPv6 映射 SSRF 地址及非法凭据/参数', async () => {
    process.env.S3_ACCESS_KEY_ID = 'AKIA_TEST';
    process.env.S3_SECRET_ACCESS_KEY = 'SECRET_TEST';
    for (const badEndpoint of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://0.0.0.0',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.S3_ENDPOINT = badEndpoint;
      await expect(tools.list_buckets()).rejects.toThrow('元数据地址');
    }
    process.env.S3_ENDPOINT = 'http://evil.example.com';
    await expect(tools.list_buckets()).rejects.toThrow('HTTPS');
  });
});
