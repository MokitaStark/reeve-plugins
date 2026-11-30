import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, deactivate, slots, tools } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

const MOCK_PK = 'pk-lf-test-public-key-12345';
const MOCK_SK = 'sk-lf-test-secret-key-98765';
const EXPECTED_AUTH = `Basic ${Buffer.from(`${MOCK_PK}:${MOCK_SK}`, 'utf8').toString('base64')}`;

function startMockLangfuse() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    if (req.headers.authorization !== EXPECTED_AUTH) {
      res.writeHead(401).end(
        JSON.stringify({
          message: `Unauthorized for ${MOCK_PK} / ${MOCK_SK} Authorization: ${req.headers.authorization || ''}`,
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/public/projects') {
      res.end(
        JSON.stringify({
          data: [{ id: 'proj_1', name: 'Prod Chat Agent', retentionDays: 90 }],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/public/traces') {
      const tags = url.searchParams.getAll('tags');
      res.end(
        JSON.stringify({
          meta: { page: Number(url.searchParams.get('page') || 1), limit: Number(url.searchParams.get('limit') || 20), totalItems: 2, totalPages: 1 },
          data: [
            {
              id: 'tr_001',
              name: url.searchParams.get('name') || 'rag-answer',
              timestamp: '2026-11-30T08:00:00.000Z',
              userId: url.searchParams.get('userId') || 'u_42',
              sessionId: url.searchParams.get('sessionId') || 'sess_9',
              tags: tags.length ? tags : ['prod', 'rag'],
              latency: 1.85,
              totalCost: 0.0042,
              public: false,
            },
          ],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/public/traces/tr_001') {
      res.end(
        JSON.stringify({
          id: 'tr_001',
          name: 'rag-answer',
          timestamp: '2026-11-30T08:00:00.000Z',
          userId: 'u_42',
          sessionId: 'sess_9',
          tags: ['prod'],
          latency: 1.85,
          totalCost: 0.0042,
          input: {
            question: '帮我查订单',
            authorization: 'Bearer top_secret_bearer_token',
            apiKey: 'secret_nested_key_abc',
            rawNote: `leaked ${MOCK_SK}`,
          },
          output: { answer: '已完成查询', password: 'db_password_999' },
          metadata: { env: 'prod', token: 'meta_token_123' },
          observations: [
            {
              id: 'obs_1',
              type: 'GENERATION',
              name: 'gpt-4o',
              model: 'gpt-4o',
              level: 'DEFAULT',
              latency: 1.2,
              usage: { input: 300, output: 120, total: 420 },
              calculatedTotalCost: 0.003,
            },
          ],
          scores: [
            { id: 'sc_1', name: 'faithfulness', value: 0.92, source: 'EVAL', comment: '基本一致' },
          ],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/public/observations') {
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'obs_1',
              traceId: url.searchParams.get('traceId') || 'tr_001',
              type: url.searchParams.get('type') || 'GENERATION',
              name: 'llm-call',
              model: 'gpt-4o',
              level: 'DEFAULT',
              latency: 1.25,
              usage: { input: 500, output: 200, total: 700 },
              calculatedTotalCost: 0.0055,
            },
            {
              id: 'obs_2',
              traceId: url.searchParams.get('traceId') || 'tr_001',
              type: 'SPAN',
              name: 'vector-search',
              level: 'WARNING',
              startTime: '2026-11-30T08:00:00.000Z',
              endTime: '2026-11-30T08:00:00.350Z',
              usageDetails: { input: 100, output: 50, total: 150 },
              costDetails: { total: 0.0012 },
              statusMessage: 'slow index scan',
            },
          ],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/public/v2/prompts') {
      res.end(
        JSON.stringify({
          meta: { page: 1, limit: 20, totalItems: 1, totalPages: 1 },
          data: [
            {
              name: 'support-agent',
              versions: [1, 2, 3],
              labels: ['production', 'latest'],
              tags: ['support'],
              lastUpdatedAt: '2026-11-29T10:00:00.000Z',
              lastConfig: { model: 'gpt-4o', temperature: 0.2, api_key: 'should_hide_key' },
            },
          ],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/public/v2/prompts/support-agent') {
      res.end(
        JSON.stringify({
          name: 'support-agent',
          version: Number(url.searchParams.get('version') || 3),
          type: 'chat',
          labels: url.searchParams.get('label') ? [url.searchParams.get('label')] : ['production'],
          tags: ['support'],
          prompt: [
            { role: 'system', content: '你是专业的客服助手，禁止泄露 token=abc123456' },
            { role: 'user', content: '{{question}}' },
          ],
          config: { model: 'gpt-4o', secret: 'prompt_secret_val' },
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/public/scores') {
      res.end(
        JSON.stringify({
          data: [
            { id: 's1', traceId: 'tr_001', name: 'accuracy', value: 0.8, dataType: 'NUMERIC', source: 'EVAL' },
            { id: 's2', traceId: 'tr_002', name: 'accuracy', value: 1.0, dataType: 'NUMERIC', source: 'EVAL' },
            { id: 's3', traceId: 'tr_001', name: 'toxicity', value: 0.1, dataType: 'NUMERIC', source: 'API' },
            { id: 's4', traceId: 'tr_001', name: 'verdict', value: null, stringValue: 'pass', dataType: 'CATEGORICAL', source: 'ANNOTATION' },
          ],
        }),
      );
      return;
    }

    res.writeHead(404).end(JSON.stringify({ message: 'Not Found' }));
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
  delete process.env.LANGFUSE_PUBLIC_KEY;
  delete process.env.LANGFUSE_SECRET_KEY;
  delete process.env.LANGFUSE_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Langfuse LLM 可观测插件', () => {
  it('清单声明、技能工具名、安全 SVG 图标与导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('langfuse');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(77);
    expect(manifest.slots[0].view.padding).toBeUndefined();
    expect(manifest.tools.every((t) => t.readOnly === true)).toBe(true);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.skills.length).toBeGreaterThanOrEqual(1);
    expect(manifest.skills[0].content).toContain('plugin_langfuse__list_traces');

    const svgPath = path.join(__dirname, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('覆盖全部 7 个只读工具与统计汇总及输入输出脱敏', async () => {
    const baseUrl = await startMockLangfuse();
    process.env.LANGFUSE_PUBLIC_KEY = MOCK_PK;
    process.env.LANGFUSE_SECRET_KEY = MOCK_SK;
    process.env.LANGFUSE_BASE_URL = baseUrl;
    await activate({});

    const conn = await tools.check_connection();
    expect(conn.connected).toBe(true);
    expect(conn.projectCount).toBe(1);
    expect(conn.projects[0].name).toBe('Prod Chat Agent');

    const traces = await tools.list_traces({ name: 'rag-answer', userId: 'u_42', tags: ['prod', 'rag'], limit: 10, page: 1 });
    expect(traces.count).toBe(1);
    expect(traces.traces[0].id).toBe('tr_001');
    expect(traces.traces[0].tags).toEqual(['prod', 'rag']);

    const detail = await tools.get_trace({ traceId: 'tr_001' });
    expect(detail.found).toBe(true);
    expect(detail.inputSummary).not.toContain('top_secret_bearer_token');
    expect(detail.inputSummary).not.toContain('secret_nested_key_abc');
    expect(detail.inputSummary).not.toContain(MOCK_SK);
    expect(detail.outputSummary).not.toContain('db_password_999');
    expect(detail.metadata.token).toBe('***');

    const obs = await tools.list_observations({ traceId: 'tr_001', type: 'GENERATION' });
    expect(obs.count).toBe(2);
    expect(obs.summary.totalLatencyMs).toBe(1600);
    expect(obs.summary.totalPromptTokens).toBe(600);
    expect(obs.summary.totalCompletionTokens).toBe(250);
    expect(obs.summary.totalTokens).toBe(850);
    expect(obs.summary.totalCost).toBe(0.0067);

    const prompts = await tools.list_prompts({ label: 'production' });
    expect(prompts.count).toBe(1);
    expect(prompts.prompts[0].name).toBe('support-agent');
    expect(prompts.prompts[0].lastConfig.api_key).toBe('***');

    const prompt = await tools.get_prompt({ name: 'support-agent', version: 2, label: 'production' });
    expect(prompt.found).toBe(true);
    expect(prompt.version).toBe(2);
    expect(prompt.config.secret).toBe('***');
    expect(JSON.stringify(prompt.prompt)).not.toContain('abc123456');

    const scores = await tools.list_scores({ traceId: 'tr_001' });
    expect(scores.count).toBe(4);
    const acc = scores.summaryByName.find((s) => s.name === 'accuracy');
    expect(acc.count).toBe(2);
    expect(acc.avg).toBe(0.9);
    const verdict = scores.summaryByName.find((s) => s.name === 'verdict');
    expect(verdict.count).toBe(1);
    expect(verdict.avg).toBeNull();
  });

  it('右侧栏首屏零阻塞渲染、dispatch 连通检查与错误凭据脱敏均正常', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');
    expect(empty.view.padding).toBeUndefined();
    const statRow = empty.view.children[1];
    expect(statRow.children.every((c) => c.type === 'stat' && c.grow === 1)).toBe(true);

    const baseUrl = await startMockLangfuse();
    process.env.LANGFUSE_PUBLIC_KEY = MOCK_PK;
    process.env.LANGFUSE_SECRET_KEY = MOCK_SK;
    process.env.LANGFUSE_BASE_URL = baseUrl;

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.traceCount).toBe(1);
    const serialized = JSON.stringify(probed);
    expect(serialized).not.toContain(MOCK_PK);
    expect(serialized).not.toContain(MOCK_SK);

    process.env.LANGFUSE_SECRET_KEY = 'sk-lf-wrong-key-secret';
    const failed = await slots.panel.action('probe', {}, { state: {} });
    expect(failed.state.lastProbe.ok).toBe(false);
    expect(failed.badgeText).toBe('连接异常');
    expect(JSON.stringify(failed)).not.toContain('sk-lf-wrong-key-secret');
    expect(JSON.stringify(failed)).not.toContain(MOCK_PK);
  });

  it('拦截 SSRF 元数据/保留地址/URL凭据、200 非 JSON 响应，并兼容 204 空响应', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = MOCK_PK;
    process.env.LANGFUSE_SECRET_KEY = MOCK_SK;

    for (const badUrl of [
      'https://169.254.169.254',
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://[::]',
      'https://[fe80::1]',
      'https://[febf::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.LANGFUSE_BASE_URL = badUrl;
      await expect(tools.check_connection()).rejects.toThrow('元数据地址');
    }

    process.env.LANGFUSE_BASE_URL = 'https://user:pass@cloud.langfuse.com';
    await expect(tools.check_connection()).rejects.toThrow('URL 凭据');

    process.env.LANGFUSE_BASE_URL = 'http://cloud.langfuse.com';
    await expect(tools.check_connection()).rejects.toThrow('仅支持 HTTPS');

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Login Portal</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

    process.env.LANGFUSE_BASE_URL = baseUrl;
    await expect(tools.check_connection()).rejects.toThrow('返回了非 JSON 响应 (HTTP 200)');

    mode = '204';
    const emptyRes = await tools.check_connection();
    expect(emptyRes.connected).toBe(true);
    expect(emptyRes.emptyResponse).toBe(true);
  });
});
