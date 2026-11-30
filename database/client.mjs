import { execFile } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runPostgresWireQuery } from './pg-wire.mjs';
import { sqliteExecute, sqliteQuery } from './sqlite-driver.mjs';

const SENSITIVE_COL_RE =
  /(pass(word|wd|hash)?|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|credential|salt|session[_-]?key|cookie)/i;
const URL_CRED_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g;
const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
const MAX_CELL_CHARS = 2000;

/** 对文本中的凭据打码，避免报错回传密码。 */
export function redactDbText(text) {
  return String(text || '').replace(URL_CRED_RE, '$1***$3');
}

/** 对查询结果行中的敏感列脱敏并截断超长文本单元。 */
export function sanitizeRows(rows) {
  const redactedColumns = new Set();
  const sanitized = (rows || []).map((row) => {
    const out = {};
    for (const [col, val] of Object.entries(row)) {
      if (SENSITIVE_COL_RE.test(col) && val !== null && val !== undefined && val !== '') {
        redactedColumns.add(col);
        out[col] = '***';
        continue;
      }
      if (typeof val === 'string' && val.length > MAX_CELL_CHARS) {
        out[col] = `${val.slice(0, MAX_CELL_CHARS)}...[已截断，总长 ${val.length} 字符]`;
      } else {
        out[col] = val;
      }
    }
    return out;
  });
  return { rows: sanitized, redactedColumns: [...redactedColumns].sort() };
}

/** 对连接串中的密码部分脱敏用于展示或持久化。 */
export function maskDsn(rawDsn) {
  const raw = String(rawDsn || '').trim();
  if (!raw) return '';
  if (raw.startsWith('sqlite:') || !raw.includes('://')) return raw;
  try {
    const u = new URL(raw);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return redactDbText(raw);
  }
}

/** 剥离连接串中的明文密码，确保落盘配置零明文密钥。 */
export function stripDsnPassword(rawDsn) {
  const raw = String(rawDsn || '').trim();
  if (!raw || raw.startsWith('sqlite:') || !raw.includes('://')) return raw;
  try {
    const u = new URL(raw);
    u.password = '';
    return u.toString();
  } catch {
    return raw.replace(URL_CRED_RE, '$1$3');
  }
}

/** 校验表名或 schema 名标识符，防止 SQL 拼接注入。 */
export function validateSqlIdentifier(name, label = '标识符') {
  const value = String(name || '').trim();
  if (!value || !IDENTIFIER_RE.test(value)) {
    throw new Error(`${label}无效：${name}`);
  }
  return value;
}

/** 解析表名（支持 schema.table）。 */
export function parseTableRef(rawTable, defaultSchema = '') {
  const clean = String(rawTable || '').trim();
  const parts = clean.split('.');
  if (parts.length === 1) {
    return {
      schema: defaultSchema ? validateSqlIdentifier(defaultSchema, 'schema') : '',
      table: validateSqlIdentifier(parts[0], '表名'),
    };
  }
  if (parts.length === 2) {
    return {
      schema: validateSqlIdentifier(parts[0], 'schema'),
      table: validateSqlIdentifier(parts[1], '表名'),
    };
  }
  throw new Error(`表名格式无效：${rawTable}`);
}

const SAFE_DB_ENV_NAME_RE =
  /^(?:DATABASE_URL|DB_[A-Z0-9_]+|PG[A-Z0-9_]+|MYSQL_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|REEVE_TEST_DB_[A-Z0-9_]+)$/;
const READONLY_PRAGMA_RE =
  /^PRAGMA\s+(table_info|table_xinfo|index_list|index_info|foreign_key_list|database_list|compile_options)\s*(?:\([^)]*\))?\s*$/i;
const FORBIDDEN_READONLY_SQL_RE =
  /\b(INSERT|UPDATE|DELETE|MERGE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|CALL|DO|PREPARE|EXECUTE|LOCK|SET|ATTACH|DETACH|LOAD_EXTENSION|INTO)\b/i;
const FORBIDDEN_LOCK_CLAUSE_RE = /\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i;
const FORBIDDEN_SIDE_EFFECT_FUNC_RE =
  /\b(?:pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|lo_import|lo_export|lo_unlink|setval|dblink|dblink_exec|load_file)\s*\(/i;

/** 校验数据库插件允许引用的环境变量名，防止任意环境变量泄露。 */
export function assertSafeDbEnvName(name, fieldName = 'dsnEnv') {
  const key = String(name || '').trim();
  if (!key || !SAFE_DB_ENV_NAME_RE.test(key)) {
    throw new Error(
      `${fieldName} 仅允许引用 DATABASE_URL / DB_* / PG* / MYSQL_* / SQLITE_* 数据库专用环境变量`,
    );
  }
  return key;
}

/** 剥离 SQL 字符串字面量与单行注释，并拒绝块注释、# 注释、美元引号及反斜杠引号转义分歧。 */
function stripCommentsAndStrings(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      throw new Error('SQL 语句禁止包含 /* ... */ 块注释');
    }
    if (ch === '#') {
      throw new Error('SQL 语句禁止包含 # 注释');
    }
    if (ch === '$') {
      const rest = sql.slice(i);
      if (/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(rest)) {
        throw new Error('SQL 语句禁止使用 $$...$$ 美元引号');
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let closed = false;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        if ((quote === "'" || quote === '"') && sql[i] === '\\') {
          throw new Error('SQL 字符串禁止使用非标准反斜杠转义 \\');
        }
        i += 1;
      }
      if (!closed) {
        throw new Error('SQL 字符串或标识符引号未闭合');
      }
      out += ' _STR_ ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 严格校验 SQL 为单条只读语句。 */
export function assertReadOnlySql(rawSql) {
  const sql = String(rawSql || '').trim();
  if (!sql) {
    throw new Error('SQL 语句不能为空');
  }
  const normalized = stripCommentsAndStrings(sql).trim();
  const withoutTrailingSemi = normalized.replace(/;\s*$/, '').trim();
  if (!withoutTrailingSemi) {
    throw new Error('SQL 语句不能为空');
  }
  if (withoutTrailingSemi.includes(';')) {
    throw new Error('只读查询一次仅允许执行单条 SQL 语句');
  }

  const headMatch = withoutTrailingSemi.match(/^([a-zA-Z]+)/);
  const verb = headMatch ? headMatch[1].toUpperCase() : '';
  const allowed = new Set(['SELECT', 'WITH', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC', 'PRAGMA']);
  if (!allowed.has(verb)) {
    throw new Error(`只读查询拒绝 ${verb || '未知'} 语句，变更操作请使用 execute 工具`);
  }
  if (verb === 'PRAGMA') {
    if (withoutTrailingSemi.includes('=')) {
      throw new Error('只读查询禁止修改 PRAGMA 设置');
    }
    if (!READONLY_PRAGMA_RE.test(withoutTrailingSemi)) {
      throw new Error('只读查询禁止修改 PRAGMA 设置或执行非白名单 PRAGMA');
    }
  }
  if (verb === 'EXPLAIN' && /\bANALYZE\b/i.test(withoutTrailingSemi)) {
    throw new Error('只读查询禁止执行 EXPLAIN ANALYZE（可能真实执行写操作）');
  }
  if (FORBIDDEN_LOCK_CLAUSE_RE.test(withoutTrailingSemi) || FORBIDDEN_SIDE_EFFECT_FUNC_RE.test(withoutTrailingSemi)) {
    throw new Error('只读查询禁止包含行锁子句或高危系统函数');
  }
  if (FORBIDDEN_READONLY_SQL_RE.test(withoutTrailingSemi)) {
    throw new Error('只读查询禁止包含数据变更语句或写入子句');
  }
  return sql.replace(/;\s*$/, '');
}

/** 校验单条可执行 SQL（禁止多语句批量注入）。 */
export function assertSingleStatementSql(rawSql) {
  const sql = String(rawSql || '').trim();
  if (!sql) {
    throw new Error('SQL 语句不能为空');
  }
  const normalized = stripCommentsAndStrings(sql).trim().replace(/;\s*$/, '');
  if (normalized.includes(';')) {
    throw new Error('每次调用仅允许执行单条 SQL 语句');
  }
  return sql;
}

/** 判断规范化后的目标路径是否严格位于基准目录内部（或与其相同）。 */
function isSubPath(baseReal, targetReal) {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** 同步解析目标路径（即使文件尚未创建，也能检测目标及祖先路径上的悬空/越界符号链接）。 */
function resolveRealPathStrictSync(targetPath) {
  const tail = [];
  let current = path.resolve(targetPath);

  while (true) {
    let st = null;
    try {
      st = lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) {
          return path.resolve(current, ...tail);
        }
        tail.unshift(path.basename(current));
        current = parent;
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      let linkedReal;
      try {
        linkedReal = realpathSync(current);
      } catch {
        throw new Error('出于安全限制，拒绝通过悬空符号链接访问或创建 SQLite 数据库文件');
      }
      return tail.length > 0 ? path.resolve(linkedReal, ...tail) : linkedReal;
    }

    const baseReal = realpathSync(current);
    return tail.length > 0 ? path.resolve(baseReal, ...tail) : baseReal;
  }
}

function resolveSafeSqliteFilePath(filePart, projectRoot, fromEnv = false) {
  if (fromEnv) {
    return path.isAbsolute(filePart)
      ? filePart
      : projectRoot
        ? path.resolve(projectRoot, filePart)
        : path.resolve(filePart);
  }
  if (!projectRoot) {
    if (path.isAbsolute(filePart) || filePart.split(/[\\/]/).includes('..')) {
      throw new Error('出于安全限制，未绑定项目工作区时禁止访问外部 SQLite 文件路径');
    }
    const cwdReal = realpathSync(process.cwd());
    const realTarget = resolveRealPathStrictSync(path.resolve(filePart));
    if (!isSubPath(cwdReal, realTarget) || realTarget === cwdReal) {
      throw new Error('出于安全限制，未绑定项目工作区时禁止访问外部 SQLite 文件路径');
    }
    return realTarget;
  }
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.isAbsolute(filePart) ? path.resolve(filePart) : path.resolve(resolvedRoot, filePart);
  let realRoot = resolvedRoot;
  try {
    realRoot = realpathSync(resolvedRoot);
  } catch {
    // 忽略尚未创建的目录
  }

  let targetLstat = null;
  try {
    targetLstat = lstatSync(resolvedTarget);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
  if (targetLstat?.isDirectory()) {
    throw new Error('SQLite 数据库路径不能指向目录');
  }

  const realTarget = resolveRealPathStrictSync(resolvedTarget);
  if (!isSubPath(realRoot, realTarget) || realTarget === realRoot) {
    throw new Error('出于安全限制，SQLite 数据库文件必须位于当前项目工作区目录内');
  }
  return realTarget;
}

/** 解析数据库连接字符串或 SQLite 文件路径。 */
export function parseDsn(rawDsn, options = {}) {
  const raw = String(rawDsn || '').trim();
  if (!raw) {
    throw new Error('数据库连接串不能为空');
  }
  const projectRoot = options.projectRoot || '';
  const env = options.env || process.env;
  let passwordFromEnv = '';
  if (options.passwordEnv) {
    const safePwdKey = assertSafeDbEnvName(options.passwordEnv, 'passwordEnv');
    passwordFromEnv = env[safePwdKey] || '';
  }

  if (raw === ':memory:' || raw === 'sqlite::memory:') {
    return { engine: 'sqlite', filePath: ':memory:', display: 'sqlite::memory:' };
  }

  if (options.fromEnv && !raw.includes('://')) {
    throw new Error('环境变量中的数据库连接串必须包含协议前缀（postgres:// / mysql:// / sqlite://）');
  }

  if (raw.startsWith('sqlite://')) {
    let filePart = raw.slice('sqlite://'.length);
    if (filePart === ':memory:') {
      return { engine: 'sqlite', filePath: ':memory:', display: 'sqlite::memory:' };
    }
    const resolved = resolveSafeSqliteFilePath(filePart, projectRoot, Boolean(options.fromEnv));
    return { engine: 'sqlite', filePath: resolved, display: `sqlite://${resolved}` };
  }

  if (!raw.includes('://')) {
    const resolved = resolveSafeSqliteFilePath(raw, projectRoot, Boolean(options.fromEnv));
    return { engine: 'sqlite', filePath: resolved, display: `sqlite://${resolved}` };
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(options.fromEnv ? '环境变量中的数据库连接串格式无效' : `无法解析数据库连接串：${redactDbText(raw)}`);
  }

  const proto = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (proto === 'postgres' || proto === 'postgresql') {
    const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
    let ssl = options.ssl ? 'require' : false;
    if (sslMode === 'require' || sslMode === 'verify-full' || sslMode === 'verify-ca') {
      ssl = 'require';
    } else if (sslMode === 'prefer') {
      ssl = 'prefer';
    } else if (sslMode === 'disable') {
      ssl = false;
    }
    return {
      engine: 'postgres',
      host: parsed.hostname || '127.0.0.1',
      port: Number(parsed.port || 5432),
      user: decodeURIComponent(parsed.username || 'postgres'),
      password: decodeURIComponent(parsed.password || '') || passwordFromEnv,
      database: parsed.pathname.replace(/^\//, '') || 'postgres',
      ssl,
      rejectUnauthorized: sslMode === 'verify-full' || sslMode === 'verify-ca',
      display: maskDsn(raw),
      rawSanitized: stripDsnPassword(raw),
    };
  }

  if (proto === 'mysql') {
    return {
      engine: 'mysql',
      host: parsed.hostname || '127.0.0.1',
      port: Number(parsed.port || 3306),
      user: decodeURIComponent(parsed.username || 'root'),
      password: decodeURIComponent(parsed.password || '') || passwordFromEnv,
      database: parsed.pathname.replace(/^\//, '') || '',
      ssl: Boolean(options.ssl || parsed.searchParams.get('ssl') === 'true'),
      display: maskDsn(raw),
      rawSanitized: stripDsnPassword(raw),
    };
  }

  throw new Error(`不支持的数据库协议：${proto}（当前支持 sqlite、postgres、mysql）`);
}

/** 扫描项目目录中常见的 SQLite 文件（最多两层，跳过隐藏目录与 node_modules）。 */
export async function discoverLocalSqliteFiles(projectRoot) {
  if (!projectRoot || !existsSync(projectRoot)) return [];
  const found = [];
  const exts = new Set(['.db', '.sqlite', '.sqlite3']);
  const skipDirs = new Set(['.git', 'node_modules', 'dist', 'build', 'target']);

  async function walk(dir, depth) {
    if (depth > 2 || found.length >= 10) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= 10) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) {
          await walk(full, depth + 1);
        }
      } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
        found.push(path.relative(projectRoot, full));
      }
    }
  }

  await walk(projectRoot, 0);
  found.sort();
  return found;
}

/** 安全校验并解析项目级 .reeve/database.json 路径，拦截符号链接目录与悬空/越界符号链接文件。 */
async function resolveSafeDbConfigPath(projectRoot, { createDir = false } = {}) {
  const rootReal = await realpath(path.resolve(projectRoot));
  const reeveDir = path.join(rootReal, '.reeve');

  let dirStat = null;
  try {
    dirStat = await lstat(reeveDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (dirStat) {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error('安全拦截：.reeve 必须是项目内的常规目录，禁止符号链接');
    }
  } else if (createDir) {
    await mkdir(reeveDir, { recursive: true });
    const createdStat = await lstat(reeveDir);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      throw new Error('安全拦截：.reeve 必须是项目内的常规目录，禁止符号链接');
    }
  } else {
    return {
      exists: false,
      dirPath: reeveDir,
      filePath: path.join(reeveDir, 'database.json'),
    };
  }

  const reeveReal = await realpath(reeveDir);
  if (!isSubPath(rootReal, reeveReal)) {
    throw new Error('安全拦截：.reeve 配置目录越出当前项目工作区');
  }

  const filePath = path.join(reeveReal, 'database.json');
  let fileStat = null;
  try {
    fileStat = await lstat(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (fileStat) {
    if (fileStat.isSymbolicLink()) {
      throw new Error('安全拦截：禁止读写或删除符号链接配置文件 .reeve/database.json');
    }
    if (!fileStat.isFile()) {
      throw new Error('安全拦截：.reeve/database.json 必须是常规文件');
    }
    const fileReal = await realpath(filePath);
    if (!isSubPath(reeveReal, fileReal)) {
      throw new Error('安全拦截：.reeve/database.json 越出当前项目配置目录');
    }
    return { exists: true, dirPath: reeveReal, filePath: fileReal };
  }

  return { exists: false, dirPath: reeveReal, filePath };
}

/** 读取项目级数据库配置文件（.reeve/database.json）。 */
export async function loadProjectDbConfig(projectRoot) {
  if (!projectRoot) return { defaultProfile: 'default', profiles: {} };
  try {
    const { exists, filePath } = await resolveSafeDbConfigPath(projectRoot, { createDir: false });
    if (!exists) {
      return { defaultProfile: 'default', profiles: {} };
    }
    const data = JSON.parse(await readFile(filePath, 'utf8'));
    return {
      defaultProfile: typeof data?.defaultProfile === 'string' ? data.defaultProfile : 'default',
      profiles: data?.profiles && typeof data.profiles === 'object' ? data.profiles : {},
    };
  } catch {
    return { defaultProfile: 'default', profiles: {} };
  }
}

/** 保存项目级非密钥数据库配置到 .reeve/database.json（含符号链接防护与原子落盘）。 */
export async function saveProjectDbProfile(projectRoot, profileName, profileConfig) {
  if (!projectRoot) {
    throw new Error('缺少项目根目录，无法持久化数据库配置');
  }
  const { dirPath, filePath } = await resolveSafeDbConfigPath(projectRoot, { createDir: true });
  const existing = await loadProjectDbConfig(projectRoot);
  existing.defaultProfile = profileName;
  existing.profiles[profileName] = {
    dsn: profileConfig.dsn ? stripDsnPassword(profileConfig.dsn) : undefined,
    dsnEnv: profileConfig.dsnEnv || undefined,
    passwordEnv: profileConfig.passwordEnv || undefined,
    ssl: profileConfig.ssl,
    updatedAt: new Date().toISOString(),
  };

  const payload = JSON.stringify(existing, null, 2) + '\n';
  const tmpPath = path.join(dirPath, `.database.json.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    await writeFile(tmpPath, payload, { encoding: 'utf8', flag: 'wx' });
    // 落盘替换前再次复核目标非符号链接
    await resolveSafeDbConfigPath(projectRoot, { createDir: false });
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return filePath;
}

/** 安全删除项目级数据库配置文件（.reeve/database.json），严禁跟随符号链接删除外部文件。 */
export async function removeProjectDbConfig(projectRoot) {
  if (!projectRoot) return false;
  const { exists, filePath } = await resolveSafeDbConfigPath(projectRoot, { createDir: false });
  if (!exists) return false;
  await unlink(filePath);
  return true;
}

/** 按优先级解析数据库连接目标。 */
export async function resolveDbTarget(options = {}) {
  const {
    profile = '',
    override = null,
    sessionProfiles = new Map(),
    projectRoot = '',
    env = process.env,
  } = options;

  const profileKey = (profile || 'default').trim();

  if (override?.dsnEnv) {
    const envName = assertSafeDbEnvName(override.dsnEnv, 'dsnEnv');
    const envVal = env[envName];
    if (!envVal) throw new Error(`环境变量 ${envName} 未设置或为空`);
    return {
      ...parseDsn(envVal, { projectRoot, env, passwordEnv: override.passwordEnv, ssl: override.ssl, fromEnv: true }),
      profile: profileKey,
      source: `env:${envName}`,
    };
  }
  if (override?.dsn) {
    return {
      ...parseDsn(override.dsn, { projectRoot, env, passwordEnv: override.passwordEnv, ssl: override.ssl }),
      profile: profileKey,
      source: 'argument',
    };
  }

  const sessionCfg = sessionProfiles.get(profileKey) || (!profile ? sessionProfiles.get('default') : null);
  if (sessionCfg) {
    let rawDsn = sessionCfg.dsn;
    let fromEnv = false;
    if (sessionCfg.dsnEnv) {
      const envName = assertSafeDbEnvName(sessionCfg.dsnEnv, 'dsnEnv');
      rawDsn = env[envName];
      fromEnv = true;
      if (!rawDsn) throw new Error(`会话配置的环境变量 ${envName} 不可用`);
    }
    return {
      ...parseDsn(rawDsn, { projectRoot, env, passwordEnv: sessionCfg.passwordEnv, ssl: sessionCfg.ssl, fromEnv }),
      profile: profileKey,
      source: 'session',
    };
  }

  const projectCfg = await loadProjectDbConfig(projectRoot);
  const chosenName = profile || projectCfg.defaultProfile || 'default';
  const saved = projectCfg.profiles[chosenName];
  if (saved) {
    let rawDsn = saved.dsn;
    let fromEnv = false;
    if (saved.dsnEnv) {
      const envName = assertSafeDbEnvName(saved.dsnEnv, 'dsnEnv');
      rawDsn = env[envName];
      fromEnv = true;
      if (!rawDsn) throw new Error(`项目配置的环境变量 ${envName} 未设置`);
    }
    return {
      ...parseDsn(rawDsn, { projectRoot, env, passwordEnv: saved.passwordEnv, ssl: saved.ssl, fromEnv }),
      profile: chosenName,
      source: 'project-config',
    };
  }
  if (profile) {
    throw new Error(`未找到名为「${profile}」的数据库连接配置`);
  }

  if (env.DATABASE_URL && env.DATABASE_URL.trim()) {
    return {
      ...parseDsn(env.DATABASE_URL, { projectRoot, env, fromEnv: true }),
      profile: 'default',
      source: 'env:DATABASE_URL',
    };
  }

  const sqliteFiles = await discoverLocalSqliteFiles(projectRoot);
  if (sqliteFiles.length > 0) {
    return {
      ...parseDsn(sqliteFiles[0], { projectRoot, env }),
      profile: 'default',
      source: 'auto-sqlite',
    };
  }

  return null;
}

function runMysqlCli(conn, sql, timeoutMs = 15_000, options = {}) {
  return new Promise((resolve, reject) => {
    if (
      String(conn.host || '').startsWith('-') ||
      String(conn.user || '').startsWith('-') ||
      String(conn.database || '').startsWith('-')
    ) {
      reject(new Error('MySQL 连接参数格式非法：禁止以 "-" 开头'));
      return;
    }
    const args = [
      '--batch',
      '--raw',
      '--default-character-set=utf8mb4',
      '-h',
      conn.host,
      '-P',
      String(conn.port),
      '-u',
      conn.user,
    ];
    if (conn.database) args.push(conn.database);
    if (conn.ssl) args.push('--ssl-mode=REQUIRED');
    if (options.readOnly) {
      args.push('--init-command=SET SESSION TRANSACTION READ ONLY');
    }
    args.push('-e', sql);

    const childEnv = { ...process.env };
    if (conn.password) childEnv.MYSQL_PWD = conn.password;

    const tryBin = (bin) =>
      execFile(bin, args, { env: childEnv, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT' && bin === 'mysql') {
          tryBin('mariadb');
          return;
        }
        if (err && err.code === 'ENOENT') {
          reject(new Error('连接 MySQL 需要本机安装 mysql 或 mariadb 客户端命令'));
          return;
        }
        if (err) {
          reject(new Error(`MySQL 执行失败：${redactDbText((stderr || err.message || '').trim())}`));
          return;
        }
        const lines = String(stdout || '')
          .replace(/\r?\n$/, '')
          .split(/\r?\n/)
          .filter((line) => line.length > 0);
        if (lines.length === 0) {
          resolve({ columns: [], rows: [], rowCount: 0, truncated: false });
          return;
        }
        const columns = lines[0].split('\t');
        const rows = lines.slice(1).map((line) => {
          const vals = line.split('\t');
          const row = {};
          for (let i = 0; i < columns.length; i += 1) {
            row[columns[i]] = vals[i] === 'NULL' ? null : vals[i];
          }
          return row;
        });
        resolve({ columns, rows, rowCount: rows.length, truncated: false });
      });

    tryBin('mysql');
  });
}

/** 根据目标引擎执行只读查询并做敏感字段脱敏。 */
export async function executeReadQuery(target, sql, maxRows = 50) {
  if (target.engine === 'sqlite') {
    const res = await sqliteQuery(target.filePath, sql, maxRows);
    const clean = sanitizeRows(res.rows);
    return { ...res, rows: clean.rows, redactedColumns: clean.redactedColumns };
  }
  if (target.engine === 'postgres') {
    const res = await runPostgresWireQuery(target, sql, { maxRows, readOnly: true });
    const clean = sanitizeRows(res.rows);
    return { ...res, rows: clean.rows, redactedColumns: clean.redactedColumns };
  }
  if (target.engine === 'mysql') {
    const res = await runMysqlCli(target, sql, 15_000, { readOnly: true });
    const total = res.rows.length;
    const sliced = res.rows.slice(0, maxRows);
    const clean = sanitizeRows(sliced);
    return {
      columns: res.columns,
      rows: clean.rows,
      rowCount: clean.rows.length,
      truncated: total > maxRows,
      redactedColumns: clean.redactedColumns,
    };
  }
  throw new Error(`未知数据库引擎：${target.engine}`);
}

/** 根据目标引擎执行变更 SQL。 */
export async function executeWriteStatement(target, sql) {
  if (target.engine === 'sqlite') {
    return sqliteExecute(target.filePath, sql);
  }
  if (target.engine === 'postgres') {
    const res = await runPostgresWireQuery(target, sql, { maxRows: 50 });
    return {
      commandTag: res.commandTag,
      changes: res.changes,
      rows: sanitizeRows(res.rows).rows,
    };
  }
  if (target.engine === 'mysql') {
    const res = await runMysqlCli(target, sql, 15_000);
    return { rows: sanitizeRows(res.rows).rows, rowCount: res.rowCount };
  }
  throw new Error(`未知数据库引擎：${target.engine}`);
}
