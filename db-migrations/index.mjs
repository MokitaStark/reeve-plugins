import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_MIGRATION_FILE_BYTES = 1024 * 1024;
const MAX_MIGRATION_FILES = 600;
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.reeve',
  'dist',
  'build',
  'vendor',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  'coverage',
  '.next',
]);

const KNOWN_MIGRATION_SUBDIRS = [
  'prisma/migrations',
  'drizzle',
  'migrations',
  'db/migrations',
  'db/migration',
  'sql/migrations',
  'alembic/versions',
  'migrations/versions',
  'src/migrations',
  'src/db/migrations',
  'src/main/resources/db/migration',
  'database/migrations',
];

let pluginContext = null;
const auditSnapshotCache = new Map();

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function toPosixPath(p) {
  return String(p || '').split(path.sep).join('/');
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

export function resolveInsideWorkspace(rootPath, subPath = '.') {
  if (!rootPath || !String(rootPath).trim()) {
    throw new Error('缺少项目工作区路径 context.project.rootPath');
  }
  const rawSub = String(subPath || '.').trim();
  if (rawSub.includes('\0') || String(rootPath).includes('\0')) {
    throw new Error('路径包含非法空字节');
  }
  const base = path.resolve(String(rootPath));
  const resolved = path.resolve(base, rawSub);
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  const realRoot = existsSync(base) ? realpathSync(base) : base;

  const segments = toPosixPath(rel).split('/').filter((s) => s && s !== '.');
  let cur = base;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') throw new Error(`路径不存在：${toPosixPath(rel)}`);
      throw err;
    }
    if (st.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = realpathSync(cur);
      } catch {
        throw new Error('不允许通过符号链接访问项目工作区之外的路径');
      }
      const relReal = path.relative(realRoot, realTarget);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        throw new Error('不允许通过符号链接访问项目工作区之外的路径');
      }
    }
  }
  const finalReal = realpathSync(resolved);
  const finalRel = path.relative(realRoot, finalReal);
  if (finalRel.startsWith('..') || path.isAbsolute(finalRel)) {
    throw new Error('不允许通过符号链接访问项目工作区之外的路径');
  }
  return { base, resolved: finalReal, relative: toPosixPath(rel || '.') };
}

function detectFrameworkForFile(relPath, content) {
  const norm = toPosixPath(relPath);
  const lower = norm.toLowerCase();
  const base = path.posix.basename(norm);

  if (lower.includes('prisma/migrations/') && base.toLowerCase() === 'migration.sql') {
    return 'prisma';
  }
  if ((lower.startsWith('drizzle/') || lower.includes('/drizzle/')) && lower.endsWith('.sql')) {
    return 'drizzle';
  }
  if (lower.endsWith('.sql') && /--\s*\+goose\s+(?:Up|Down)/i.test(content)) {
    return 'goose';
  }
  if (lower.endsWith('.sql') && /^[VUR]\d+(?:[._]\d+)*__.+\.sql$/i.test(base)) {
    return 'flyway';
  }
  if (lower.endsWith('.py') && (lower.includes('versions/') || /\bdef\s+upgrade\s*\(/.test(content))) {
    return 'alembic';
  }
  if (/\.(?:ts|js|mjs|cjs)$/.test(lower)) {
    if (/\bMigrationInterface\b/.test(content) || /\basync\s+up\s*\(\s*queryRunner\b/.test(content)) {
      return 'typeorm';
    }
    if (/\b(?:exports\.up|export\s+(?:async\s+)?function\s+up)\b/.test(content)) {
      return 'knex';
    }
  }
  if (lower.endsWith('.sql')) return 'sql';
  return null;
}

function extractVersionAndDirection(relPath, framework, content) {
  const norm = toPosixPath(relPath);
  const base = path.posix.basename(norm);
  const parent = path.posix.basename(path.posix.dirname(norm));

  if (framework === 'prisma') {
    const m = parent.match(/^(\d{8,14})_(.+)$/);
    return { version: m ? m[1] : parent, name: m ? m[2] : parent, direction: 'up', style: 'timestamp' };
  }
  if (framework === 'flyway') {
    const m = base.match(/^([VUR])(\d+(?:[._]\d+)*)__(.+)\.sql$/i);
    if (m) {
      const kind = m[1].toUpperCase();
      return {
        version: m[2],
        name: m[3],
        direction: kind === 'U' ? 'down' : kind === 'R' ? 'repeatable' : 'up',
        style: 'flyway',
      };
    }
  }
  if (framework === 'alembic') {
    const rev = content.match(/^\s*revision(?:\s*:\s*[^=]+)?\s*=\s*['"]([^'"]+)['"]/m)?.[1] || '';
    const downRev =
      content.match(/^\s*down_revision(?:\s*:\s*[^=]+)?\s*=\s*(?:['"]([^'"]+)['"]|(None))/m)?.[1] || null;
    return {
      version: rev || base.replace(/\.py$/, ''),
      downRevision: downRev,
      name: base.replace(/\.py$/, ''),
      direction: 'both',
      style: 'alembic-dag',
    };
  }
  if (/\.down\.sql$/i.test(base)) {
    const stem = base.replace(/\.down\.sql$/i, '');
    const vm = stem.match(/^(\d+)[_-]?(.*)$/);
    return {
      version: vm ? vm[1] : stem,
      name: vm ? vm[2] || stem : stem,
      direction: 'down',
      style: vm && vm[1].length >= 12 ? 'timestamp' : 'sequential',
    };
  }
  if (/\.up\.sql$/i.test(base)) {
    const stem = base.replace(/\.up\.sql$/i, '');
    const vm = stem.match(/^(\d+)[_-]?(.*)$/);
    return {
      version: vm ? vm[1] : stem,
      name: vm ? vm[2] || stem : stem,
      direction: 'up',
      style: vm && vm[1].length >= 12 ? 'timestamp' : 'sequential',
    };
  }

  const stem = base.replace(/\.[^.]+$/, '');
  const vm = stem.match(/^(\d+)[_-]?(.*)$/);
  const dir =
    framework === 'goose' || framework === 'typeorm' || framework === 'knex' ? 'both' : 'up';
  return {
    version: vm ? vm[1] : '',
    name: vm ? vm[2] || stem : stem,
    direction: dir,
    style: vm ? (vm[1].length >= 12 ? 'timestamp' : 'sequential') : 'unversioned',
  };
}

function isCandidateMigrationPath(relPath) {
  const lower = toPosixPath(relPath).toLowerCase();
  const base = path.posix.basename(lower);
  if (base === 'migration_lock.toml' || base === '_journal.json' || base === 'env.py') return false;
  if (/\.(?:test|spec)\.[a-z]+$/.test(base) || base.startsWith('test_')) return false;
  if (lower.endsWith('.sql')) {
    return (
      lower.includes('migration') ||
      lower.includes('drizzle/') ||
      lower.startsWith('drizzle/') ||
      /^[vur]\d+__.+\.sql$/.test(base) ||
      /^\d+[_-].+\.sql$/.test(base)
    );
  }
  if (lower.endsWith('.py')) {
    return lower.includes('alembic/versions/') || lower.includes('migrations/versions/');
  }
  if (/\.(?:ts|js|mjs|cjs)$/.test(lower)) {
    return lower.includes('migrations/') || lower.startsWith('migrations/');
  }
  return false;
}

async function collectMigrations(rootPath, subDir = '.') {
  const target = resolveInsideWorkspace(rootPath, subDir);
  const explicitSubDir = Boolean(subDir && subDir !== '.');
  const foundFiles = [];

  const st = await stat(target.resolved);
  if (st.isFile()) {
    foundFiles.push(target.resolved);
  } else {
    async function walk(dir) {
      if (foundFiles.length >= MAX_MIGRATION_FILES) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (foundFiles.length >= MAX_MIGRATION_FILES) break;
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (IGNORED_DIRS.has(e.name)) continue;
          await walk(full);
        } else if (e.isFile()) {
          const rel = toPosixPath(path.relative(target.base, full));
          if (explicitSubDir) {
            const ext = path.extname(e.name).toLowerCase();
            if (['.sql', '.py', '.ts', '.js', '.mjs', '.cjs'].includes(ext) && e.name !== 'env.py') {
              foundFiles.push(full);
            }
          } else if (isCandidateMigrationPath(rel)) {
            foundFiles.push(full);
          }
        }
      }
    }
    await walk(target.resolved);
  }

  const migrations = [];
  const directories = new Set();
  const frameworks = new Set();

  for (const full of foundFiles) {
    const fst = await stat(full);
    if (!fst.isFile() || fst.size > MAX_MIGRATION_FILE_BYTES) continue;
    const rel = toPosixPath(path.relative(target.base, full));
    const content = await readFile(full, 'utf8');
    const framework = detectFrameworkForFile(rel, content);
    if (!framework) continue;

    const meta = extractVersionAndDirection(rel, framework, content);
    const groupDir =
      framework === 'prisma'
        ? toPosixPath(path.posix.dirname(path.posix.dirname(rel)))
        : toPosixPath(path.posix.dirname(rel));
    directories.add(groupDir);
    frameworks.add(framework);

    migrations.push({
      file: rel,
      directory: groupDir,
      framework,
      content,
      ...meta,
    });
  }

  migrations.sort((a, b) => a.file.localeCompare(b.file));
  return {
    scopePath: target.relative,
    directories: [...directories].sort(),
    frameworks: [...frameworks].sort(),
    migrations,
  };
}

// =========================
// SQL 注释清洗与高危 DDL/DML 规则引擎
// =========================

function stripSqlCommentsPreserveLines(sql) {
  const text = String(sql || '');
  let out = '';
  let i = 0;
  let quote = '';

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (quote) {
      out += ch;
      if (ch === quote && text[i + 1] === quote) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function extractForwardSqlSection(content, framework) {
  if (framework === 'goose') {
    const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let inDown = false;
    for (const line of lines) {
      if (/^--\s*\+goose\s+Down\b/i.test(line)) {
        inDown = true;
        out.push('');
        continue;
      }
      if (/^--\s*\+goose\s+Up\b/i.test(line)) {
        inDown = false;
        out.push('');
        continue;
      }
      out.push(inDown ? '' : line);
    }
    return out.join('\n');
  }
  return String(content || '');
}

function splitSqlStatementsWithLine(cleanedSql) {
  const stmts = [];
  let cur = '';
  let startLine = 1;
  let line = 1;
  let quote = '';
  let hasContent = false;

  for (let i = 0; i < cleanedSql.length; i += 1) {
    const ch = cleanedSql[i];
    if (ch === '\n') line += 1;

    if (!hasContent && !/\s/.test(ch) && ch !== ';') {
      hasContent = true;
      startLine = line;
    }

    if (quote) {
      cur += ch;
      if (ch === quote && cleanedSql[i + 1] === quote) {
        cur += cleanedSql[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }

    if (ch === '\'' || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }

    if (ch === ';') {
      if (cur.trim()) stmts.push({ line: startLine, sql: cur.trim() });
      cur = '';
      hasContent = false;
      continue;
    }

    cur += ch;
  }
  if (cur.trim()) stmts.push({ line: startLine, sql: cur.trim() });
  return stmts;
}

const ALLOWED_DIALECTS = new Set(['auto', 'postgres', 'mysql', 'sqlite']);

function isPlainConfigObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

/** 合并 ctx.config / activate(ctx.config) 与默认数据库迁移审计配置。 */
export function resolvePluginConfig(ctx) {
  const baseCfg = isPlainConfigObject(pluginContext?.config) ? pluginContext.config : {};
  const callCfg = isPlainConfigObject(ctx?.config) ? ctx.config : {};
  const raw = { ...baseCfg, ...callCfg };
  const candidateDialect = typeof raw.defaultDialect === 'string' ? raw.defaultDialect.trim().toLowerCase() : 'auto';
  return {
    defaultDialect: ALLOWED_DIALECTS.has(candidateDialect) ? candidateDialect : 'auto',
    strictLockChecks: typeof raw.strictLockChecks === 'boolean' ? raw.strictLockChecks : true,
  };
}

export function auditSqlText(sqlText, fileLabel, framework = 'sql', options = {}) {
  const dialect = ALLOWED_DIALECTS.has(options.dialect) ? options.dialect : 'auto';
  const strictLockChecks = options.strictLockChecks !== false;
  const indexLockSeverity = strictLockChecks ? 'high' : 'medium';
  const forward = extractForwardSqlSection(sqlText, framework);
  const cleaned = stripSqlCommentsPreserveLines(forward);
  const statements = splitSqlStatementsWithLine(cleaned);
  const findings = [];

  for (const { line, sql } of statements) {
    const compact = sql.replace(/\s+/g, ' ').trim();
    const preview = compact.length > 120 ? `${compact.slice(0, 117)}...` : compact;

    // 1. DROP TABLE
    if (/\bDROP\s+TABLE\b/i.test(compact)) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'drop-table',
        severity: 'critical',
        message: '检测到 DROP TABLE 破坏性语句，可能导致不可逆数据丢失及灰度旧实例报错',
        advice: '先确认业务已下线并做好备份，建议采用「先停写观察 → 再清理表」的分阶段发布。',
        snippet: preview,
      });
    }

    // 2. DROP COLUMN
    if (/\bALTER\s+TABLE\b[\s\S]*\bDROP\s+(?:COLUMN\s+)?(?!CONSTRAINT\b|INDEX\b|PRIMARY\b|FOREIGN\b|KEY\b|CHECK\b)/i.test(compact)) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'drop-column',
        severity: 'critical',
        message: '检测到 ALTER TABLE ... DROP COLUMN，滚动发布期间旧版本应用查询该列会直接失败',
        advice: '遵循 Expand-Contract 模式：先发版移除代码对该列的读写，确认全部实例升级后再在下一版本删列。',
        snippet: preview,
      });
    }

    // 3. TRUNCATE
    if (/\bTRUNCATE\s+(?:TABLE\s+)?[A-Za-z0-9_."`]+/i.test(compact)) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'truncate-table',
        severity: 'critical',
        message: '检测到 TRUNCATE 清表操作，会获取独占表锁并立即清空全部数据',
        advice: '避免在生产迁移脚本中执行 TRUNCATE；确需清理请走受控分批归档脚本。',
        snippet: preview,
      });
    }

    // 4. CREATE/DROP INDEX 锁表检查（SQLite 跳过；MySQL 识别 ALGORITHM=INPLACE / LOCK=NONE 在线 DDL；PG/auto 识别 CONCURRENTLY）
    const hasMysqlOnlineDdl = /\bLOCK\s*=\s*NONE\b/i.test(compact) || /\bALGORITHM\s*=\s*INPLACE\b/i.test(compact);
    const hasPgConcurrently = /\bCONCURRENTLY\b/i.test(compact);
    if (
      dialect !== 'sqlite' &&
      /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(compact) &&
      !/\bCREATE\s+TABLE\b/i.test(compact) &&
      (dialect === 'mysql' ? !hasMysqlOnlineDdl : !hasPgConcurrently)
    ) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'create-index-without-concurrently',
        severity: indexLockSeverity,
        message:
          dialect === 'mysql'
            ? 'MySQL CREATE INDEX 未声明 ALGORITHM=INPLACE 或 LOCK=NONE，大表建索引可能阻塞写入'
            : 'CREATE INDEX 未声明 CONCURRENTLY，在大表上会阻塞写入事务导致线上超时',
        advice:
          dialect === 'mysql'
            ? 'MySQL 建议显式指定 ALGORITHM=INPLACE, LOCK=NONE（或使用 pt-online-schema-change / gh-ost）。'
            : 'PostgreSQL 建议使用 CREATE INDEX CONCURRENTLY（并在非事务块执行）；MySQL 建议显式指定 ALGORITHM=INPLACE, LOCK=NONE。',
        snippet: preview,
      });
    }
    if (
      dialect !== 'sqlite' &&
      /\bDROP\s+INDEX\b/i.test(compact) &&
      (dialect === 'mysql' ? !hasMysqlOnlineDdl : !hasPgConcurrently)
    ) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'drop-index-without-concurrently',
        severity: indexLockSeverity,
        message:
          dialect === 'mysql'
            ? 'MySQL DROP INDEX 未声明 ALGORITHM=INPLACE 或 LOCK=NONE，大表删索引可能短暂阻塞读写'
            : 'DROP INDEX 未声明 CONCURRENTLY，大表删索引可能短暂阻塞读写',
        advice:
          dialect === 'mysql'
            ? 'MySQL 建议显式声明 ALGORITHM=INPLACE, LOCK=NONE 或在低峰窗口执行删除索引。'
            : 'PostgreSQL 建议使用 DROP INDEX CONCURRENTLY IF EXISTS。',
        snippet: preview,
      });
    }

    // 5. ADD COLUMN ... NOT NULL 缺少 DEFAULT
    if (
      /\bALTER\s+TABLE\b[\s\S]*\bADD\s+(?:COLUMN\s+)?(?!(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|INDEX)\b)[\s\S]*\bNOT\s+NULL\b/i.test(
        compact,
      ) &&
      !/\bDEFAULT\b/i.test(compact)
    ) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'add-not-null-without-default',
        severity: 'high',
        message: 'ADD COLUMN ... NOT NULL 未提供 DEFAULT 默认值，非空表执行会直接失败或触发全表重写锁表',
        advice: '先以可空列新增并回填历史数据，或显式提供安全 DEFAULT 值后再加 NOT NULL 约束。',
        snippet: preview,
      });
    }

    // 6. ALTER COLUMN TYPE / MODIFY COLUMN
    if (
      /\bALTER\s+TABLE\b[\s\S]*(?:\bALTER\s+(?:COLUMN\s+)?[^\s;]+\s+(?:SET\s+DATA\s+)?TYPE\b|\bMODIFY\s+(?:COLUMN\s+)?)/i.test(
        compact,
      )
    ) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'alter-column-type',
        severity: 'high',
        message: '修改列数据类型（ALTER COLUMN TYPE / MODIFY COLUMN）通常触发全表重写与长时间独占锁',
        advice: '大表变更列类型建议改为「新增新列 → 双写并异步回填 → 切换读 → 删除旧列」。',
        snippet: preview,
      });
    }

    // 7. RENAME TABLE / COLUMN
    if (/\bALTER\s+TABLE\b[\s\S]*\bRENAME\s+(?:TO|COLUMN)\b/i.test(compact) || /\bRENAME\s+TABLE\b/i.test(compact)) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'rename-table-or-column',
        severity: 'high',
        message: '重命名表或列会在滚动发布窗口破坏尚未切换的旧实例 SQL 查询',
        advice: '改用新增目标列/视图并双写过渡，避免原子重命名引发服务中断。',
        snippet: preview,
      });
    }

    // 8. 无 WHERE 条件的 UPDATE / DELETE
    if (/^UPDATE\s+[\s\S]*\bSET\b/i.test(compact) && !/\bWHERE\b/i.test(compact)) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'update-without-where',
        severity: 'critical',
        message: '检测到缺少 WHERE 条件的全表 UPDATE 语句，存在大面积误改与长事务锁表风险',
        advice: '补充精确 WHERE 范围条件，大表回填应采用分批主键区间更新。',
        snippet: preview,
      });
    }
    if (/^DELETE\s+FROM\b/i.test(compact) && !/\bWHERE\b/i.test(compact)) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'delete-without-where',
        severity: 'critical',
        message: '检测到缺少 WHERE 条件的全表 DELETE 语句，会清空整张表数据',
        advice: '补充精确 WHERE 过滤条件并先在只读环境核对影响行数。',
        snippet: preview,
      });
    }

    // 9. ADD CONSTRAINT FOREIGN KEY / CHECK 缺少 NOT VALID
    if (
      /\bALTER\s+TABLE\b[\s\S]*\bADD\s+(?:CONSTRAINT\s+[^\s]+\s+)?(?:FOREIGN\s+KEY|CHECK)\b/i.test(compact) &&
      !/\bNOT\s+VALID\b/i.test(compact)
    ) {
      findings.push({
        file: fileLabel,
        line,
        rule: 'add-constraint-without-not-valid',
        severity: 'medium',
        message: '新增外键或 CHECK 约束未加 NOT VALID，全表校验期间会持有较重锁',
        advice: 'PostgreSQL 建议先 ADD CONSTRAINT ... NOT VALID，再单独执行 VALIDATE CONSTRAINT。',
        snippet: preview,
      });
    }
  }

  return findings;
}

function auditOrmMigrationCode(mig, options = {}) {
  const dialect = ALLOWED_DIALECTS.has(options.dialect) ? options.dialect : 'auto';
  const strictLockChecks = options.strictLockChecks !== false;
  const indexLockSeverity = strictLockChecks ? 'high' : 'medium';
  const findings = [];
  const lines = String(mig.content || '').replace(/\r\n/g, '\n').split('\n');

  // 仅审计 upgrade / up 方法体，跳过 downgrade / down
  let inDownSection = false;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];
    const trimmed = line.trim();

    if (mig.framework === 'alembic') {
      if (/^def\s+downgrade\s*\(/.test(trimmed)) {
        inDownSection = true;
        continue;
      }
      if (/^def\s+upgrade\s*\(/.test(trimmed)) {
        inDownSection = false;
        continue;
      }
    } else if (mig.framework === 'typeorm' || mig.framework === 'knex') {
      if (/^(?:public\s+)?(?:async\s+)?down\s*\(|^exports\.down\b|^export\s+(?:async\s+)?function\s+down\b/.test(trimmed)) {
        inDownSection = true;
        continue;
      }
      if (/^(?:public\s+)?(?:async\s+)?up\s*\(|^exports\.up\b|^export\s+(?:async\s+)?function\s+up\b/.test(trimmed)) {
        inDownSection = false;
        continue;
      }
    }
    if (inDownSection) continue;

    if (mig.framework === 'alembic') {
      if (/\bop\.drop_table\s*\(/.test(trimmed)) {
        findings.push({
          file: mig.file,
          line: lineNo,
          rule: 'drop-table',
          severity: 'critical',
          message: 'Alembic upgrade() 中检测到 op.drop_table 破坏性删表操作',
          advice: '确认无旧实例读写并提前备份后再分阶段删表。',
          snippet: trimmed.slice(0, 120),
        });
      }
      if (/\bop\.drop_column\s*\(/.test(trimmed)) {
        findings.push({
          file: mig.file,
          line: lineNo,
          rule: 'drop-column',
          severity: 'critical',
          message: 'Alembic upgrade() 中检测到 op.drop_column 删列操作',
          advice: '先移除 ORM 模型字段并发布代码，再在后续版本执行删列。',
          snippet: trimmed.slice(0, 120),
        });
      }
      if (
        dialect !== 'sqlite' &&
        dialect !== 'mysql' &&
        /\bop\.create_index\s*\(/.test(trimmed) &&
        !/postgresql_concurrently\s*=\s*True/.test(trimmed)
      ) {
        findings.push({
          file: mig.file,
          line: lineNo,
          rule: 'create-index-without-concurrently',
          severity: indexLockSeverity,
          message: 'Alembic op.create_index 未设置 postgresql_concurrently=True',
          advice: '在大表创建索引建议在 autocommit_block 中传入 postgresql_concurrently=True。',
          snippet: trimmed.slice(0, 120),
        });
      }
      if (/\bop\.alter_column\s*\(/.test(trimmed) && /\btype_\s*=/.test(trimmed)) {
        findings.push({
          file: mig.file,
          line: lineNo,
          rule: 'alter-column-type',
          severity: 'high',
          message: 'Alembic op.alter_column 修改了列类型（type_=），可能锁表重写',
          advice: '大表改列类型请评估 Expand-Contract 双写方案。',
          snippet: trimmed.slice(0, 120),
        });
      }
    }

    // 兼容 TypeORM queryRunner.query(`...`) / Knex knex.raw(`...`) 中的内联 SQL
    const rawSqlMatch = line.match(/(?:query|raw|execute)\s*\(\s*(['"`])([\s\S]+?)\1/);
    if (rawSqlMatch) {
      const innerFindings = auditSqlText(rawSqlMatch[2], mig.file, 'sql', options).map((f) => ({
        ...f,
        line: lineNo,
      }));
      findings.push(...innerFindings);
    }
  }

  return findings;
}

function runSequenceCheck(bundle) {
  const issues = [];
  const byDir = new Map();
  for (const m of bundle.migrations) {
    if (!byDir.has(m.directory)) byDir.set(m.directory, []);
    byDir.get(m.directory).push(m);
  }

  for (const [dir, list] of byDir.entries()) {
    // 1. Alembic DAG 检查
    const alembicMigs = list.filter((m) => m.framework === 'alembic');
    if (alembicMigs.length > 0) {
      const revMap = new Map();
      const referencedAsParent = new Set();
      for (const m of alembicMigs) {
        if (revMap.has(m.version)) {
          issues.push({
            directory: dir,
            severity: 'critical',
            code: 'duplicate-revision',
            files: [revMap.get(m.version), m.file],
            message: `Alembic 存在重复 revision "${m.version}"`,
          });
        } else {
          revMap.set(m.version, m.file);
        }
        if (m.downRevision) referencedAsParent.add(m.downRevision);
      }
      const heads = [];
      for (const m of alembicMigs) {
        if (m.downRevision && !revMap.has(m.downRevision)) {
          issues.push({
            directory: dir,
            severity: 'critical',
            code: 'broken-down-revision',
            files: [m.file],
            message: `Alembic 迁移 "${m.version}" 指向不存在的 down_revision "${m.downRevision}"`,
          });
        }
        if (!referencedAsParent.has(m.version)) heads.push(m.file);
      }
      if (heads.length > 1) {
        issues.push({
          directory: dir,
          severity: 'high',
          code: 'multiple-alembic-heads',
          files: heads,
          message: `检测到 ${heads.length} 个并行的 Alembic head 分叉，需要执行 alembic merge 合并版本链`,
        });
      }
      continue;
    }

    // 2. 版本号重复、格式混用与缺号检查（仅针对正向 up/both 迁移）
    const forwardList = list.filter((m) => m.direction === 'up' || m.direction === 'both');
    const seenVersions = new Map();
    const styles = new Set();

    for (const m of forwardList) {
      if (m.style && m.style !== 'unversioned') styles.add(m.style);
      if (!m.version) {
        issues.push({
          directory: dir,
          severity: 'warning',
          code: 'unversioned-migration',
          files: [m.file],
          message: `迁移文件 ${m.file} 缺少可排序的版本号或时间戳前缀`,
        });
        continue;
      }
      const normVer = /^\d+$/.test(m.version) ? String(BigInt(m.version)) : m.version;
      if (seenVersions.has(normVer)) {
        issues.push({
          directory: dir,
          severity: 'critical',
          code: 'duplicate-version',
          files: [seenVersions.get(normVer), m.file],
          message: `目录 ${dir} 中版本号 "${m.version}" 发生冲突重复`,
        });
      } else {
        seenVersions.set(normVer, m.file);
      }
    }

    if (styles.size > 1) {
      issues.push({
        directory: dir,
        severity: 'medium',
        code: 'mixed-version-styles',
        files: forwardList.map((m) => m.file).slice(0, 6),
        message: `目录 ${dir} 混用了多种版本号命名风格（${[...styles].join(' / ')}），易导致字典序乱序执行`,
      });
    }
  }

  return {
    ok: true,
    scopePath: bundle.scopePath,
    healthy: issues.filter((i) => i.severity === 'critical' || i.severity === 'high').length === 0,
    totalMigrations: bundle.migrations.length,
    issueCount: issues.length,
    issues,
  };
}

function hasSubstantialDownImplementation(mig, allFilesSet) {
  if (mig.framework === 'goose') {
    const m = mig.content.match(/--\s*\+goose\s+Down\b([\s\S]*)$/i);
    if (!m) return false;
    const cleaned = stripSqlCommentsPreserveLines(m[1]).trim();
    return cleaned.length > 0;
  }
  if (mig.framework === 'flyway') {
    const base = path.posix.basename(mig.file);
    const undoBase = base.replace(/^V/i, 'U');
    const undoPath = toPosixPath(path.posix.join(path.posix.dirname(mig.file), undoBase));
    return allFilesSet.has(undoPath);
  }
  if (mig.framework === 'alembic') {
    const m = mig.content.match(/def\s+downgrade\s*\([^)]*\)\s*(?:->[^:]+)?\s*:\s*([\s\S]*)$/);
    if (!m) return false;
    const bodyLines = m[1]
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l !== 'pass' && !/^"""/.test(l) && !/^'''/.test(l));
    return bodyLines.length > 0;
  }
  if (mig.framework === 'typeorm' || mig.framework === 'knex') {
    const m = mig.content.match(/(?:down\s*\([^)]*\)[^{]*\{)([\s\S]*?)\}/);
    if (!m) return false;
    const body = m[1].replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
    return body.length > 0;
  }
  if (/\.up\.sql$/i.test(mig.file)) {
    const downPath = mig.file.replace(/\.up\.sql$/i, '.down.sql');
    return allFilesSet.has(downPath);
  }
  return false;
}

function runRollbackCoverageCheck(bundle) {
  const allFilesSet = new Set(bundle.migrations.map((m) => m.file));
  const forwardMigs = bundle.migrations.filter((m) => m.direction === 'up' || m.direction === 'both');

  let covered = 0;
  const missingRollbacks = [];

  for (const mig of forwardMigs) {
    const hasRollback = hasSubstantialDownImplementation(mig, allFilesSet);
    if (hasRollback) {
      covered += 1;
    } else {
      missingRollbacks.push({
        file: mig.file,
        framework: mig.framework,
        version: mig.version || null,
        note:
          mig.framework === 'prisma' || mig.framework === 'drizzle'
            ? `${mig.framework} 默认采用前向演进模型，若包含破坏性 DDL 建议准备补偿回退脚本`
            : '未检测到对应的有效回滚脚本或非空 down/downgrade 实现',
      });
    }
  }

  const totalForward = forwardMigs.length;
  const rollbackCoveragePct = totalForward > 0 ? Math.round((covered / totalForward) * 100) : 100;

  return {
    ok: true,
    scopePath: bundle.scopePath,
    summary: {
      totalForwardMigrations: totalForward,
      withRollbackCount: covered,
      missingRollbackCount: missingRollbacks.length,
      rollbackCoveragePct,
    },
    missingRollbacks: missingRollbacks.slice(0, 120),
  };
}

function quickDetectMigrationDirs(rootPath) {
  if (!rootPath || !existsSync(rootPath)) return [];
  const hits = [];
  for (const rel of KNOWN_MIGRATION_SUBDIRS) {
    const full = path.join(rootPath, rel);
    try {
      if (lstatSync(full).isDirectory()) hits.push(rel);
    } catch {
      // 忽略
    }
  }
  return hits;
}

function buildPanelView(detectedDirs, snapshot, state = {}) {
  const cached = snapshot || state.lastSnapshot || null;
  const riskTotal = cached ? cached.criticalCount + cached.highCount + cached.seqIssueCount : 0;
  const badgeText = cached
    ? riskTotal === 0
      ? '安全通过'
      : `${riskTotal} 项高危`
    : detectedDirs.length > 0
      ? `${detectedDirs.length} 个迁移目录`
      : '待审计';
  const badgeTone = cached ? (cached.criticalCount > 0 ? 'danger' : riskTotal > 0 ? 'warning' : 'success') : 'accent';

  return {
    badgeText,
    state: { ...state, ...(cached ? { lastSnapshot: cached } : {}) },
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: detectedDirs[0] || '数据库迁移安全守卫', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '迁移数 / 高危 DDL',
              value: cached ? `${cached.migrationCount} / ${cached.criticalCount + cached.highCount}` : '- / -',
              meta: cached?.frameworks?.length ? cached.frameworks.join(' · ') : '支持 8 类主流迁移框架',
              tone: cached && cached.criticalCount > 0 ? 'danger' : 'accent',
            },
            {
              type: 'stat',
              grow: 1,
              label: '回滚覆盖 / 序号冲突',
              value: cached ? `${cached.rollbackCoveragePct}% / ${cached.seqIssueCount}` : '- / -',
              meta: cached ? `审计于 ${cached.scannedAt}` : '100% 纯本地只读',
              tone: cached && cached.seqIssueCount > 0 ? 'warning' : 'success',
            },
          ],
        },
        {
          type: 'button',
          label: '立即执行迁移安全全检',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'run_full_audit' },
        },
        {
          type: 'card',
          title: 'AI 零停机改造协同',
          subtitle: '一键填入上线前审计指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '审查高危锁表 DDL 并给改造方案',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_db_migrations__audit_ddl_safety 检查当前项目的数据库迁移脚本，对所有 critical/high 级锁表或破坏性操作给出零停机改写方案。',
              },
            },
          ],
        },
      ],
    },
  };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
  auditSnapshotCache.clear();
}

export const tools = {
  async discover_migrations(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const bundle = await collectMigrations(rootPath, args.subDir || '.');
    return {
      ok: true,
      scopePath: bundle.scopePath,
      frameworks: bundle.frameworks,
      directories: bundle.directories,
      migrationCount: bundle.migrations.length,
      migrations: bundle.migrations.slice(0, 200).map((m) => ({
        file: m.file,
        directory: m.directory,
        framework: m.framework,
        version: m.version || null,
        direction: m.direction,
      })),
    };
  },

  async audit_ddl_safety(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const includeDownFiles = Boolean(args.includeDownFiles);
    const maxFindings = clampInt(args.maxFindings, 150, 1, 500);
    const bundle = await collectMigrations(rootPath, args.subDir || '.');
    const auditOpts = {
      dialect: cfg.defaultDialect,
      strictLockChecks: cfg.strictLockChecks,
    };

    const findings = [];
    let auditedCount = 0;

    for (const mig of bundle.migrations) {
      if (findings.length >= maxFindings) break;
      if (!includeDownFiles && mig.direction === 'down') continue;
      auditedCount += 1;

      const fileFindings =
        mig.file.toLowerCase().endsWith('.sql')
          ? auditSqlText(mig.content, mig.file, mig.framework, auditOpts)
          : auditOrmMigrationCode(mig, auditOpts);
      for (const f of fileFindings) {
        if (findings.length >= maxFindings) break;
        findings.push(f);
      }
    }

    const bySeverity = { critical: 0, high: 0, medium: 0 };
    for (const f of findings) {
      bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
    }

    return {
      ok: true,
      scopePath: bundle.scopePath,
      dialect: cfg.defaultDialect,
      strictLockChecks: cfg.strictLockChecks,
      frameworks: bundle.frameworks,
      auditedMigrations: auditedCount,
      safe: bySeverity.critical === 0 && bySeverity.high === 0,
      totalFindings: findings.length,
      truncated: findings.length >= maxFindings,
      bySeverity,
      findings,
    };
  },

  async check_migration_sequence(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const bundle = await collectMigrations(rootPath, args.subDir || '.');
    return runSequenceCheck(bundle);
  },

  async check_rollback_coverage(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const bundle = await collectMigrations(rootPath, args.subDir || '.');
    return runRollbackCoverageCheck(bundle);
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      const dirs = quickDetectMigrationDirs(rootPath);
      const snap = auditSnapshotCache.get(rootPath) || null;
      return buildPanelView(dirs, snap, ctx.state || {});
    },

    async action(handler, _payload = {}, ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      if (handler === 'run_full_audit') {
        const bundle = await collectMigrations(rootPath, '.');
        const ddlRes = await tools.audit_ddl_safety({}, ctx);
        const seqRes = runSequenceCheck(bundle);
        const rbRes = runRollbackCoverageCheck(bundle);
        const snap = {
          scannedAt: new Date().toISOString().slice(11, 19),
          frameworks: bundle.frameworks,
          migrationCount: bundle.migrations.length,
          criticalCount: ddlRes.bySeverity.critical,
          highCount: ddlRes.bySeverity.high,
          seqIssueCount: seqRes.issueCount,
          rollbackCoveragePct: rbRes.summary.rollbackCoveragePct,
        };
        auditSnapshotCache.set(rootPath, snap);
        return {
          state: { ...(ctx.state || {}), lastSnapshot: snap },
          toast: `迁移审计完成：${snap.migrationCount} 个文件，${snap.criticalCount + snap.highCount} 项高危 DDL，回滚覆盖率 ${snap.rollbackCoveragePct}%`,
        };
      }
      return { state: ctx.state || {} };
    },
  },
};
