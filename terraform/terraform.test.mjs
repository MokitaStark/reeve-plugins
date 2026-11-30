import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, setExecRunner, slots, tools } from './index.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'reeve-tf-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await deactivate();
  delete process.env.TERRAFORM_BIN;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Terraform / OpenTofu IaC 审计插件', () => {
  it('清单声明、图标、插槽 order 与工具导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('terraform');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0]).toMatchObject({ id: 'panel', slot: 'right_panel', order: 70, icon: 'icon.svg' });
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const tool of manifest.tools) {
      expect(tool.readOnly).toBe(true);
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<foreignObject|<image|\son[a-z]+\s*=|javascript:/i);
  });

  it('零依赖静态扫描 .tf / .tfvars 敏感变量脱敏与 Provider/模块审计', async () => {
    const root = makeTempDir();
    const infraDir = path.join(root, 'infra');
    mkdirSync(infraDir, { recursive: true });

    writeFileSync(
      path.join(infraDir, 'main.tf'),
      `
terraform {
  required_version = ">= 1.6.0"
  backend "s3" {
    bucket = "tf-state-prod"
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.40"
    }
    random = {
      source = "hashicorp/random"
    }
  }
}

provider "aws" {
  region = "us-east-1"
}

variable "db_password" {
  type    = string
  default = "PlainSecretValue987654"
}

variable "env_name" {
  type    = string
  default = "prod"
}

resource "aws_s3_bucket" "logs" {
  bucket = "my-logs"
}

module "vpc" {
  source = "terraform-aws-modules/vpc/aws"
}

output "db_token" {
  value = "demo"
}
`,
    );

    writeFileSync(
      path.join(infraDir, 'prod.tfvars'),
      `
db_password = "RealDbPassword_SuperSecret_12345"
env_name = "production"
`,
    );

    writeFileSync(
      path.join(infraDir, '.terraform.lock.hcl'),
      `
provider "registry.terraform.io/hashicorp/aws" {
  version     = "5.45.0"
  constraints = "~> 5.40"
}
`,
    );

    const ctx = { project: { rootPath: root } };
    await activate(ctx);

    const scan = await tools.scan_hcl_config({ subDir: 'infra' }, ctx);
    expect(scan.tfFileCount).toBe(1);
    expect(scan.tfvarsFileCount).toBe(1);
    expect(scan.summary.resources).toBe(1);
    expect(scan.summary.highFindings).toBeGreaterThanOrEqual(2);
    const serialized = JSON.stringify(scan);
    expect(serialized).not.toContain('PlainSecretValue987654');
    expect(serialized).not.toContain('RealDbPassword_SuperSecret_12345');
    expect(scan.tfvars.find((e) => e.key === 'db_password').valuePreview).toBe('[REDACTED]');

    const audit = await tools.audit_providers_modules({ subDir: 'infra' }, ctx);
    expect(audit.hasLockFile).toBe(true);
    expect(audit.risks.some((r) => r.code === 'UNPINNED_PROVIDER_VERSION')).toBe(true);
    expect(audit.risks.some((r) => r.code === 'UNPINNED_MODULE_VERSION')).toBe(true);

    // 侧栏首屏零阻塞与 probe 动作
    const initial = await slots.panel.render({ project: { rootPath: root }, state: {} });
    expect(JSON.stringify(initial.view)).toContain('infra/');
    const probed = await slots.panel.action('probe', { subDir: 'infra' }, { project: { rootPath: root }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.highFindings).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(probed)).not.toContain('RealDbPassword_SuperSecret_12345');
  });

  it('严格阻断工作区外路径穿越与工作区外符号链接', async () => {
    const root = makeTempDir('reeve-tf-ws-');
    const outside = makeTempDir('reeve-tf-out-');
    writeFileSync(path.join(outside, 'secret.tf'), 'variable "x" { default = "leak" }\n');
    symlinkSync(outside, path.join(root, 'escape-link'));
    symlinkSync(path.join(outside, 'secret.tf'), path.join(root, 'escape.tf'));

    const ctx = { project: { rootPath: root } };
    await activate(ctx);

    await expect(tools.scan_hcl_config({ subDir: '../outside' }, ctx)).rejects.toThrow(/不允许访问项目工作区之外/);
    await expect(tools.scan_hcl_config({ subDir: 'escape-link' }, ctx)).rejects.toThrow(/符号链接/);

    // 目录扫描自动跳过指向外部的符号链接文件而不泄露其内容
    const scan = await tools.scan_hcl_config({ subDir: '.' }, ctx);
    expect(scan.tfFileCount).toBe(0);
    expect(scan.skippedOutsideSymlinks.length).toBeGreaterThanOrEqual(1);
  });

  it('封装 terraform / tofu CLI 完成版本、State、validate 与只读 plan 漂移检测，并优雅处理缺失 CLI', async () => {
    const root = makeTempDir();
    writeFileSync(path.join(root, 'main.tf'), 'resource "null_resource" "a" {}\n');
    const ctx = { project: { rootPath: root } };
    await activate(ctx);

    setExecRunner(async (bin, args) => {
      if (bin === 'terraform') {
        const nf = new Error('spawn terraform ENOENT');
        nf.code = 'ENOENT';
        throw nf;
      }
      if (bin === 'tofu' && args[0] === 'version') {
        return { exitCode: 0, stdout: JSON.stringify({ tofu_version: '1.8.0', platform: 'darwin_arm64' }), stderr: '' };
      }
      if (bin === 'tofu' && args[0] === 'workspace') {
        return { exitCode: 0, stdout: '  default\n* prod\n', stderr: '' };
      }
      if (bin === 'tofu' && args[0] === 'state') {
        return { exitCode: 0, stdout: 'aws_s3_bucket.logs\nmodule.vpc.aws_vpc.main\n', stderr: '' };
      }
      if (bin === 'tofu' && args[0] === 'validate') {
        return { exitCode: 0, stdout: JSON.stringify({ valid: true, error_count: 0, warning_count: 0, diagnostics: [] }), stderr: '' };
      }
      if (bin === 'tofu' && args[0] === 'plan') {
        const err = new Error('changes present');
        err.exitCode = 2;
        err.stdout = 'Plan: 1 to add, 2 to change, 0 to destroy.\npassword = "should_be_redacted"\n';
        err.stderr = '';
        throw err;
      }
      throw new Error(`unexpected ${bin} ${args.join(' ')}`);
    });

    const vw = await tools.version_and_workspace({}, ctx);
    expect(vw.cliAvailable).toBe(true);
    expect(vw.binary).toBe('tofu');
    expect(vw.currentWorkspace).toBe('prod');

    const st = await tools.list_state_resources({ filter: 'vpc' }, ctx);
    expect(st.resources).toEqual(['module.vpc.aws_vpc.main']);

    const val = await tools.validate_config({}, ctx);
    expect(val.valid).toBe(true);

    const drift = await tools.plan_drift({ refreshOnly: true, targets: ['module.vpc'] }, ctx);
    expect(drift.hasDrift).toBe(true);
    expect(drift.summary.toChange).toBe(2);
    expect(drift.output).not.toContain('should_be_redacted');

    await expect(tools.plan_drift({ targets: ['--destroy'] }, ctx)).rejects.toThrow(/格式非法/);

    // 全部 CLI 缺失时 version_and_workspace 优雅降级
    setExecRunner(async () => {
      const nf = new Error('ENOENT');
      nf.code = 'ENOENT';
      throw nf;
    });
    const fallback = await tools.version_and_workspace({}, ctx);
    expect(fallback.cliAvailable).toBe(false);
    expect(fallback.tfFileCount).toBe(1);
  });
});
