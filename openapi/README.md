# Reeve OpenAPI 契约治理插件（`openapi`）

零外部依赖、100% 纯只读离线的 OpenAPI 3.x / Swagger 2.0 规范治理插件，原生兼容 JSON 与内建轻量 YAML 解析，提供规范校验、端点搜索、两版本 Breaking Change 破坏性变更检测及鉴权/文档质量体检。

## 权限声明

- `fs:project-read`：仅只读读取项目工作区内的 OpenAPI / Swagger 规范文件（自动拦截路径穿越与越界符号链接）。
- 零写入权限、零网络权限、零子进程权限。

## 原生界面插槽（Plugin Slots）

- `panel`（`right_panel`，`order: 80`）：首屏零阻塞自动探测常见 OpenAPI 规范文件，一键执行规范校验与质量体检并展示端点数、错误数、治理评分与鉴权覆盖率。

## 工具清单（全部 `readOnly: true`）

- `validate_spec`：校验 `openapi`/`swagger` 版本、`info` 元数据、重复 `operationId`、未声明路径参数及断裂本地 `$ref` 引用。
- `list_endpoints`：列出并按关键字、标签、HTTP 方法或弃用状态检索所有端点与参数/响应摘要。
- `diff_specs`：对比新旧两个规范文件，精准识别删端点、新增必填入参、参数/响应类型变更、删响应字段、删枚举值、新增强制鉴权等 Breaking Changes。
- `audit_spec_quality`：体检鉴权覆盖、文档完整度、`operationId`、错误响应契约及未引用 Schema，输出治理评分（0~100）。

## 内置技能

- `openapi-contract-governance`：指导智能体在接口评审或发版前通过 `plugin_openapi__*` 完成契约校验、破坏性变更比对与鉴权体检。
