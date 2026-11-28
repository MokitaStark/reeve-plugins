# Reeve HTTP 接口调试插件

提供 REST（`GET`/`HEAD` 只读探测与全方法请求）、GraphQL 调试、OpenAPI 规范摘要与项目环境预设管理能力。

## 原生侧栏面板（`right_panel`）

- 提供 `HTTP 接口面板` 插槽（`id: "panel"`），首屏快速检测工作区环境预设文件与 `openapi.json` / `swagger.json` 契约文档，支持一键同步环境预设、解析本地端点摘要或对指定 URL 发起只读 `GET` 健康探测，并内置快捷调试提示词按钮。

## 工具清单

- `list_profiles`（只读）：查看项目 `.reeve/http.json` 与当前会话中的环境预设。
- `save_profile`：保存 `baseUrl` 与请求头模板（含敏感头时强制使用 `${ENV_VAR}` 占位符，避免明文密钥入库）。
- `get`（只读）：发送 `GET` / `HEAD` 请求，可在 `plan` 只读模式中使用。
- `request`：发送 `GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`OPTIONS`/`HEAD` 请求。
- `graphql`：发送 GraphQL Query/Mutation。
- `inspect_openapi`（只读）：从 URL 或项目工作区相对路径解析 OpenAPI JSON 并输出端点摘要。
