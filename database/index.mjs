import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  assertReadOnlySql,
  assertSingleStatementSql,
  discoverLocalSqliteFiles,
  executeReadQuery,
  executeWriteStatement,
  loadProjectDbConfig,
  parseTableRef,
  resolveDbTarget,
  saveProjectDbProfile,
} from './client.mjs';

let pluginContext = null;
const sessionProfiles = new Map();

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

async function fetchDbVersion(target) {
  if (target.engine === 'sqlite') {
    const res = await executeReadQuery(target, 'SELECT sqlite_version() AS version', 1);
    return String(res.rows[0]?.version || '');
  }
  if (target.engine === 'postgres') {
    const res = await executeReadQuery(target, 'SELECT version() AS version', 1);
    return String(res.rows[0]?.version || '');
  }
  if (target.engine === 'mysql') {
    const res = await executeReadQuery(target, 'SELECT VERSION() AS version', 1);
    return String(res.rows[0]?.version || '');
  }
  return '';
}

export async function activate(ctx) {
  pluginContext = ctx || null;
}

export async function deactivate() {
  sessionProfiles.clear();
  pluginContext = null;
}

export const tools = {
  async status(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const savedConfig = await loadProjectDbConfig(root);
    const localSqlite = await discoverLocalSqliteFiles(root);
    const profiles = Array.from(
      new Set([...Object.keys(savedConfig.profiles || {}), ...sessionProfiles.keys()])
    ).sort();

    let target = null;
    try {
      target = await resolveDbTarget({
        profile: args.profile,
        override: args.dsn ? { dsn: args.dsn } : null,
        sessionProfiles,
        projectRoot: root,
      });
    } catch (err) {
      return {
        connected: false,
        error: err.message,
        profiles,
        localSqliteFiles: localSqlite,
      };
    }

    if (!target) {
      return {
        connected: false,
        message: '未检测到活跃数据库连接，请调用 connect 指定 DSN 或 SQLite 文件',
        profiles,
        localSqliteFiles: localSqlite,
      };
    }

    try {
      const version = await fetchDbVersion(target);
      return {
        connected: true,
        engine: target.engine,
        endpoint: target.display,
        profile: target.profile,
        source: target.source,
        version,
        profiles,
        localSqliteFiles: localSqlite,
      };
    } catch (err) {
      return {
        connected: false,
        engine: target.engine,
        endpoint: target.display,
        profile: target.profile,
        source: target.source,
        error: err.message,
        profiles,
        localSqliteFiles: localSqlite,
      };
    }
  },

  async connect(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const profileName = String(args.profile || 'default').trim() || 'default';

    if (args.reset) {
      sessionProfiles.delete(profileName);
      let removedConfig = false;
      if (args.persist && root) {
        await rm(path.join(root, '.reeve', 'database.json'), { force: true });
        removedConfig = true;
      }
      const next = await tools.status({}, ctx);
      return { reset: true, removedConfig, ...next };
    }

    if (!args.dsn && !args.dsnEnv) {
      throw new Error('请指定 dsn 或 dsnEnv，或传入 reset: true 恢复自动探测');
    }

    const target = await resolveDbTarget({
      profile: profileName,
      override: {
        dsn: args.dsn,
        dsnEnv: args.dsnEnv,
        passwordEnv: args.passwordEnv,
        ssl: args.ssl,
      },
      sessionProfiles,
      projectRoot: root,
    });

    const version = await fetchDbVersion(target);

    const sessionEntry = {
      dsn: args.dsn || '',
      dsnEnv: args.dsnEnv || '',
      passwordEnv: args.passwordEnv || '',
      ssl: args.ssl,
    };
    sessionProfiles.set(profileName, sessionEntry);

    let savedPath = '';
    if (args.persist) {
      savedPath = await saveProjectDbProfile(root, profileName, sessionEntry);
    }

    return {
      connected: true,
      engine: target.engine,
      endpoint: target.display,
      profile: profileName,
      version,
      persisted: Boolean(savedPath),
      configPath: savedPath ? path.relative(root, savedPath) : '',
      passwordPersisted: false,
    };
  },

  async list_tables(args = {}, ctx) {
    const target = await resolveDbTarget({
      profile: args.profile,
      sessionProfiles,
      projectRoot: projectRootFrom(ctx),
    });
    if (!target) {
      throw new Error('未配置活跃数据库连接，请先调用 connect');
    }

    if (target.engine === 'sqlite') {
      const res = await executeReadQuery(
        target,
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
        200
      );
      return { engine: target.engine, endpoint: target.display, tables: res.rows };
    }

    if (target.engine === 'postgres') {
      const schema = args.schema ? args.schema.trim() : 'public';
      const safeSchema = schema.replace(/'/g, "''");
      const res = await executeReadQuery(
        target,
        `SELECT table_schema AS schema, table_name AS name, table_type AS type FROM information_schema.tables WHERE table_schema = '${safeSchema}' ORDER BY table_name`,
        200
      );
      return { engine: target.engine, endpoint: target.display, schema, tables: res.rows };
    }

    const res = await executeReadQuery(target, 'SHOW FULL TABLES', 200);
    return { engine: target.engine, endpoint: target.display, tables: res.rows };
  },

  async describe_table(args = {}, ctx) {
    const target = await resolveDbTarget({
      profile: args.profile,
      sessionProfiles,
      projectRoot: projectRootFrom(ctx),
    });
    if (!target) {
      throw new Error('未配置活跃数据库连接，请先调用 connect');
    }

    const ref = parseTableRef(args.table, args.schema || (target.engine === 'postgres' ? 'public' : ''));
    if (target.engine === 'sqlite') {
      const cols = await executeReadQuery(target, `PRAGMA table_info("${ref.table}")`, 200);
      if (cols.rows.length === 0) {
        throw new Error(`未找到数据表：${ref.table}`);
      }
      const indexes = await executeReadQuery(target, `PRAGMA index_list("${ref.table}")`, 100);
      const foreignKeys = await executeReadQuery(target, `PRAGMA foreign_key_list("${ref.table}")`, 100);
      return {
        engine: target.engine,
        table: ref.table,
        columns: cols.rows,
        indexes: indexes.rows,
        foreignKeys: foreignKeys.rows,
      };
    }

    if (target.engine === 'postgres') {
      const cols = await executeReadQuery(
        target,
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = '${ref.schema}' AND table_name = '${ref.table}' ORDER BY ordinal_position`,
        200
      );
      if (cols.rows.length === 0) {
        throw new Error(`未找到数据表：${ref.schema}.${ref.table}`);
      }
      const indexes = await executeReadQuery(
        target,
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = '${ref.schema}' AND tablename = '${ref.table}' ORDER BY indexname`,
        100
      );
      return {
        engine: target.engine,
        schema: ref.schema,
        table: ref.table,
        columns: cols.rows,
        indexes: indexes.rows,
      };
    }

    const fullName = ref.schema ? `\`${ref.schema}\`.\`${ref.table}\`` : `\`${ref.table}\``;
    const cols = await executeReadQuery(target, `DESCRIBE ${fullName}`, 200);
    return { engine: target.engine, table: ref.table, columns: cols.rows };
  },

  async query(args = {}, ctx) {
    const target = await resolveDbTarget({
      profile: args.profile,
      sessionProfiles,
      projectRoot: projectRootFrom(ctx),
    });
    if (!target) {
      throw new Error('未配置活跃数据库连接，请先调用 connect');
    }
    const cleanSql = assertReadOnlySql(args.sql);
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
    const started = Date.now();
    const res = await executeReadQuery(target, cleanSql, limit);
    return {
      engine: target.engine,
      endpoint: target.display,
      durationMs: Date.now() - started,
      ...res,
    };
  },

  async execute(args = {}, ctx) {
    const target = await resolveDbTarget({
      profile: args.profile,
      sessionProfiles,
      projectRoot: projectRootFrom(ctx),
    });
    if (!target) {
      throw new Error('未配置活跃数据库连接，请先调用 connect');
    }
    const cleanSql = assertSingleStatementSql(args.sql);
    const started = Date.now();
    const res = await executeWriteStatement(target, cleanSql);
    return {
      engine: target.engine,
      endpoint: target.display,
      durationMs: Date.now() - started,
      ...res,
    };
  },
};

async function renderDatabasePanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const rootPath = projectRootFrom(ctx);
  let sqliteFiles = [];
  if (rootPath) {
    try {
      sqliteFiles = await discoverLocalSqliteFiles(rootPath);
    } catch {
      sqliteFiles = [];
    }
  }
  const hasDsnEnv = Boolean(String(process.env.DATABASE_URL || '').trim());
  const probe = state.lastProbe || null;

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const tbl of (probe.tables || []).slice(0, 6)) {
        const name = typeof tbl === 'string' ? tbl : tbl.name || tbl.table || '';
        listNodes.push({
          type: 'list_item',
          title: name,
          subtitle: tbl.schema ? `Schema: ${tbl.schema}` : `${probe.engine || 'SQL'} 数据表`,
          meta: tbl.type || 'table',
          action: {
            type: 'insert_text',
            text: `请调用 database 插件的 describe_table 查看表 "${name}" 的字段与索引，并抽样预览前 10 行脱敏数据。`,
          },
        });
      }
      if ((probe.tables || []).length === 0) {
        listNodes.push({
          type: 'empty',
          title: probe.connected ? '当前库暂无用户表' : '尚未建立活跃连接',
          subtitle: sqliteFiles.length > 0 ? `发现本地 SQLite：${sqliteFiles[0]}` : '可通过 connect 工具绑定数据库',
        });
      }
    } else {
      listNodes.push({ type: 'text', text: `探测异常：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else if (sqliteFiles.length > 0) {
    for (const f of sqliteFiles.slice(0, 4)) {
      listNodes.push({
        type: 'list_item',
        title: f,
        subtitle: '工作区本地 SQLite 数据库文件',
        meta: 'SQLite',
        action: {
          type: 'insert_text',
          text: `请使用 database 插件连接本地 SQLite 文件 "${f}" 并列出所有表结构。`,
        },
      });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: hasDsnEnv ? '已检测到 DATABASE_URL' : '暂未发现本地数据库文件',
      subtitle: '支持零依赖 SQLite、原生 PostgreSQL Wire 与 MySQL',
    });
  }

  return {
    badgeText: probe?.connected ? `${probe.engine}` : sqliteFiles.length > 0 ? `${sqliteFiles.length} 库` : hasDsnEnv ? 'DSN' : '待连接',
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          justify: 'between',
          align: 'center',
          children: [
            {
              type: 'row',
              gap: 8,
              align: 'center',
              children: [
                { type: 'text', text: 'SQLite · PostgreSQL Wire · MySQL', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: probe?.connected ? `${probe.engine} 在线` : hasDsnEnv ? 'DATABASE_URL 就绪' : sqliteFiles.length > 0 ? '发现本地 SQLite' : '未连接',
              tone: probe?.connected ? 'success' : hasDsnEnv || sqliteFiles.length > 0 ? 'accent' : 'muted',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '当前引擎',
              value: probe?.engine || (sqliteFiles.length > 0 ? 'sqlite' : '未绑定'),
              meta: probe?.version || (hasDsnEnv ? '环境变量可连' : '支持多 Profile'),
            },
            {
              type: 'stat',
              label: '已发现表数',
              value: probe?.ok && probe.connected ? `${(probe.tables || []).length}` : `${sqliteFiles.length} 文件`,
              meta: probe?.updatedAt || '点击探测',
            },
          ],
        },
        {
          type: 'button',
          label: '探测连接与表清单',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '数据库安全查询指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '梳理全部表结构与外键关系',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 database 插件检查连接状态，列出全部表并通过 describe_table 整理核心 ER 关系摘要。',
              },
            },
            {
              type: 'button',
              label: '执行只读脱敏数据分析',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 database 插件的只读 query 工具（自动脱敏敏感字段）统计核心业务表的数据分布。',
              },
            },
          ],
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      return renderDatabasePanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const st = await tools.status({}, ctx);
          let tables = [];
          if (st.connected) {
            const tRes = await tools.list_tables({}, ctx);
            tables = tRes.tables || [];
          }
          nextState.lastProbe = {
            ok: true,
            connected: Boolean(st.connected),
            engine: st.engine || '',
            version: st.version || '',
            tables,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderDatabasePanel({ ...ctx, state: nextState });
          return {
            ...rendered,
            toast: st.connected ? `已连接 ${st.engine}（共 ${tables.length} 张表）` : '尚未配置活跃连接，可在对话中连接本地库或 DATABASE_URL',
          };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderDatabasePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `探测失败：${nextState.lastProbe.error}` };
        }
      }
      return renderDatabasePanel({ ...ctx, state: nextState });
    },
  },
};
