import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  assertReadOnlyGraphQLDocument,
  assertSafeHttpEndpoint,
  deactivate,
  slots,
  tools,
} from './index.mjs';

const tempDirs = [];
const servers = [];
const savedEnv = {};

function setEnv(key, val) {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
}

function createTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-graphql-test-'));
  tempDirs.push(dir);
  return dir;
}

function startMockServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      servers.push(srv);
      const addr = srv.address();
      resolve(`http://127.0.0.1:${addr.port}/graphql`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve GraphQL 契约与查询调试插件 (graphql)', () => {
  it('清单、全只读工具、插槽、技能与 SVG 图标规范对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('graphql');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const t of manifest.tools) expect(t.readOnly).toBe(true);
    expect(manifest.slots[0].order).toBe(81);
    expect(manifest.skills[0].content).toContain('plugin_graphql__diff_schemas');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('严格拦截路径逃逸、SSRF 保留地址及所有 mutation/subscription 写操作', async () => {
    const ws = createTempWorkspace();
    const outside = createTempWorkspace();
    writeFileSync(path.join(outside, 'ext.graphql'), 'type Query { ok: Boolean }\n', 'utf8');
    symlinkSync(path.join(outside, 'ext.graphql'), path.join(ws, 'escape.graphql'));
    await activate({ project: { rootPath: ws } });

    await expect(tools.parse_schema({ schemaPath: '../ext.graphql' })).rejects.toThrow('工作区之外');
    await expect(tools.parse_schema({ schemaPath: 'escape.graphql' })).rejects.toThrow('工作区之外');

    // SSRF 纵深拦截
    for (const badUrl of [
      'http://169.254.169.254/latest',
      'https://169.254.170.2/creds',
      'https://100.100.100.200/meta',
      'https://metadata.google.internal/gql',
      'https://metadata.goog/gql',
      'http://0.0.0.0:4000/graphql',
      'https://[::]/graphql',
      'https://[fe80::1]/graphql',
      'https://[::ffff:127.0.0.1]/graphql',
      'https://user:pass@api.example.com/graphql',
      'http://api.example.com/graphql',
    ]) {
      expect(() => assertSafeHttpEndpoint(badUrl)).toThrow();
    }

    // 词法级只读门禁硬拦截 mutation 与 subscription
    expect(() => assertReadOnlyGraphQLDocument('mutation { deleteUser(id: "1") }')).toThrow('禁止执行 mutation');
    expect(() =>
      assertReadOnlyGraphQLDocument('# comment\nquery A { ping } mutation B { drop }'),
    ).toThrow('禁止执行 mutation');
    expect(() => assertReadOnlyGraphQLDocument('subscription OnEvt { events { id } }')).toThrow(
      '禁止执行 subscription',
    );
    // 字符串或注释里提到 mutation 不应误拦合法 query
    expect(() =>
      assertReadOnlyGraphQLDocument('# mutation example\nquery { item(note: "mutation") { id } }'),
    ).not.toThrow();
    expect(() => assertReadOnlyGraphQLDocument('{ viewer { id } }')).not.toThrow();
  });

  it('本地 SDL 解析与两版本 Schema Breaking Change 检测准确', async () => {
    const ws = createTempWorkspace();
    mkdirSync(path.join(ws, 'schemas'), { recursive: true });

    const sdlV1 = `
"""订单状态枚举"""
enum OrderStatus {
  PENDING
  PAID
  CANCELLED
}

interface Node {
  id: ID!
}

type User implements Node {
  id: ID!
  name: String!
  email: String
}

union SearchResult = User | Order

type Order implements Node {
  id: ID!
  status: OrderStatus!
}

input CreateOrderInput {
  userId: ID!
  note: String
}

type Query {
  user(id: ID!, verbose: Boolean = false): User
  search(q: String!): [SearchResult!]!
  legacyPing: String
}

type Mutation {
  createOrder(input: CreateOrderInput!): Order!
}
`;

    const sdlV2 = `
enum OrderStatus {
  PENDING
  PAID
  SHIPPED
}

interface Node {
  id: ID!
}

type User {
  id: ID!
  name: Int!
}

union SearchResult = User

type Order implements Node {
  id: ID!
  status: OrderStatus!
}

input CreateOrderInput {
  userId: ID!
  note: String!
  region: String!
}

type Query {
  user(id: ID!, verbose: Boolean!, tenantId: ID!): User
  search(q: String!): [SearchResult!]!
  health: Boolean!
}

type Mutation {
  createOrder(input: CreateOrderInput!): Order!
}
`;
    writeFileSync(path.join(ws, 'schema.graphql'), sdlV1, 'utf8');
    writeFileSync(path.join(ws, 'schemas', 'v1.graphql'), sdlV1, 'utf8');
    writeFileSync(path.join(ws, 'schemas', 'v2.graphql'), sdlV2, 'utf8');
    await activate({ project: { rootPath: ws } });

    const parsed = await tools.parse_schema({});
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.queryCount).toBe(3);
    expect(parsed.summary.mutationCount).toBe(1);
    expect(parsed.unresolvedTypes).toEqual([]);

    const diff = await tools.diff_schemas({
      baseSchemaPath: 'schemas/v1.graphql',
      targetSchemaPath: 'schemas/v2.graphql',
    });
    expect(diff.hasBreakingChanges).toBe(true);
    const rules = new Set(diff.breakingChanges.map((c) => c.rule));
    expect(rules.has('enum-value-removed')).toBe(true);
    expect(rules.has('interface-implementation-removed')).toBe(true);
    expect(rules.has('field-removed')).toBe(true);
    expect(rules.has('field-type-changed')).toBe(true);
    expect(rules.has('union-member-removed')).toBe(true);
    expect(rules.has('input-field-made-required')).toBe(true);
    expect(rules.has('required-input-field-added')).toBe(true);
    expect(rules.has('arg-made-required')).toBe(true);
    expect(rules.has('required-arg-added')).toBe(true);

    // 面板渲染与 dispatch
    const panel = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(panel.view.type).toBe('column');
    expect(panel.view.padding).toBeUndefined();
    const act = await slots.panel.action('parse_local', {}, { project: { rootPath: ws }, state: {} });
    expect(act.toast).toContain('3 个 Query');
  });

  it('远端 Introspection、只读 Query 脱敏以及 HTTP 200 非 JSON 明确报错', async () => {
    const ws = createTempWorkspace();
    let mode = 'ok';
    const secretVal = ['gql', 'Bearer', 'Secret9988'].join('_');
    const url = await startMockServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (mode === 'html200') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html>Login Required</html>');
          return;
        }
        const parsed = JSON.parse(body || '{}');
        res.writeHead(200, { 'content-type': 'application/json' });
        if (String(parsed.query || '').includes('__schema')) {
          res.end(
            JSON.stringify({
              data: {
                __schema: {
                  queryType: { name: 'Query' },
                  mutationType: null,
                  subscriptionType: null,
                  types: [
                    { name: '__Schema', kind: 'OBJECT' },
                    {
                      name: 'Query',
                      kind: 'OBJECT',
                      fields: [{ name: 'viewer', args: [], type: { kind: 'OBJECT', name: 'Viewer' } }],
                    },
                  ],
                },
              },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            data: { viewer: { id: 'u1', apiKey: secretVal, name: 'Alice' } },
          }),
        );
      });
    });

    setEnv('GRAPHQL_ENDPOINT', url);
    setEnv('GRAPHQL_AUTH_TOKEN', secretVal);
    await activate({ project: { rootPath: ws } });

    const intro = await tools.introspect_endpoint({});
    expect(intro.ok).toBe(true);
    expect(intro.typeCount).toBe(1);
    expect(intro.types[0].name).toBe('Query');

    const qRes = await tools.run_query({ query: 'query { viewer { id name } }' });
    expect(qRes.ok).toBe(true);
    expect(qRes.data.viewer.name).toBe('Alice');
    expect(qRes.data.viewer.apiKey).toBe('[REDACTED]');
    expect(JSON.stringify(qRes)).not.toContain(secretVal);

    await expect(tools.run_query({ query: 'mutation { wipeAll }' })).rejects.toThrow('只读门禁拦截');

    mode = 'html200';
    await expect(tools.run_query({ query: '{ viewer { id } }' })).rejects.toThrow('返回了非 JSON 响应 (HTTP 200)');
  });
});
