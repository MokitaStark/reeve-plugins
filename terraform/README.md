# Reeve Terraform / OpenTofu IaC 审计插件（`terraform`）

零第三方依赖的 Terraform / OpenTofu 基础设施即代码（IaC）诊断与安全审计插件：既支持完全离线运行的 `.tf` / `.tfvars` / `.terraform.lock.hcl` 静态扫描（敏感变量全程自动脱敏），也安全封装本机 `terraform` / `tofu` CLI（`execFile`）执行工作区检查、State 盘点、只读 `validate` 与无锁 `plan` 漂移检测。

## 权限声明

- `fs:project-read`：只读扫描项目工作区内的 `.tf`、`.tfvars` 与 `.terraform.lock.hcl` 文件，经 `lstatSync` + `realpathSync` 严格阻断工作区外符号链接与目录穿越。
- `process:terraform`：通过 `execFile` 受控调用本机 `terraform` 或 `tofu` CLI（无 shell 拼接，限超时限输出，所有工具均为只读操作，绝不执行 `apply`/`destroy`）。

## 配置说明

| 环境变量 | 说明 |
| --- | --- |
| `TERRAFORM_BIN` | 可选：显式指定 `terraform` 或 `tofu`；留空时默认优先 `terraform`，不存在则自动回退 `tofu` |

> 若本机未安装 `terraform` 或 `tofu`，仍可开箱使用 `scan_hcl_config` 与 `audit_providers_modules` 执行纯本地离线静态审计。

## 原生侧栏面板（`right_panel`）

- 提供「Terraform IaC」右侧栏面板（`id: "panel"`，`order: 70`），首屏零阻塞识别项目内的 `.tf` 目录与锁文件，支持指定子目录一键执行静态安全与依赖审计。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `version_and_workspace` | 是 | 检查 `terraform`/`tofu` 版本与 Workspace 列表；无 CLI 时优雅返回本地 `.tf` 统计 |
| `scan_hcl_config` | 是 | 零依赖静态扫描 `.tf` 与 `.tfvars`，汇总资源/变量/输出/Backend，强制脱敏敏感变量并告警未标 `sensitive = true` 或明文密钥 |
| `audit_providers_modules` | 是 | 零依赖审计 `required_providers` 版本约束、`.terraform.lock.hcl` 锁定覆盖与 Module 版本固定情况 |
| `list_state_resources` | 是 | 执行 `state list` 盘点当前 State 托管资源地址（不拉取敏感状态明文） |
| `validate_config` | 是 | 运行 `validate -json` 校验配置语法与引用一致性 |
| `plan_drift` | 是 | 运行只读无锁 `plan -lock=false -detailed-exitcode`（支持 `refreshOnly`）检测漂移并自动脱敏输出 |

## 内置技能

- `terraform-iac-audit`：引导智能体先静态审计敏感变量与依赖锁定，再执行只读 `validate_config` 与 `plan_drift` 排查漂移，避免向模型暴露明文 `.tfvars` 或 `tfstate`。
