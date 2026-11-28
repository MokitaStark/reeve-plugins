# Reeve S3 兼容对象存储连接器

零外部依赖实现 AWS SigV4 签名，统一兼容 AWS S3、Cloudflare R2、MinIO 与阿里云 OSS。

## 鉴权方式

- `S3_ACCESS_KEY_ID` / `AWS_ACCESS_KEY_ID`
- `S3_SECRET_ACCESS_KEY` / `AWS_SECRET_ACCESS_KEY`
- 可选：`S3_ENDPOINT`、`S3_REGION`、`S3_BUCKET`

## 工具清单

- `list_buckets`（只读）：列出存储桶。
- `list_objects`（只读）：按前缀列出对象。
- `head_object`（只读）：查看对象元数据。
- `presign_get_url`（只读）：生成临时下载链接。
- `delete_object`：删除单个对象。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「对象存储」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
