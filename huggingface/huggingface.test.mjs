import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, deactivate, slots, tools } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

const MOCK_HF_TOKEN = 'hf_test_secret_token_abcdef123456';

function startMockHub() {
  const seenAuthHeaders = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    seenAuthHeaders.push(req.headers.authorization || null);

    if (req.method === 'GET' && url.pathname === '/api/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify([
          {
            id: 'Qwen/Qwen2.5-7B-Instruct',
            author: 'Qwen',
            downloads: 980000,
            likes: 4200,
            pipeline_tag: 'text-generation',
            library_name: 'transformers',
            tags: ['transformers', 'safetensors', 'text-generation'],
            private: false,
            gated: false,
            lastModified: '2026-11-20T00:00:00Z',
          },
        ]),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/models/Qwen/Qwen2.5-7B-Instruct') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'Qwen/Qwen2.5-7B-Instruct',
          author: 'Qwen',
          sha: 'abc123def',
          pipeline_tag: 'text-generation',
          library_name: 'transformers',
          downloads: 980000,
          likes: 4200,
          private: false,
          gated: false,
          tags: ['transformers', 'apache-2.0'],
          cardData: { license: 'apache-2.0', api_key: 'should_redact_card_key' },
          siblings: [{ rfilename: 'config.json' }, { rfilename: 'README.md' }],
          lastModified: '2026-11-20T00:00:00Z',
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/Qwen/Qwen2.5-7B-Instruct/raw/main/README.md') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.end(
        `# Qwen2.5-7B-Instruct\n\n开源中文大模型示例说明，测试脱敏 Bearer secret_in_readme token=${MOCK_HF_TOKEN}。\n` +
          '详细基准评测数据。'.repeat(40),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/datasets') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify([
          {
            id: 'openai/gsm8k',
            author: 'openai',
            downloads: 250000,
            likes: 1100,
            tags: ['math', 'reasoning'],
            private: false,
            gated: false,
            lastModified: '2026-11-10T00:00:00Z',
          },
        ]),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/spaces') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify([
          {
            id: 'gradio/chatbot-demo',
            author: 'gradio',
            sdk: 'gradio',
            likes: 880,
            private: false,
            runtime: { stage: 'RUNNING', hardware: { current: 'cpu-basic', requested: 'cpu-basic' } },
          },
        ]),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/spaces/gradio/chatbot-demo') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'gradio/chatbot-demo',
          author: 'gradio',
          sdk: 'gradio',
          likes: 880,
          private: false,
          runtime: {
            stage: 'RUNNING',
            hardware: { current: 'a10g-small', requested: 'a10g-small' },
            storage: 'small',
            gcTimeout: 1800,
            domain: 'gradio-chatbot-demo.hf.space',
          },
        }),
      );
      return;
    }

    res.setHeader('Content-Type', 'application/json');
    res.writeHead(404).end(JSON.stringify({ error: 'Not Found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        getSeenAuthHeaders: () => seenAuthHeaders,
      });
    });
  });
}

function startMockEndpoints() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    if (req.headers.authorization !== `Bearer ${MOCK_HF_TOKEN}`) {
      res.writeHead(401).end(
        JSON.stringify({
          error: `Unauthorized token ${req.headers.authorization || ''} expected ${MOCK_HF_TOKEN}`,
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v2/endpoint/my-org') {
      res.end(
        JSON.stringify({
          items: [
            {
              name: 'qwen-prod-ep',
              type: 'protected',
              status: {
                state: 'running',
                url: 'https://qwen-prod.endpoints.huggingface.cloud',
                updatedAt: '2026-11-30T07:30:00Z',
              },
              model: { repository: 'Qwen/Qwen2.5-7B-Instruct', framework: 'pytorch', task: 'text-generation' },
              provider: { vendor: 'aws', region: 'us-east-1' },
              compute: {
                instanceType: 'nvidia-l4',
                instanceSize: 'x1',
                scaling: { minReplica: 1, maxReplica: 3 },
              },
            },
          ],
        }),
      );
      return;
    }

    res.writeHead(404).end(JSON.stringify({ error: 'Endpoint namespace not found' }));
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
  delete process.env.HF_TOKEN;
  delete process.env.HUGGINGFACE_HUB_TOKEN;
  delete process.env.HF_BASE_URL;
  delete process.env.HF_ENDPOINTS_BASE_URL;
  delete process.env.HF_NAMESPACE;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Hugging Face 模型与空间插件', () => {
  it('清单声明、技能工具名、安全 SVG 图标与导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('huggingface');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(79);
    expect(manifest.slots[0].view.padding).toBeUndefined();
    expect(manifest.tools.every((t) => t.readOnly === true)).toBe(true);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.skills.length).toBeGreaterThanOrEqual(1);
    expect(manifest.skills[0].content).toContain('plugin_huggingface__search_models');

    const svgPath = path.join(__dirname, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('无 Token 公开模式可正常查询模型、Model Card 摘要、数据集与 Spaces 运行态', async () => {
    const hub = await startMockHub();
    process.env.HF_BASE_URL = hub.baseUrl;
    await activate({});

    const models = await tools.search_models({ search: 'Qwen', filter: 'text-generation', sort: 'downloads', limit: 10 });
    expect(models.authenticated).toBe(false);
    expect(models.count).toBe(1);
    expect(models.models[0].pipelineTag).toBe('text-generation');
    expect(models.models[0].downloads).toBe(980000);
    expect(hub.getSeenAuthHeaders()[0]).toBeNull();

    const info = await tools.get_model_info({
      repoId: 'Qwen/Qwen2.5-7B-Instruct',
      includeReadme: true,
      maxReadmeChars: 220,
    });
    expect(info.found).toBe(true);
    expect(info.cardData.api_key).toBe('***');
    expect(info.readmeFound).toBe(true);
    expect(info.readmeTruncated).toBe(true);
    expect(info.readme).not.toContain('secret_in_readme');
    expect(info.readme).not.toContain(MOCK_HF_TOKEN);

    const datasets = await tools.search_datasets({ search: 'gsm8k' });
    expect(datasets.count).toBe(1);
    expect(datasets.datasets[0].id).toBe('openai/gsm8k');

    const spaceList = await tools.list_spaces({ search: 'chatbot' });
    expect(spaceList.mode).toBe('list');
    expect(spaceList.spaces[0].runtime.stage).toBe('RUNNING');

    const spaceDetail = await tools.list_spaces({ repoId: 'gradio/chatbot-demo' });
    expect(spaceDetail.mode).toBe('detail');
    expect(spaceDetail.space.sdk).toBe('gradio');
    expect(spaceDetail.space.runtime.hardware).toBe('a10g-small');

    await expect(tools.list_inference_endpoints({ namespace: 'my-org' })).rejects.toThrow('HF_TOKEN');
  });

  it('配置 Token 后支持 Inference Endpoints 查询与路径穿越拦截及错误脱敏', async () => {
    const endpointsBase = await startMockEndpoints();
    process.env.HUGGINGFACE_HUB_TOKEN = MOCK_HF_TOKEN;
    process.env.HF_ENDPOINTS_BASE_URL = endpointsBase;
    process.env.HF_NAMESPACE = 'my-org';

    const eps = await tools.list_inference_endpoints({});
    expect(eps.namespace).toBe('my-org');
    expect(eps.count).toBe(1);
    expect(eps.endpoints[0].statusState).toBe('running');
    expect(eps.endpoints[0].computeInstanceType).toBe('nvidia-l4');

    await expect(tools.get_model_info({ repoId: '../etc/passwd' })).rejects.toThrow();
    await expect(tools.list_inference_endpoints({ namespace: '../admin' })).rejects.toThrow('namespace');

    process.env.HUGGINGFACE_HUB_TOKEN = 'hf_wrong_token_999999';
    try {
      await tools.list_inference_endpoints({});
      throw new Error('应当抛出鉴权错误');
    } catch (err) {
      expect(err.message).toContain('401');
      expect(err.message).not.toContain('hf_wrong_token_999999');
      expect(err.message).not.toContain(MOCK_HF_TOKEN);
    }
  });

  it('右侧栏首屏零阻塞、公开/鉴权双模式 dispatch 检查与脱敏均正常', async () => {
    const initial = await slots.panel.render({ state: {} });
    expect(initial.badgeText).toBe('公开模式');
    expect(initial.view.padding).toBeUndefined();
    const statRow = initial.view.children[1];
    expect(statRow.children.every((c) => c.type === 'stat' && c.grow === 1)).toBe(true);

    const hub = await startMockHub();
    const endpointsBase = await startMockEndpoints();
    process.env.HF_BASE_URL = hub.baseUrl;
    process.env.HF_ENDPOINTS_BASE_URL = endpointsBase;
    process.env.HF_TOKEN = MOCK_HF_TOKEN;
    process.env.HF_NAMESPACE = 'my-org';

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.modelCount).toBe(1);
    expect(probed.state.lastProbe.endpointCount).toBe(1);
    expect(probed.badgeText).toBe('已连通 · 1 端点');
    expect(JSON.stringify(probed)).not.toContain(MOCK_HF_TOKEN);
  });

  it('拦截 SSRF 元数据/保留地址/URL凭据、200 非 JSON 响应，并兼容 204 空响应', async () => {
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
      process.env.HF_BASE_URL = badUrl;
      await expect(tools.search_models({})).rejects.toThrow('元数据地址');
    }

    process.env.HF_BASE_URL = 'https://user:pass@huggingface.co';
    await expect(tools.search_models({})).rejects.toThrow('URL 凭据');

    process.env.HF_BASE_URL = 'http://huggingface.co';
    await expect(tools.search_models({})).rejects.toThrow('仅支持 HTTPS');

    process.env.HF_TOKEN = MOCK_HF_TOKEN;
    process.env.HF_ENDPOINTS_BASE_URL = 'https://169.254.169.254';
    await expect(tools.list_inference_endpoints({ namespace: 'my-org' })).rejects.toThrow('元数据地址');

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Maintenance</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

    process.env.HF_BASE_URL = baseUrl;
    await expect(tools.search_models({})).rejects.toThrow('返回了非 JSON 响应 (HTTP 200)');

    mode = '204';
    const emptyRes = await tools.search_models({});
    expect(emptyRes.count).toBe(0);
    expect(emptyRes.emptyResponse).toBe(true);
  });
});
