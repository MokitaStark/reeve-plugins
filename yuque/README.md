# Reeve 语雀知识库连接器

接入语雀 OpenAPI v2，支持个人与团队知识库浏览、文档目录查询、全文检索、原生 Markdown 正文读取及新建/更新发布。

## 鉴权方式

- 读取环境变量 `YUQUE_TOKEN`（通过请求头 `X-Auth-Token` 鉴权）。
- 可选：`YUQUE_API_BASE_URL`（默认为 `https://www.yuque.com/api/v2`，企业私有空间可配置为 `https://<space>.yuque.com/api/v2`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速自检 `YUQUE_TOKEN` 就绪态（全程脱敏，绝不暴露 Token 明文），点击「立即诊断知识库连通性」可获取当前账号及可见知识库快照，并提供检索与文档发布快捷指令。

## 工具清单

- `get_user`（只读）：获取当前 Token 对应语雀账号信息。
- `list_repos`（只读）：列出当前用户或指定团队的知识库。
- `list_docs`（只读）：列出指定知识库下的文档列表。
- `search_docs`（只读）：按关键字检索语雀文档。
- `get_doc`（只读）：读取文档 Markdown 正文与元数据。
- `upsert_doc`：在知识库新建或更新 Markdown 文档。
