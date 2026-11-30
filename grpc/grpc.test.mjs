import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  deactivate,
  parseProtoFile,
  slots,
  tools,
  validateGrpcSymbol,
  validateGrpcTarget,
} from './index.mjs';

const tempDirs = [];

function createTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-grpc-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await deactivate();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve gRPC 与 Protobuf 契约治理插件 (grpc)', () => {
  it('清单、全只读工具、插槽、技能与 SVG 图标规范对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('grpc');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.permissions).toEqual(['fs:project-read', 'process:grpcurl']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const t of manifest.tools) expect(t.readOnly).toBe(true);
    expect(manifest.slots[0].order).toBe(82);
    expect(manifest.skills[0].content).toContain('plugin_grpc__check_breaking_changes');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('严格拦截路径逃逸、符号链接、非法 target/symbol 与参数注入', async () => {
    const ws = createTempWorkspace();
    const outside = createTempWorkspace();
    writeFileSync(path.join(outside, 'ext.proto'), 'syntax = "proto3";\n', 'utf8');
    symlinkSync(path.join(outside, 'ext.proto'), path.join(ws, 'escape.proto'));
    await activate({ project: { rootPath: ws } });

    await expect(tools.parse_protos({ protoPath: '../ext.proto' })).rejects.toThrow('工作区之外');
    await expect(tools.parse_protos({ protoPath: 'escape.proto' })).rejects.toThrow('工作区之外');
    await expect(tools.parse_protos({ protoPath: 'a\0b.proto' })).rejects.toThrow('空字节');

    // grpcurl 参数与元数据地址防注入
    expect(() => validateGrpcTarget('-plaintext')).toThrow();
    expect(() => validateGrpcTarget('169.254.169.254:80')).toThrow('元数据');
    expect(() => validateGrpcTarget('100.100.100.200:50051')).toThrow('元数据');
    expect(() => validateGrpcTarget('0.0.0.0:50051')).toThrow('元数据');
    expect(() => validateGrpcTarget('[fe80::1]:50051')).toThrow('元数据');
    expect(() => validateGrpcTarget('127.0.0.1:99999')).toThrow('端口');
    expect(validateGrpcTarget('127.0.0.1:50051')).toBe('127.0.0.1:50051');

    expect(() => validateGrpcSymbol('-H')).toThrow();
    expect(() => validateGrpcSymbol('svc;rm -rf /')).toThrow();
    expect(validateGrpcSymbol('demo.v1.OrderService')).toBe('demo.v1.OrderService');
  });

  it('准确解析 proto3（嵌套 message/enum、oneof、map、reserved、流式 RPC）并检测结构缺陷', async () => {
    const ws = createTempWorkspace();
    mkdirSync(path.join(ws, 'proto'), { recursive: true });

    const protoSrc = `
syntax = "proto3";
package acme.orders.v1;

import "google/protobuf/timestamp.proto";

enum OrderState {
  ORDER_STATE_UNSPECIFIED = 0;
  ORDER_STATE_PAID = 1;
}

message Order {
  reserved 9, 10 to 12, "legacy_code";
  string id = 1;
  repeated string item_ids = 2;
  map<string, int64> metadata = 3;
  oneof payment {
    string card_id = 4;
    string wallet_id = 5;
  }
  message LineItem {
    string sku = 1;
    int32 qty = 2;
  }
  LineItem primary = 6;
}

service OrderService {
  rpc GetOrder (Order) returns (Order);
  rpc WatchOrders (Order) returns (stream Order);
  rpc UploadBatch (stream Order) returns (Order);
  rpc SyncStream (stream Order) returns (stream Order);
}
`;
    writeFileSync(path.join(ws, 'proto', 'orders.proto'), protoSrc, 'utf8');
    await activate({ project: { rootPath: ws } });

    const parsed = await tools.parse_protos({});
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.fileCount).toBe(1);
    expect(parsed.summary.serviceCount).toBe(1);
    expect(parsed.summary.rpcCount).toBe(4);
    expect(parsed.summary.messageCount).toBe(2); // Order + Order.LineItem
    expect(parsed.summary.enumCount).toBe(1);
    expect(parsed.summary.issueCount).toBe(0);

    const svcs = await tools.list_services({ query: 'Watch' });
    expect(svcs.matchedRpcCount).toBe(1);
    expect(svcs.rpcs[0].streamMode).toBe('server_streaming');

    // 验证重复编号与 reserved 冲突告警
    const bad = parseProtoFile(
      `syntax = "proto3";\nmessage Bad {\n  reserved 2;\n  string a = 1;\n  string b = 1;\n  string c = 2;\n}\n`,
      'bad.proto',
    );
    const codes = new Set(bad.issues.map((i) => i.code));
    expect(codes.has('duplicate-field-number')).toBe(true);
    expect(codes.has('reserved-number-used')).toBe(true);

    // 面板首屏与 dispatch
    const panel = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(panel.view.type).toBe('column');
    expect(panel.view.padding).toBeUndefined();
    const act = await slots.panel.action('scan_protos', {}, { project: { rootPath: ws }, state: {} });
    expect(act.toast).toContain('4 个 RPC');
  });

  it('精准检测两版本 Protobuf Breaking Changes（字段删/改类型/改名/改基数、删枚举、改流式签名）', async () => {
    const ws = createTempWorkspace();
    mkdirSync(path.join(ws, 'v1'), { recursive: true });
    mkdirSync(path.join(ws, 'v2'), { recursive: true });

    writeFileSync(
      path.join(ws, 'v1', 'user.proto'),
      `
syntax = "proto3";
package app.v1;

enum Role {
  ROLE_UNSPECIFIED = 0;
  ROLE_USER = 1;
  ROLE_ADMIN = 2;
}

message User {
  string id = 1;
  string email = 2;
  repeated string tags = 3;
  string nickname = 4;
}

service UserService {
  rpc GetUser (User) returns (User);
  rpc DeleteUser (User) returns (User);
}
`,
      'utf8',
    );

    writeFileSync(
      path.join(ws, 'v2', 'user.proto'),
      `
syntax = "proto3";
package app.v1;

enum Role {
  ROLE_UNSPECIFIED = 0;
  ROLE_USER = 10;
}

message User {
  int64 id = 1;
  string mail = 2;
  string tags = 3;
  string bio = 5;
}

service UserService {
  rpc GetUser (User) returns (stream User);
  rpc ListUsers (User) returns (User);
}
`,
      'utf8',
    );

    await activate({ project: { rootPath: ws } });
    const diff = await tools.check_breaking_changes({ basePath: 'v1', targetPath: 'v2' });
    expect(diff.hasBreakingChanges).toBe(true);

    const rules = new Set(diff.breakingChanges.map((c) => c.rule));
    expect(rules.has('enum-value-removed')).toBe(true);
    expect(rules.has('enum-number-changed')).toBe(true);
    expect(rules.has('field-type-changed')).toBe(true);
    expect(rules.has('field-name-changed')).toBe(true);
    expect(rules.has('field-cardinality-changed')).toBe(true);
    expect(rules.has('field-removed-without-reserved')).toBe(true);
    expect(rules.has('rpc-removed')).toBe(true);
    expect(rules.has('rpc-streaming-changed')).toBe(true);

    expect(diff.nonBreakingChanges.some((c) => c.rule === 'rpc-added')).toBe(true);
    expect(diff.nonBreakingChanges.some((c) => c.rule === 'field-added')).toBe(true);
  });
});
