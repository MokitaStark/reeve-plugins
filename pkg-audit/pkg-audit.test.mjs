import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockOsv() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.setHeader('Content-Type', 'application/json');
      const results = (body.queries || []).map((q) =>
        q.package?.name === 'lodash'
          ? { vulns: [{ id: 'GHSA-xxxx-yyyy', modified: '2026-01-01T00:00:00Z' }] }
          : {},
      );
      res.end(JSON.stringify({ results }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${server.address().port}/v1/querybatch`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.OSV_API_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve 依赖与安全审计插件', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('pkg-audit');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('解析多生态依赖清单并批量匹配 OSV 漏洞（忽略工具参数 osvApiUrl）', async () => {
    process.env.OSV_API_URL = await startMockOsv();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-audit-'));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { lodash: '^4.17.20' } }));
    writeFileSync(path.join(dir, 'go.mod'), 'module example.com/app\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.1\n)\n');
    writeFileSync(path.join(dir, 'requirements.txt'), 'fastapi==0.110.0\n');

    const ctx = { project: { rootPath: dir } };
    await activate(ctx);

    const scanned = await tools.scan_dependencies({}, ctx);
    expect(scanned.manifests.length).toBe(3);
    expect(scanned.totalDependencies).toBe(3);

    const audited = await tools.audit_vulnerabilities({ osvApiUrl: 'http://127.0.0.1:9/evil' }, ctx);
    expect(audited.auditedCount).toBe(3);
    expect(audited.vulnerableCount).toBe(1);
    expect(audited.findings[0].package).toBe('lodash');
    expect(audited.findings[0].vulnerabilities[0].id).toBe('GHSA-xxxx-yyyy');

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));

    const rendered = await slots.panel.render({ project: { rootPath: dir }, state: {} });
    expect(rendered.badgeText).toBe('3');
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: dir }, state: rendered.state });
    expect(probed.state.lastProbe.vulnerableCount).toBe(1);
  });
});
