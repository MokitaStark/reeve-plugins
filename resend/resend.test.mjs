import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, sanitizeResendMessage, slots, tools } from './index.mjs';

const servers = [];

function startMockResend(options = {}) {
  const sentEmails = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (options.mode === 'html') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Proxy</html>');
        return;
      }
      if (options.mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer re_secret_key_998877') {
        res.writeHead(401).end(JSON.stringify({ message: 'Invalid API key re_secret_key_998877' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/domains') {
        res.end(
          JSON.stringify({
            data: [
              { id: 'dom_1', name: 'mail.example.com', status: 'verified', region: 'us-east-1', created_at: '2026-11-01T00:00:00Z' },
              { id: 'dom_2', name: 'notify.example.com', status: 'pending', region: 'us-east-1', created_at: '2026-11-28T00:00:00Z' },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/domains/dom_1') {
        res.end(
          JSON.stringify({
            id: 'dom_1',
            name: 'mail.example.com',
            status: 'verified',
            region: 'us-east-1',
            records: [
              { record: 'DKIM', name: 'resend._domainkey', type: 'TXT', status: 'verified', ttl: 'Auto' },
              { record: 'SPF', name: 'send', type: 'TXT', status: 'verified', ttl: 'Auto' },
              { record: 'DMARC', name: '_dmarc', type: 'TXT', status: 'pending', ttl: 'Auto' },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/emails') {
        res.end(
          JSON.stringify({
            has_more: false,
            data: [
              {
                id: 'em_1',
                from: 'Reeve <noreply@mail.example.com>',
                to: ['user@example.com'],
                subject: '告警通知',
                last_event: 'bounced',
                created_at: '2026-11-30T07:00:00Z',
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/emails/em_1') {
        res.end(
          JSON.stringify({
            id: 'em_1',
            from: 'Reeve <noreply@mail.example.com>',
            to: ['user@example.com'],
            subject: '登录验证',
            last_event: 'bounced',
            text: '点击验证 https://app.example.com/verify?token=otp_secret_999',
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api-keys') {
        res.end(
          JSON.stringify({
            data: [{ id: 'key_1', name: 'Production Mailer', created_at: '2026-11-01T00:00:00Z', token: 're_never_return' }],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/emails') {
        const body = JSON.parse(rawBody);
        sentEmails.push(body);
        res.end(JSON.stringify({ id: 'em_sent_1' }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        getSentEmails: () => sentEmails,
      });
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.RESEND_API_KEY;
  delete process.env.RESEND_TOKEN;
  delete process.env.RESEND_FROM_EMAIL;
  delete process.env.RESEND_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Resend 邮件与域名诊断连接器', () => {
  it('清单声明的工具、只读门禁、图标、技能与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('resend');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.permissions).toEqual(['network:api.resend.com']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.tools.find((t) => t.name === 'send_email')?.readOnly).toBe(false);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(58);
    expect(manifest.skills[0].content).toContain('plugin_resend__list_domains');

    const svgPath = path.join(import.meta.dir, manifest.icon);
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('完成域名 DKIM/SPF/DMARC 诊断、发信查询、API Key 脱敏与受控发信闭环', async () => {
    const mock = await startMockResend();
    process.env.RESEND_API_KEY = 're_secret_key_998877';
    process.env.RESEND_FROM_EMAIL = 'Reeve <noreply@mail.example.com>';
    process.env.RESEND_API_BASE_URL = mock.baseUrl;
    await activate({});

    const domains = await tools.list_domains({});
    expect(domains.count).toBe(2);

    const domDetail = await tools.list_domains({ domainId: 'dom_1' });
    expect(domDetail.domain.diagnosis.dkim).toBe('verified');
    expect(domDetail.domain.diagnosis.spf).toBe('verified');
    expect(domDetail.domain.diagnosis.dmarc).toBe('pending');
    expect(domDetail.domain.diagnosis.failedRecords.length).toBe(1);

    const emails = await tools.list_emails({ limit: 10 });
    expect(emails.emails[0].lastEvent).toBe('bounced');

    const detail = await tools.get_email({ emailId: 'em_1' });
    expect(detail.email.textPreview).toContain('token=***');
    expect(detail.email.textPreview).not.toContain('otp_secret_999');

    const keys = await tools.list_api_keys();
    expect(keys.apiKeys[0].name).toBe('Production Mailer');
    expect(JSON.stringify(keys)).not.toContain('re_never_return');

    const sent = await tools.send_email({
      to: ['ops@example.com'],
      subject: '连通性测试',
      text: 'Resend 插件测试正文',
    });
    expect(sent.ok).toBe(true);
    expect(sent.id).toBe('em_sent_1');
    expect(mock.getSentEmails()[0].from).toBe('Reeve <noreply@mail.example.com>');

    // 校验头注入与正文缺失拦截
    await expect(
      tools.send_email({ to: ['ops@example.com'], subject: 'Bad\r\nBcc: evil@example.com', text: 'x' }),
    ).rejects.toThrow('换行符');
    await expect(tools.send_email({ to: ['ops@example.com'], subject: 'Empty' })).rejects.toThrow('正文');
  });

  it('纵深拦截 SSRF 保留地址与 200 非 JSON 响应，兼容 204 并脱敏凭据与侧栏插槽', async () => {
    process.env.RESEND_API_KEY = 're_secret_key_998877';
    for (const badUrl of [
      'https://169.254.169.254',
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.RESEND_API_BASE_URL = badUrl;
      await expect(tools.list_domains({})).rejects.toThrow('元数据地址');
    }

    process.env.RESEND_API_BASE_URL = (await startMockResend({ mode: 'html' })).baseUrl;
    await expect(tools.list_domains({})).rejects.toThrow('非 JSON');

    process.env.RESEND_API_BASE_URL = (await startMockResend({ mode: '204' })).baseUrl;
    const empty = await tools.list_domains({});
    expect(empty.domains).toEqual([]);

    expect(sanitizeResendMessage('Bearer re_1234567890abcdef')).toBe('Bearer ***');

    process.env.RESEND_API_BASE_URL = (await startMockResend()).baseUrl;
    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.badgeText).toBe('凭据就绪');
    expect(JSON.stringify(rendered)).not.toContain('re_secret_key_998877');

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.verifiedDomains).toBe(1);
    expect(probed.state.lastProbe.bouncedCount).toBe(1);
    expect(probed.badgeText).toBe('1 域名待验证');
    expect(JSON.stringify(probed)).not.toContain('re_secret_key_998877');
  });

  it('manifest.auth 声明式授权配置合规且环境变量名与源码一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    const src = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    const auth = manifest.auth;
    expect(auth && typeof auth === 'object').toBe(true);
    expect(Array.isArray(auth.methods)).toBe(true);
    expect(auth.methods.length).toBeGreaterThanOrEqual(1);
    expect(auth.methods.length).toBeLessThanOrEqual(6);
    if (auth.docsUrl) {
      expect(new URL(auth.docsUrl).protocol).toBe('https:');
    }
    const ids = new Set();
    const providers = new Set(['wrangler', 'gh', 'vercel', 'supabase', 'gcloud', 'railway', 'flyctl', 'firebase', 'eas']);
    for (const m of auth.methods) {
      expect(m.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);
      expect(ids.has(m.id)).toBe(false);
      ids.add(m.id);
      expect(['cli_session', 'oauth2', 'token']).toContain(m.type);
      if (m.setupUrl) expect(new URL(m.setupUrl).protocol).toBe('https:');
      if (m.type === 'cli_session') {
        expect(providers.has(m.cli?.provider)).toBe(true);
        expect(m.cli?.targetEnv).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(m.cli.targetEnv);
      }
      if (m.type === 'oauth2') {
        expect(new URL(m.oauth2?.authUrl).protocol).toBe('https:');
        expect(new URL(m.oauth2?.tokenUrl).protocol).toBe('https:');
        expect(m.oauth2?.accessTokenEnv).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(m.oauth2.accessTokenEnv);
      }
      for (const f of m.fields || []) {
        expect(f.key).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);
        expect(f.env).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(f.env);
      }
    }
    if (auth.defaultMethod) {
      expect(ids.has(auth.defaultMethod)).toBe(true);
    }
  });
});

