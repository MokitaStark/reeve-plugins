import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, parseYaml, slots, tools } from './index.mjs';

const tempDirs = [];

function createTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-openapi-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await deactivate();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve OpenAPI 契约治理插件 (openapi)', () => {
  it('清单、全只读工具、插槽、技能与 SVG 图标规范对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('openapi');
    expect(manifest.kind).toBe('worker');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.permissions).toEqual(['fs:project-read']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const t of manifest.tools) expect(t.readOnly).toBe(true);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(80);
    expect(manifest.skills[0].content).toContain('plugin_openapi__diff_specs');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('严格阻断路径穿越、越界符号链接与空字节', async () => {
    const ws = createTempWorkspace();
    const outside = createTempWorkspace();
    writeFileSync(path.join(outside, 'ext.yaml'), 'openapi: 3.0.3\n', 'utf8');
    symlinkSync(path.join(outside, 'ext.yaml'), path.join(ws, 'escape.yaml'));
    await activate({ project: { rootPath: ws } });

    await expect(tools.validate_spec({ specPath: '../ext.yaml' })).rejects.toThrow('工作区之外');
    await expect(tools.validate_spec({ specPath: 'escape.yaml' })).rejects.toThrow('工作区之外');
    await expect(tools.validate_spec({ specPath: 'openapi.yaml\0.json' })).rejects.toThrow('空字节');
  });

  it('内建 YAML 解析器准确解析 OpenAPI 3.0 YAML 并完成校验、检索与质量体检', async () => {
    const ws = createTempWorkspace();
    const yamlSpec = `
openapi: "3.0.3"
info:
  title: Demo Orders API
  version: "1.0.0"
  description: |
    多行描述测试
    第二行说明
security:
  - bearerAuth: []
paths:
  "/orders/{orderId}":
    get:
      operationId: getOrder
      summary: 查询订单详情
      tags: [orders]
      parameters:
        - name: orderId
          in: path
          required: true
          schema:
            type: string
        - name: currency
          in: query
          required: false
          schema:
            type: string
            enum: [CNY, USD]
      responses:
        "200":
          description: 成功
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Order"
        "404":
          description: 未找到
  "/health":
    get:
      security: []
      responses:
        "200":
          description: OK
components:
  schemas:
    Order:
      type: object
      required: [id, amount]
      properties:
        id:
          type: string
        amount:
          type: number
    UnusedModel:
      type: object
      properties:
        foo:
          type: string
`;
    writeFileSync(path.join(ws, 'openapi.yaml'), yamlSpec, 'utf8');
    await activate({ project: { rootPath: ws } });

    const parsed = parseYaml(yamlSpec);
    expect(parsed.info.title).toBe('Demo Orders API');
    expect(parsed.paths['/orders/{orderId}'].get.tags).toEqual(['orders']);

    const val = await tools.validate_spec({});
    expect(val.valid).toBe(true);
    expect(val.format).toBe('yaml');
    expect(val.summary.endpointCount).toBe(2);

    const list = await tools.list_endpoints({ tag: 'orders', method: 'GET' });
    expect(list.matchedCount).toBe(1);
    expect(list.endpoints[0].operationId).toBe('getOrder');
    expect(list.endpoints[0].authRequired).toBe(true);

    const audit = await tools.audit_spec_quality({});
    expect(audit.summary.unauthenticatedCount).toBe(1);
    expect(audit.unusedSchemas).toEqual(['UnusedModel']);
    expect(audit.governanceScore).toBeGreaterThan(0);
    expect(audit.governanceScore).toBeLessThan(100);

    // 校验面板首屏与 dispatch
    const initPanel = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(initPanel.view.type).toBe('column');
    expect(initPanel.view.padding).toBeUndefined();
    const act = await slots.panel.action('validate_and_audit', {}, { project: { rootPath: ws }, state: {} });
    expect(act.toast).toContain('规范校验通过');
  });

  it('精准捕获断裂 $ref、重复 operationId、缺失路径参数与两版本 Breaking Changes', async () => {
    const ws = createTempWorkspace();
    mkdirSync(path.join(ws, 'specs'), { recursive: true });

    writeFileSync(
      path.join(ws, 'specs', 'bad.json'),
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Bad', version: '1.0.0' },
        paths: {
          '/items/{itemId}': {
            get: {
              operationId: 'dupOp',
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/Missing' } } },
                },
              },
            },
            delete: { operationId: 'dupOp', responses: { '204': { description: 'deleted' } } },
          },
        },
      }),
      'utf8',
    );

    const v1 = {
      openapi: '3.0.3',
      info: { title: 'Shop', version: '1.0.0' },
      paths: {
        '/users': {
          post: {
            operationId: 'createUser',
            parameters: [{ name: 'role', in: 'query', required: false, schema: { type: 'string', enum: ['user', 'admin'] } }],
            requestBody: {
              required: false,
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['email'], properties: { email: { type: 'string' }, age: { type: 'integer' } } },
                },
              },
            },
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { id: { type: 'string' }, nickname: { type: 'string' } } },
                  },
                },
              },
            },
          },
        },
        '/legacy': {
          get: { responses: { '200': { description: 'ok' } } },
        },
      },
    };
    const v2 = {
      openapi: '3.0.3',
      info: { title: 'Shop', version: '2.0.0' },
      paths: {
        '/users': {
          post: {
            operationId: 'createUser',
            security: [{ bearerAuth: [] }],
            parameters: [
              { name: 'role', in: 'query', required: true, schema: { type: 'string', enum: ['user'] } },
              { name: 'tenantId', in: 'header', required: true, schema: { type: 'string' } },
            ],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['email', 'phone'], properties: { email: { type: 'string' }, phone: { type: 'string' }, age: { type: 'string' } } },
                },
              },
            },
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { id: { type: 'integer' } } },
                  },
                },
              },
            },
          },
        },
        '/v2/ping': {
          get: { responses: { '200': { description: 'pong' } } },
        },
      },
    };

    writeFileSync(path.join(ws, 'specs', 'v1.json'), JSON.stringify(v1), 'utf8');
    writeFileSync(path.join(ws, 'specs', 'v2.json'), JSON.stringify(v2), 'utf8');
    await activate({ project: { rootPath: ws } });

    const badRes = await tools.validate_spec({ specPath: 'specs/bad.json' });
    expect(badRes.valid).toBe(false);
    const errCodes = new Set(badRes.errors.map((e) => e.code));
    expect(errCodes.has('broken-ref')).toBe(true);
    expect(errCodes.has('duplicate-operation-id')).toBe(true);
    expect(errCodes.has('missing-path-param')).toBe(true);

    const diff = await tools.diff_specs({ baseSpecPath: 'specs/v1.json', targetSpecPath: 'specs/v2.json' });
    expect(diff.hasBreakingChanges).toBe(true);
    const rules = new Set(diff.breakingChanges.map((c) => c.rule));
    expect(rules.has('endpoint-removed')).toBe(true);
    expect(rules.has('auth-added')).toBe(true);
    expect(rules.has('param-made-required')).toBe(true);
    expect(rules.has('param-enum-removed')).toBe(true);
    expect(rules.has('required-param-added')).toBe(true);
    expect(rules.has('request-body-made-required')).toBe(true);
    expect(rules.has('request-required-field-added')).toBe(true);
    expect(rules.has('request-type-changed')).toBe(true);
    expect(rules.has('response-type-changed')).toBe(true);
    expect(rules.has('response-field-removed')).toBe(true);
    expect(diff.nonBreakingChanges.some((c) => c.rule === 'endpoint-added' && c.location === 'GET /v2/ping')).toBe(true);
  });
});
