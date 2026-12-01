import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, auditSqlText, deactivate, resolvePluginConfig, slots, tools } from './index.mjs';

const tempDirs = [];

function createTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-db-migrations-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await deactivate();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve 数据库迁移安全审计插件 (db-migrations)', () => {
  it('清单、全只读工具、插槽、技能与 SVG 图标规范对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('db-migrations');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.permissions).toEqual(['fs:project-read']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const t of manifest.tools) expect(t.readOnly).toBe(true);
    expect(manifest.slots[0].order).toBe(83);
    expect(manifest.skills[0].content).toContain('plugin_db_migrations__audit_ddl_safety');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('严格阻断路径穿越、越界符号链接与空字节', async () => {
    const ws = createTempWorkspace();
    const outside = createTempWorkspace();
    writeFileSync(path.join(outside, '001_init.sql'), 'DROP TABLE users;\n', 'utf8');
    symlinkSync(outside, path.join(ws, 'escape-migrations'));
    await activate({ project: { rootPath: ws } });

    await expect(tools.audit_ddl_safety({ subDir: '../outside' })).rejects.toThrow('工作区之外');
    await expect(tools.audit_ddl_safety({ subDir: 'escape-migrations' })).rejects.toThrow('工作区之外');
    await expect(tools.discover_migrations({ subDir: 'migrations\0bad' })).rejects.toThrow('空字节');
  });

  it('精准拦截高危锁表/破坏性 DDL，跳过 SQL 注释与 Goose Down 回滚段', () => {
    const riskySql = `
-- DROP TABLE commented_out; 不应误报
/* TRUNCATE TABLE block_commented; */
-- +goose Up
CREATE INDEX idx_users_email ON users(email);
DROP INDEX idx_old;
ALTER TABLE users ADD COLUMN tenant_id TEXT NOT NULL;
ALTER TABLE users ALTER COLUMN age TYPE BIGINT;
ALTER TABLE users DROP COLUMN legacy_col;
ALTER TABLE users RENAME COLUMN nick TO display_name;
ALTER TABLE orders ADD CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id);
UPDATE users SET active = false;
DELETE FROM audit_logs;
TRUNCATE TABLE sessions;
DROP TABLE obsolete_cache;

-- +goose Down
DROP TABLE users;
`;
    const findings = auditSqlText(riskySql, 'migrations/001_risky.sql', 'goose');
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has('create-index-without-concurrently')).toBe(true);
    expect(rules.has('drop-index-without-concurrently')).toBe(true);
    expect(rules.has('add-not-null-without-default')).toBe(true);
    expect(rules.has('alter-column-type')).toBe(true);
    expect(rules.has('drop-column')).toBe(true);
    expect(rules.has('rename-table-or-column')).toBe(true);
    expect(rules.has('add-constraint-without-not-valid')).toBe(true);
    expect(rules.has('update-without-where')).toBe(true);
    expect(rules.has('delete-without-where')).toBe(true);
    expect(rules.has('truncate-table')).toBe(true);
    expect(rules.has('drop-table')).toBe(true);
    // Goose Down 中的 DROP TABLE users 不应被计为正向迁移违规
    expect(findings.filter((f) => f.rule === 'drop-table').length).toBe(1);

    // 安全零停机迁移应 0 告警
    const safeSql = `
CREATE INDEX CONCURRENTLY idx_orders_created ON orders(created_at);
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE orders ADD CONSTRAINT chk_amt CHECK (amount >= 0) NOT VALID;
UPDATE users SET status = 'inactive' WHERE last_login < '2025-01-01';
`;
    expect(auditSqlText(safeSql, 'migrations/002_safe.sql', 'sql')).toEqual([]);
  });

  it('多框架自动发现、版本号冲突/Alembic 分叉检测及回滚覆盖率计算准确', async () => {
    const ws = createTempWorkspace();

    // 1. golang-migrate 风格 up/down + 重复版本号 0002
    mkdirSync(path.join(ws, 'db', 'migrations'), { recursive: true });
    writeFileSync(path.join(ws, 'db', 'migrations', '0001_init.up.sql'), 'CREATE TABLE t1 (id INT);\n', 'utf8');
    writeFileSync(path.join(ws, 'db', 'migrations', '0001_init.down.sql'), 'DROP TABLE t1;\n', 'utf8');
    writeFileSync(path.join(ws, 'db', 'migrations', '0002_a.up.sql'), 'CREATE INDEX idx_a ON t1(id);\n', 'utf8');
    writeFileSync(path.join(ws, 'db', 'migrations', '0002_b.up.sql'), 'ALTER TABLE t1 ADD COLUMN c INT DEFAULT 0;\n', 'utf8');

    // 2. Prisma 迁移
    mkdirSync(path.join(ws, 'prisma', 'migrations', '20261130010000_init'), { recursive: true });
    writeFileSync(
      path.join(ws, 'prisma', 'migrations', '20261130010000_init', 'migration.sql'),
      'CREATE TABLE items (id TEXT PRIMARY KEY);\n',
      'utf8',
    );

    // 3. Alembic 多 head 分叉 + 缺 downgrade
    mkdirSync(path.join(ws, 'alembic', 'versions'), { recursive: true });
    writeFileSync(
      path.join(ws, 'alembic', 'versions', '001_base.py'),
      'revision = "r001"\ndown_revision = None\ndef upgrade():\n    pass\ndef downgrade():\n    op.drop_table("base")\n',
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'alembic', 'versions', '002_branch_a.py'),
      'revision = "r002a"\ndown_revision = "r001"\ndef upgrade():\n    op.drop_column("users", "old")\ndef downgrade():\n    pass\n',
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'alembic', 'versions', '002_branch_b.py'),
      'revision = "r002b"\ndown_revision = "r001"\ndef upgrade():\n    op.create_index("ix_x", "users", ["x"])\ndef downgrade():\n    op.drop_index("ix_x")\n',
      'utf8',
    );

    await activate({ project: { rootPath: ws } });

    const disc = await tools.discover_migrations({});
    expect(disc.frameworks).toEqual(['alembic', 'prisma', 'sql']);
    expect(disc.migrationCount).toBe(8);

    const ddl = await tools.audit_ddl_safety({});
    expect(ddl.safe).toBe(false);
    // 0001_init.down.sql 默认不纳入正向审计
    expect(ddl.findings.every((f) => !f.file.endsWith('.down.sql'))).toBe(true);
    expect(ddl.findings.some((f) => f.file.endsWith('002_branch_a.py') && f.rule === 'drop-column')).toBe(true);
    expect(
      ddl.findings.some((f) => f.file.endsWith('002_branch_b.py') && f.rule === 'create-index-without-concurrently'),
    ).toBe(true);

    const seq = await tools.check_migration_sequence({});
    expect(seq.healthy).toBe(false);
    const seqCodes = new Set(seq.issues.map((i) => i.code));
    expect(seqCodes.has('duplicate-version')).toBe(true);
    expect(seqCodes.has('multiple-alembic-heads')).toBe(true);

    const rb = await tools.check_rollback_coverage({});
    expect(rb.summary.totalForwardMigrations).toBe(7);
    expect(rb.summary.withRollbackCount).toBe(3); // 0001_init + 001_base + 002_branch_b
    expect(rb.missingRollbacks.some((m) => m.file.endsWith('002_branch_a.py'))).toBe(true);

    // 面板首屏与一键审计 dispatch
    const panel = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(panel.view.type).toBe('column');
    expect(panel.view.padding).toBeUndefined();
    const act = await slots.panel.action('run_full_audit', {}, { project: { rootPath: ws }, state: {} });
    expect(act.toast).toContain('迁移审计完成');
  });

  it('校验 contractVersion/configSchema 契约并验证 defaultDialect 与 strictLockChecks 配置行为', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.contractVersion).toBe(1);
    expect(manifest.configSchema.fields.map((f) => f.key)).toEqual([
      'defaultDialect',
      'strictLockChecks',
    ]);
    const dialectField = manifest.configSchema.fields[0];
    expect(dialectField.type).toBe('select');
    expect(dialectField.options.map((o) => o.value)).toEqual(['auto', 'postgres', 'mysql', 'sqlite']);
    expect(resolvePluginConfig({ config: { defaultDialect: 'invalid' } })).toEqual({
      defaultDialect: 'auto',
      strictLockChecks: true,
    });

    const ws = createTempWorkspace();
    mkdirSync(path.join(ws, 'migrations'), { recursive: true });
    writeFileSync(
      path.join(ws, 'migrations', '001_idx.sql'),
      'CREATE INDEX idx_users_email ON users(email);\n',
    );

    // SQLite 方言下跳过 CONCURRENTLY 误报
    const sqliteCtx = { project: { rootPath: ws }, config: { defaultDialect: 'sqlite', strictLockChecks: true } };
    await activate(sqliteCtx);
    const sqliteRes = await tools.audit_ddl_safety({}, sqliteCtx);
    expect(sqliteRes.dialect).toBe('sqlite');
    expect(sqliteRes.totalFindings).toBe(0);
    expect(sqliteRes.safe).toBe(true);

    // Postgres 宽松锁检查模式下，无 CONCURRENTLY 降级为 medium（不阻断 safe）
    const relaxedCtx = { project: { rootPath: ws }, config: { defaultDialect: 'postgres', strictLockChecks: false } };
    const relaxedRes = await tools.audit_ddl_safety({}, relaxedCtx);
    expect(relaxedRes.totalFindings).toBe(1);
    expect(relaxedRes.findings[0].severity).toBe('medium');
    expect(relaxedRes.safe).toBe(true);

    // 默认严格模式仍报 high 并标记 safe=false
    const strictRes = await tools.audit_ddl_safety(
      {},
      { project: { rootPath: ws }, config: { defaultDialect: 'postgres', strictLockChecks: true } },
    );
    expect(strictRes.findings[0].severity).toBe('high');
    expect(strictRes.safe).toBe(false);

    // MySQL 方言：ALGORITHM=INPLACE, LOCK=NONE 通过在线 DDL 校验，未声明时给 MySQL 精准提示，且跳过 PG Alembic 专属告警
    const wsMysql = createTempWorkspace();
    mkdirSync(path.join(wsMysql, 'migrations'), { recursive: true });
    writeFileSync(
      path.join(wsMysql, 'migrations', '001_online.sql'),
      [
        'CREATE INDEX idx_ok ON users(email) ALGORITHM=INPLACE, LOCK=NONE;',
        'DROP INDEX idx_old ON users ALGORITHM=INPLACE, LOCK=NONE;',
      ].join('\n'),
    );
    const mysqlOnlineRes = await tools.audit_ddl_safety(
      {},
      { project: { rootPath: wsMysql }, config: { defaultDialect: 'mysql', strictLockChecks: true } },
    );
    expect(mysqlOnlineRes.totalFindings).toBe(0);
    expect(mysqlOnlineRes.safe).toBe(true);

    writeFileSync(
      path.join(wsMysql, 'migrations', '002_blocking.sql'),
      'CREATE INDEX idx_block ON users(status);\n',
    );
    mkdirSync(path.join(wsMysql, 'alembic', 'versions'), { recursive: true });
    writeFileSync(
      path.join(wsMysql, 'alembic', 'versions', '001_mysql.py'),
      'revision = "001"\ndown_revision = None\ndef upgrade():\n    op.create_index("ix_m", "users", ["name"])\n',
    );
    const mysqlBlockRes = await tools.audit_ddl_safety(
      {},
      { project: { rootPath: wsMysql }, config: { defaultDialect: 'mysql', strictLockChecks: true } },
    );
    expect(mysqlBlockRes.totalFindings).toBe(1);
    expect(mysqlBlockRes.findings[0].message).toContain('ALGORITHM=INPLACE');
    expect(mysqlBlockRes.findings[0].message).not.toContain('CONCURRENTLY');
  });
});
