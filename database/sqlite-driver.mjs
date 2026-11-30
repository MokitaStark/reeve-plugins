import { existsSync } from 'node:fs';

async function loadSqliteConstructor() {
  if (typeof globalThis.Bun !== 'undefined') {
    const mod = await import('bun:sqlite');
    return { kind: 'bun', Database: mod.Database };
  }
  const mod = await import('node:sqlite');
  return { kind: 'node', Database: mod.DatabaseSync };
}

/** 打开 SQLite 连接并执行查询或变更，确保完成后立即释放文件句柄。 */
export async function withSqliteDatabase(filePath, readOnly, fn) {
  const isMemory = filePath === ':memory:';
  if (!isMemory && !existsSync(filePath)) {
    throw new Error(`SQLite 数据库文件不存在：${filePath}`);
  }
  const driver = await loadSqliteConstructor();
  const db =
    driver.kind === 'bun'
      ? isMemory
        ? new driver.Database(':memory:')
        : new driver.Database(filePath, readOnly ? { readonly: true } : { readwrite: true, create: false })
      : isMemory
        ? new driver.Database(':memory:')
        : new driver.Database(filePath, { readOnly: Boolean(readOnly) });
  try {
    if (isMemory && readOnly) {
      if (driver.kind === 'bun') {
        db.run('PRAGMA query_only = ON');
      } else {
        db.exec('PRAGMA query_only = ON');
      }
    }
    return await fn(db, driver.kind);
  } finally {
    try {
      db.close();
    } catch {
      // 忽略重复关闭异常
    }
  }
}

/** 在 SQLite 数据库上执行只读查询并返回列名与行对象。 */
export async function sqliteQuery(filePath, sql, maxRows = 200) {
  return withSqliteDatabase(filePath, true, (db) => {
    const stmt = db.prepare(sql);
    const allRows = stmt.all();
    const totalRows = Array.isArray(allRows) ? allRows.length : 0;
    const rows = Array.isArray(allRows) ? allRows.slice(0, maxRows) : [];
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    return {
      columns,
      rows,
      rowCount: rows.length,
      truncated: totalRows > maxRows,
    };
  });
}

/** 在 SQLite 数据库上执行变更 SQL，返回受影响行数与最后插入 ID。 */
export async function sqliteExecute(filePath, sql) {
  return withSqliteDatabase(filePath, false, (db, kind) => {
    if (kind === 'bun') {
      const info = db.run(sql);
      return {
        changes: Number(info?.changes ?? 0),
        lastInsertRowid: info?.lastInsertRowid !== undefined ? Number(info.lastInsertRowid) : null,
      };
    }
    const stmt = db.prepare(sql);
    const info = stmt.run();
    return {
      changes: Number(info?.changes ?? 0),
      lastInsertRowid: info?.lastInsertRowid !== undefined ? Number(info.lastInsertRowid) : null,
    };
  });
}
