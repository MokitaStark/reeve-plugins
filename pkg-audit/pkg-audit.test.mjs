import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, assertSafeHttpBaseUrl, deactivate, resolveInsideWorkspace, resolvePluginConfig, slots, tools } from './index.mjs';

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

  it('支持 Monorepo 递归发现、锁文件优先覆盖范围版本、pyproject.toml 与 OSV 分片批量查询', async () => {
    let batchRequests = 0;
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        batchRequests += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.setHeader('Content-Type', 'application/json');
        const results = (body.queries || []).map((q) =>
          q.package?.name === 'lodash' && q.version === '4.17.21'
            ? { vulns: [{ id: 'GHSA-high-001', database_specific: { severity: 'HIGH' }, summary: 'demo' }] }
            : {},
        );
        res.end(JSON.stringify({ results }));
      });
    });
    process.env.OSV_API_URL = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        servers.push(server);
        resolve(`http://127.0.0.1:${server.address().port}/v1/querybatch`);
      });
    });

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-audit-mono-'));
    tempDirs.push(dir);
    // 根目录同时提供 package.json (^4.17.20) 与 package-lock.json (精确 4.17.21)，应优先采用锁文件版本
    const bulkDeps = { lodash: '^4.17.20', localpkg: 'workspace:*' };
    const lockPackages = {
      '': { name: 'root' },
      'node_modules/lodash': { version: '4.17.21' },
    };
    for (let i = 0; i < 115; i += 1) {
      bulkDeps[`pkg-${i}`] = `1.0.${i}`;
      lockPackages[`node_modules/pkg-${i}`] = { version: `1.0.${i}` };
    }
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: bulkDeps }));
    writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: lockPackages }));

    // Monorepo 子包：Go + Cargo.lock + pyproject.toml + bun.lock
    mkdirSync(path.join(dir, 'apps', 'backend'), { recursive: true });
    writeFileSync(path.join(dir, 'apps', 'backend', 'go.mod'), 'module app/be\nrequire github.com/pkg/errors v0.9.1\n');
    writeFileSync(path.join(dir, 'apps', 'backend', 'go.sum'), 'github.com/pkg/errors v0.9.1 h1:abc=\n');
    mkdirSync(path.join(dir, 'crates', 'core'), { recursive: true });
    writeFileSync(
      path.join(dir, 'crates', 'core', 'Cargo.lock'),
      '[[package]]\nname = "serde"\nversion = "1.0.210"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
    );
    mkdirSync(path.join(dir, 'services', 'ml'), { recursive: true });
    writeFileSync(
      path.join(dir, 'services', 'ml', 'pyproject.toml'),
      '[project]\ndependencies = [\n  "uvicorn>=0.30.0",\n]\n',
    );
    mkdirSync(path.join(dir, 'packages', 'web'), { recursive: true });
    writeFileSync(
      path.join(dir, 'packages', 'web', 'bun.lock'),
      '{\n  "packages": {\n    "zod": ["zod@3.23.8", "", {}, "sha512-x"],\n  },\n}\n',
    );

    const ctx = { project: { rootPath: dir } };
    await activate(ctx);

    const scanned = await tools.scan_dependencies({}, ctx);
    expect(scanned.manifests.length).toBeGreaterThanOrEqual(6);
    expect(scanned.ecosystemBreakdown.npm).toBeGreaterThanOrEqual(116);
    expect(scanned.ecosystemBreakdown.Go).toBe(1);
    expect(scanned.ecosystemBreakdown['crates.io']).toBe(1);
    expect(scanned.ecosystemBreakdown.PyPI).toBe(1);
    // workspace:* 不应产生有效版本，lodash 应取锁文件精确版本 4.17.21
    expect(scanned.dependencies.some((d) => d.name === 'lodash' && d.version === '4.17.21' && d.source === 'lockfile')).toBe(true);

    const audited = await tools.audit_vulnerabilities({}, ctx);
    expect(audited.batchCount).toBe(2);
    expect(batchRequests).toBe(2);
    expect(audited.auditedCount).toBeGreaterThan(100);
    expect(audited.vulnerableCount).toBe(1);
    expect(audited.severityBreakdown.high).toBe(1);
  });

  it('HTTP 200 非 JSON 响应必须显式抛错，拦截纵深 SSRF 与符号链接越界，且无 stdout 污染', async () => {
    const code = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(code).not.toMatch(/\bconsole\.log\s*\(/);
    expect(code).not.toMatch(/process\.stdout\.write/);

    // 200 OK 返回 HTML 登录页时绝不能静默返回 0 漏洞
    const htmlServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>SSO Login Required</body></html>');
    });
    process.env.OSV_API_URL = await new Promise((resolve) => {
      htmlServer.listen(0, '127.0.0.1', () => {
        servers.push(htmlServer);
        resolve(`http://127.0.0.1:${htmlServer.address().port}/v1/querybatch`);
      });
    });

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-audit-sec-'));
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-audit-out-'));
    tempDirs.push(dir, outsideDir);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { lodash: '4.17.20' } }));

    const ctx = { project: { rootPath: dir } };
    await activate(ctx);
    await expect(tools.audit_vulnerabilities({}, ctx)).rejects.toThrow('非合法 JSON');

    // SSRF 纵深拦截
    expect(() => assertSafeHttpBaseUrl('https://169.254.170.2/v2/credentials')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('https://100.100.100.200/latest/meta-data/')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('http://0.0.0.0:8080/osv')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('https://[fe80::1]/osv')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('https://[::ffff:169.254.169.254]/osv')).toThrow(/元数据|链路本地/);

    // 符号链接与路径越界防护
    symlinkSync(outsideDir, path.join(dir, 'linked-sub'));
    expect(() => resolveInsideWorkspace(dir, 'linked-sub')).toThrow('符号链接');
    expect(() => resolveInsideWorkspace(dir, '../escape')).toThrow('工作区之外');
    expect(() => resolveInsideWorkspace(dir, '/etc')).toThrow('绝对路径');
  });

  it('校验 contractVersion/configSchema 契约并验证 ctx.config（maxDepth/maxPackages/preferLockfiles）与单次覆盖', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.contractVersion).toBe(1);
    expect(manifest.configSchema.fields.map((f) => f.key)).toEqual([
      'maxDepth',
      'maxPackages',
      'preferLockfiles',
    ]);
    for (const f of manifest.configSchema.fields) {
      expect(f.key).toMatch(/^[a-z][a-zA-Z0-9_-]{0,47}$/);
      expect(Buffer.byteLength(f.label, 'utf8')).toBeLessThanOrEqual(80);
    }
    expect(resolvePluginConfig({ config: { maxDepth: 99, maxPackages: 5 } })).toEqual({
      maxDepth: 10,
      maxPackages: 50,
      preferLockfiles: true,
    });
    for (const dirty of [null, undefined, '', '  ', false, true, [], {}]) {
      expect(resolvePluginConfig({ config: { maxDepth: dirty, maxPackages: dirty } })).toEqual({
        maxDepth: 4,
        maxPackages: 300,
        preferLockfiles: true,
      });
    }

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-audit-cfg-'));
    tempDirs.push(dir);
    const deps = {};
    for (let i = 0; i < 60; i += 1) {
      deps[`pkg-${i}`] = '^1.0.0';
    }
    deps.lodash = '^4.17.20';
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }));
    writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/lodash': { version: '4.17.21' },
          'node_modules/transitive-helper': { version: '1.2.3' },
        },
      }),
    );
    mkdirSync(path.join(dir, 'a', 'b', 'deep-pkg'), { recursive: true });
    writeFileSync(
      path.join(dir, 'a', 'b', 'deep-pkg', 'package.json'),
      JSON.stringify({ dependencies: { 'deep-only-lib': '2.3.4' } }),
    );

    const ctx = {
      project: { rootPath: dir },
      config: { maxDepth: 1, maxPackages: 50, preferLockfiles: false },
    };
    await activate(ctx);

    const scanCfg = await tools.scan_dependencies({}, ctx);
    expect(scanCfg.dependencies.length).toBe(50);
    expect(scanCfg.truncated).toBe(true);
    expect(scanCfg.manifests.some((m) => m.file.includes('deep-pkg'))).toBe(false);

    // preferLockfiles=false 时：不覆盖 manifest 中声明的 lodash，同时仍保留 lockfile 中的传递依赖 transitive-helper
    const scanFull = await tools.scan_dependencies({}, {
      project: { rootPath: dir },
      config: { maxDepth: 1, maxPackages: 200, preferLockfiles: false },
    });
    const lodashDep = scanFull.dependencies.find((d) => d.name === 'lodash');
    expect(lodashDep?.source).toBe('manifest');
    expect(lodashDep?.version).toBe('4.17.20');
    expect(scanFull.dependencies.some((d) => d.name === 'transitive-helper' && d.source === 'lockfile')).toBe(true);

    // 单次传参 maxDepth=4 优先覆盖 ctx.config.maxDepth=1
    const scanExplicit = await tools.scan_dependencies({ maxDepth: 4 }, ctx);
    expect(scanExplicit.manifests.some((m) => m.file.includes('deep-pkg'))).toBe(true);
  });
});
