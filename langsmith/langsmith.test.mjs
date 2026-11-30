import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, deactivate, slots, tools } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

const MOCK_API_KEY = 'lsv2_pt_test_secret_key_778899';

function startMockLangsmith() {
  let lastQueryBody = null;
  let lastFeedbackRuns = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers['x-api-key'] !== MOCK_API_KEY) {
        res.writeHead(401).end(
          JSON.stringify({
            detail: `Invalid x-api-key: ${req.headers['x-api-key'] || ''} expected ${MOCK_API_KEY}`,
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/sessions') {
        res.end(
          JSON.stringify([
            {
              id: 'sess-uuid-001',
              name: 'prod-agent',
              description: '线上客服 Agent',
              start_time: '2026-11-01T00:00:00Z',
              run_count: 120,
              error_rate: 0.08,
              latency_p50: 1.2,
              latency_p99: 4.9,
              prompt_tokens: 15000,
              completion_tokens: 6000,
              total_tokens: 21000,
              total_cost: 0.42,
            },
          ]),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/runs/query') {
        lastQueryBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.end(
          JSON.stringify({
            runs: [
              {
                id: 'run-uuid-001',
                trace_id: 'trace-uuid-001',
                session_id: lastQueryBody.session?.[0] || 'sess-uuid-001',
                name: 'AgentExecutor',
                run_type: 'chain',
                status: 'error',
                start_time: '2026-11-30T08:00:00.000Z',
                end_time: '2026-11-30T08:00:02.400Z',
                error: `ToolTimeoutError: Authorization: Bearer leaked_bearer_999 key=${MOCK_API_KEY}`,
                prompt_tokens: 420,
                completion_tokens: 80,
                total_tokens: 500,
                total_cost: 0.0031,
                tags: ['prod'],
              },
              {
                id: 'run-uuid-002',
                trace_id: 'trace-uuid-002',
                session_id: lastQueryBody.session?.[0] || 'sess-uuid-001',
                name: 'ChatOpenAI',
                run_type: 'llm',
                status: 'success',
                latency: 0.6,
                prompt_tokens: 180,
                completion_tokens: 120,
                total_tokens: 300,
                total_cost: 0.0019,
                tags: ['prod'],
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/runs/run-uuid-001') {
        res.end(
          JSON.stringify({
            id: 'run-uuid-001',
            trace_id: 'trace-uuid-001',
            session_id: 'sess-uuid-001',
            name: 'AgentExecutor',
            run_type: 'chain',
            status: 'error',
            start_time: '2026-11-30T08:00:00.000Z',
            end_time: '2026-11-30T08:00:02.400Z',
            error: `Traceback: RuntimeError x-api-key=${MOCK_API_KEY} password=my_db_pwd`,
            inputs: { prompt: '查询账户', api_key: 'nested_secret_key_01' },
            outputs: { reply: '超时重试失败', secret: 'output_secret_val' },
            prompt_tokens: 420,
            completion_tokens: 80,
            total_tokens: 500,
            total_cost: 0.0031,
            extra: { metadata: { release: 'v2.1', token: 'extra_token_hide' } },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/datasets') {
        res.end(
          JSON.stringify([
            {
              id: 'ds-001',
              name: 'rag-golden-set',
              description: '核心回归样例集',
              data_type: 'kv',
              example_count: 150,
              session_count: 12,
              created_at: '2026-10-15T06:00:00Z',
              modified_at: '2026-11-28T06:00:00Z',
            },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/feedback') {
        lastFeedbackRuns = url.searchParams.getAll('run');
        res.end(
          JSON.stringify([
            { id: 'fb-1', run_id: 'run-uuid-001', key: 'correctness', score: 0.7, comment: '部分遗漏', feedback_source: { type: 'model' } },
            { id: 'fb-2', run_id: 'run-uuid-002', key: 'correctness', score: 0.9, comment: '准确', feedback_source: { type: 'model' } },
            { id: 'fb-3', run_id: 'run-uuid-002', key: 'helpfulness', score: 1.0, value: 'good', comment: 'Bearer secret_comment_tok' },
          ]),
        );
        return;
      }

      res.writeHead(404).end(JSON.stringify({ detail: 'Not Found' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        getLastQueryBody: () => lastQueryBody,
        getLastFeedbackRuns: () => lastFeedbackRuns,
      });
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.LANGSMITH_API_KEY;
  delete process.env.LANGCHAIN_API_KEY;
  delete process.env.LANGSMITH_BASE_URL;
  delete process.env.LANGCHAIN_ENDPOINT;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve LangSmith 链路与评测插件', () => {
  it('清单声明、技能工具名、安全 SVG 图标与导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('langsmith');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(78);
    expect(manifest.slots[0].view.padding).toBeUndefined();
    expect(manifest.tools.every((t) => t.readOnly === true)).toBe(true);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.skills.length).toBeGreaterThanOrEqual(1);
    expect(manifest.skills[0].content).toContain('plugin_langsmith__query_runs');

    const svgPath = path.join(__dirname, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('覆盖全部 6 个只读工具、环境变量回退、脱敏与分组均分统计', async () => {
    const mock = await startMockLangsmith();
    process.env.LANGCHAIN_API_KEY = MOCK_API_KEY;
    process.env.LANGCHAIN_ENDPOINT = mock.baseUrl;
    await activate({});

    const conn = await tools.check_connection();
    expect(conn.connected).toBe(true);
    expect(conn.sampleProjectCount).toBe(1);

    const projects = await tools.list_projects({ nameContains: 'prod', limit: 10 });
    expect(projects.count).toBe(1);
    expect(projects.projects[0].runCount).toBe(120);
    expect(projects.projects[0].totalTokens).toBe(21000);

    const runs = await tools.query_runs({
      projectName: 'prod-agent',
      runType: 'chain',
      error: true,
      filter: 'gt(latency, "1s")',
      limit: 10,
    });
    expect(mock.getLastQueryBody().session).toEqual(['sess-uuid-001']);
    expect(runs.count).toBe(2);
    expect(runs.summary.errorCount).toBe(1);
    expect(runs.summary.totalLatencyMs).toBe(3000);
    expect(runs.summary.totalTokens).toBe(800);
    expect(runs.summary.totalCost).toBe(0.005);
    expect(runs.runs[0].error).not.toContain('leaked_bearer_999');
    expect(runs.runs[0].error).not.toContain(MOCK_API_KEY);

    const run = await tools.get_run({ runId: 'run-uuid-001' });
    expect(run.found).toBe(true);
    expect(run.error).not.toContain(MOCK_API_KEY);
    expect(run.error).not.toContain('my_db_pwd');
    expect(run.inputsSummary).not.toContain('nested_secret_key_01');
    expect(run.outputsSummary).not.toContain('output_secret_val');
    expect(run.extraMetadata.token).toBe('***');

    const datasets = await tools.list_datasets({ nameContains: 'rag' });
    expect(datasets.count).toBe(1);
    expect(datasets.datasets[0].exampleCount).toBe(150);

    const fb = await tools.list_feedback({ runIds: ['run-uuid-001', 'run-uuid-002'], key: 'correctness' });
    expect(mock.getLastFeedbackRuns()).toEqual(['run-uuid-001', 'run-uuid-002']);
    expect(fb.count).toBe(3);
    const corr = fb.summaryByKey.find((k) => k.key === 'correctness');
    expect(corr.count).toBe(2);
    expect(corr.avgScore).toBe(0.8);
    expect(fb.feedback[2].comment).not.toContain('secret_comment_tok');
  });

  it('右侧栏首屏零阻塞、dispatch 检查与错误凭据脱敏正常', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');
    expect(empty.view.padding).toBeUndefined();
    const statRow = empty.view.children[1];
    expect(statRow.children.every((c) => c.type === 'stat' && c.grow === 1)).toBe(true);

    const mock = await startMockLangsmith();
    process.env.LANGSMITH_API_KEY = MOCK_API_KEY;
    process.env.LANGSMITH_BASE_URL = mock.baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.state.lastProbe.ok).toBe(true);
    expect(okProbe.state.lastProbe.projectCount).toBe(1);
    expect(JSON.stringify(okProbe)).not.toContain(MOCK_API_KEY);

    process.env.LANGSMITH_API_KEY = 'lsv2_wrong_secret_999';
    const failProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(failProbe.state.lastProbe.ok).toBe(false);
    expect(failProbe.badgeText).toBe('连接异常');
    expect(JSON.stringify(failProbe)).not.toContain('lsv2_wrong_secret_999');
    expect(JSON.stringify(failProbe)).not.toContain(MOCK_API_KEY);
  });

  it('拦截 SSRF 元数据/保留地址/URL凭据、200 非 JSON 响应，并兼容 204 空响应', async () => {
    process.env.LANGSMITH_API_KEY = MOCK_API_KEY;
    for (const badUrl of [
      'https://169.254.169.254',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://[::]',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.LANGSMITH_BASE_URL = badUrl;
      await expect(tools.check_connection()).rejects.toThrow('元数据地址');
    }

    process.env.LANGSMITH_BASE_URL = 'https://user:pass@api.smith.langchain.com';
    await expect(tools.check_connection()).rejects.toThrow('URL 凭据');

    process.env.LANGSMITH_BASE_URL = 'http://api.smith.langchain.com';
    await expect(tools.check_connection()).rejects.toThrow('仅支持 HTTPS');

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Gateway Error</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

    process.env.LANGSMITH_BASE_URL = baseUrl;
    await expect(tools.check_connection()).rejects.toThrow('返回了非 JSON 响应 (HTTP 200)');

    mode = '204';
    const emptyRes = await tools.check_connection();
    expect(emptyRes.connected).toBe(true);
    expect(emptyRes.emptyResponse).toBe(true);
  });
});
