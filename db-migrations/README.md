# Reeve 数据库迁移安全审计插件（`db-migrations`）

100% 纯只读、零第三方依赖的本地数据库迁移审计插件，自动识别 Prisma、Drizzle、Goose、Flyway、Alembic、TypeORM、Knex 与通用 SQL 迁移目录，在代码合入或发布前拦截高危锁表 DDL、版本冲突与回滚盲区。

## 权限声明

- `fs:project-read`：仅只读读取项目工作区内的数据库迁移脚本（阻断路径穿越与越界符号链接）。
- 零写入权限、零网络权限、零子进程权限，全部工具均标记 `readOnly: true`，天然畅行 Reeve `plan` 模式。

## 原生界面插槽（Plugin Slots）

- `panel`（`right_panel`，`order: 83`）：首屏零阻塞识别常见迁移目录，一键执行 DDL 锁表安全 + 版本链 + 回滚覆盖率全检。

## 工具清单（全部 `readOnly: true`）

- `discover_migrations`：自动发现项目内的迁移目录、所属框架与版本清单。
- `audit_ddl_safety`：检测 `CREATE/DROP INDEX` 缺 `CONCURRENTLY`、`DROP TABLE/COLUMN`、`TRUNCATE`、无 `DEFAULT` 的 `ADD COLUMN ... NOT NULL`、`ALTER COLUMN TYPE` / `MODIFY COLUMN`、`RENAME`、无 `WHERE` 的 `UPDATE`/`DELETE` 以及缺 `NOT VALID` 的外键/CHECK 约束（自动跳过注释与回滚段）。
- `check_migration_sequence`：校验重复版本号、命名风格混用及 Alembic `down_revision` 断链/多 head 分叉。
- `check_rollback_coverage`：统计 up/down 配对、Goose Down 块、Flyway `U` 脚本、Alembic `downgrade` 及 TypeORM/Knex `down` 覆盖率。

## 内置技能

- `db-migration-safety-audit`：指导智能体在发布迁移前通过 `plugin_db_migrations__*` 完成零停机 DDL 与回滚审计。

## 通用插件配置（`configSchema`）

可在 Reeve **插件详情页 → 插件配置** 中定制目标数据库方言与锁表审查严格度：

| 配置键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `defaultDialect` | `select` | `auto` | 目标数据库方言（`auto` / `postgres` / `mysql` / `sqlite`） |
| `strictLockChecks` | `boolean` | `true` | 是否将非并发建/删索引等锁表规则按高危（`high`）阻断；关闭后降级为 `medium` |
