import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  deactivate,
  isEnvTemplateFileName,
  isIgnoredByGitignore,
  maskSecretValue,
  parseEnvContentSafe,
  parseGitignoreRules,
  resolvePluginConfig,
  slots,
  tools,
} from './index.mjs';

const ALLOWED_UI_NODES = new Set([
  'column', 'row', 'card', 'box', 'scroll', 'collapsible',
  'text', 'markdown', 'code', 'svg', 'badge', 'stat', 'progress',
  'list_item', 'button', 'input', 'textarea', 'select', 'toggle',
  'divider', 'spacer', 'empty',
]);
const ALLOWED_TONES = new Set(['default', 'neutral', 'muted', 'accent', 'success', 'warning', 'danger', 'subtle']);
const ALLOWED_VARIANTS = new Set(['default', 'primary', 'quiet', 'danger']);
const ALLOWED_ACTIONS = new Set(['dispatch', 'call_tool', 'insert_text', 'open_slot', 'copy_text', 'open_url']);

function assertValidUiTree(node) {
  let count = 0;
  function walk(n, depth) {
    expect(depth).toBeLessThanOrEqual(12);
    count += 1;
    expect(count).toBeLessThanOrEqual(250);
    expect(ALLOWED_UI_NODES.has(n.type)).toBe(true);
    if (n.tone) expect(ALLOWED_TONES.has(n.tone)).toBe(true);
    if (n.variant) expect(ALLOWED_VARIANTS.has(n.variant)).toBe(true);
    if (n.action) expect(ALLOWED_ACTIONS.has(n.action.type)).toBe(true);
    for (const child of n.children || []) walk(child, depth + 1);
  }
  walk(node, 1);
}

const tempDirs = [];

function createTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-env-guard-test-'));
  tempDirs.push(dir);
  return dir;
}

// 运行时动态拼装测试合成密钥，避免静态字面量触发代码托管平台的误报扫描
function syntheticSecrets() {
  return {
    aws: ['AKIA', '9Z8Y7X6W5V4U3T2S'].join(''),
    ghPat: ['ghp', '_', 'K9mN2pQ5rS8tV1wX4yZ7aB0cD3eF6gH9jL2m'].join(''),
    openai: ['sk', '-', 'proj-', '9xK2mP7qR4tV8wZ1bN5cF3hJ6kL0dG2s'].join(''),
    stripeLive: ['sk', '_live_', '99aBcDeFgHiJkLmNoPqRsTuVw'].join(''),
    pemHeader: ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
    dbPassword: ['Sup3r', 'S3cr3t', 'DbPass99'].join(''),
    envSecretValue: ['Ultra', 'Confidential', 'EnvToken', '9f8e7d6c5b4a'].join('_'),
    templateLeakValue: ['ghp', '_', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3h2'].join(''),
    highEntropy: ['x9K#mP2$vL7@nQ4!rT8&wZ5*bC3^fH6'].join(''),
  };
}

afterEach(async () => {
  await deactivate();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve 环境变量与密钥守卫插件 (env-guard)', () => {
  it('清单、工具、插槽、技能与 SVG 图标完全合规对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('env-guard');
    expect(manifest.kind).toBe('worker');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.permissions).toEqual(['fs:project-read', 'fs:project-write']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const readOnlyMap = Object.fromEntries(manifest.tools.map((t) => [t.name, t.readOnly]));
    expect(readOnlyMap.scan_env_drift).toBe(true);
    expect(readOnlyMap.scan_secrets).toBe(true);
    expect(readOnlyMap.inspect_env_files).toBe(true);
    expect(readOnlyMap.sync_env_example).toBe(false);

    expect(manifest.slots.map((s) => `${s.slot}:${s.id}`).sort()).toEqual([
      'conversation.header.utilities:guard-capsule',
      'right_panel:panel',
    ]);
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');
    expect(typeof slots['guard-capsule'].render).toBe('function');
    expect(typeof slots['guard-capsule'].action).toBe('function');
    expect(manifest.skills.length).toBeGreaterThanOrEqual(1);
    expect(manifest.skills[0].content).toContain('plugin_env_guard__scan_env_drift');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('严格拦截工作区外路径、符号链接逃逸与非模板文件写入', async () => {
    const ws = createTempWorkspace();
    const outside = createTempWorkspace();
    symlinkSync(outside, path.join(ws, 'escape-link'));
    writeFileSync(path.join(ws, '.env'), 'API_SECRET=real-secret-value\n', 'utf8');
    // 构造工作区内符号链接 .env.example -> .env，验证防覆写真实环境文件
    symlinkSync(path.join(ws, '.env'), path.join(ws, '.env.example'));

    await activate({ project: { rootPath: ws } });

    await expect(tools.scan_env_drift({ subDir: '../outside' })).rejects.toThrow('工作区之外');
    await expect(tools.scan_env_drift({ subDir: 'escape-link' })).rejects.toThrow('工作区之外');
    await expect(tools.scan_env_drift({ subDir: 'src\0bad' })).rejects.toThrow('空字节');
    await expect(tools.scan_secrets({ subDir: '../outside' })).rejects.toThrow('工作区之外');
    await expect(tools.inspect_env_files({ subDir: 'escape-link' })).rejects.toThrow('工作区之外');

    // 禁止写入非模板文件（如 .env / .env.local / config.json）与同名目录冲突
    mkdirSync(path.join(ws, '.env.sample'));
    await expect(tools.sync_env_example({ outputPath: '.env.sample' })).rejects.toThrow('目录');
    await expect(tools.sync_env_example({ outputPath: '.env' })).rejects.toThrow('仅允许写入模板文件');
    await expect(tools.sync_env_example({ outputPath: '.env.local' })).rejects.toThrow('仅允许写入模板文件');
    await expect(tools.sync_env_example({ outputPath: 'config.json' })).rejects.toThrow('仅允许写入模板文件');
    await expect(tools.sync_env_example({ outputPath: '../.env.example' })).rejects.toThrow('工作区之外');
    // 禁止通过同工作区符号链接覆写 .env
    await expect(tools.sync_env_example({ outputPath: '.env.example' })).rejects.toThrow('符号链接');

    expect(isEnvTemplateFileName('.env.example')).toBe(true);
    expect(isEnvTemplateFileName('.env.prod.template')).toBe(true);
    expect(isEnvTemplateFileName('.env')).toBe(false);
    expect(isEnvTemplateFileName('.env.local')).toBe(false);
  });

  it('跨语言环境变量漂移扫描准确且全程零明文密钥泄露', async () => {
    const ws = createTempWorkspace();
    const sec = syntheticSecrets();

    writeFileSync(
      path.join(ws, '.gitignore'),
      ['.env', '.env.*', '!.env.example', '!.env.template'].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      path.join(ws, '.env'),
      [
        '# 本地运行配置',
        `API_SECRET_TOKEN="${sec.envSecretValue}"`,
        'DB_URL=postgres://app:mysecret@127.0.0.1:5432/demo # 行内注释',
        'EMPTY_VAR=',
        'LEGACY_UNUSED=1',
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      path.join(ws, '.env.example'),
      [
        'API_SECRET_TOKEN=your_api_secret_token_here',
        'DB_URL=https://example.com',
        'LEGACY_UNUSED=0',
      ].join('\n') + '\n',
      'utf8',
    );

    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(
      path.join(ws, 'src', 'app.ts'),
      [
        '// 注释中的 process.env.COMMENTED_ONLY 不应提取',
        'const token = process.env.API_SECRET_TOKEN;',
        'const { REDIS_HOST, FEATURE_FLAG = "on" } = process.env;',
        'const webBase = import.meta.env.VITE_API_URL;',
        'const envName = process.env.NODE_ENV;',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'src', 'main.go'),
      [
        'package main',
        'import "os"',
        'func main() {',
        '  _ = os.Getenv("GO_SERVICE_KEY")',
        '  _, _ = os.LookupEnv("DB_URL")',
        '}',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'src', 'worker.py'),
      [
        'import os',
        '# os.getenv("IGNORED_PY_COMMENT")',
        'x = os.getenv("PY_QUEUE_URL")',
        'y = os.environ["EMPTY_VAR"]',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'src', 'lib.rs'),
      'pub fn load() { let _ = std::env::var("RUST_SIGNING_KEY"); }\n',
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'docker-compose.yml'),
      'services:\n  api:\n    environment:\n      - COMPOSE_PORT=${COMPOSE_HTTP_PORT:-8080}\n',
      'utf8',
    );

    await activate({ project: { rootPath: ws } });

    const drift = await tools.scan_env_drift({});
    const inspect = await tools.inspect_env_files({});

    // 核心安全红线断言：任何返回 JSON 中绝不包含 .env 中的真实明文密钥
    const serializedAll = JSON.stringify({ drift, inspect });
    expect(serializedAll).not.toContain(sec.envSecretValue);
    expect(serializedAll).not.toContain('mysecret');
    expect(drift.plaintextExposed).toBe(false);
    expect(inspect.plaintextExposed).toBe(false);

    // 验证 .gitignore 正确识别：.env 已受保护，无 gitignore 风险
    expect(drift.gitignoreRisks).toEqual([]);

    // 验证多语言提取与注释忽略
    const undocKeys = drift.undocumentedInExample.map((item) => item.key);
    expect(undocKeys).toContain('REDIS_HOST');
    expect(undocKeys).toContain('FEATURE_FLAG');
    expect(undocKeys).toContain('VITE_API_URL');
    expect(undocKeys).toContain('GO_SERVICE_KEY');
    expect(undocKeys).toContain('PY_QUEUE_URL');
    expect(undocKeys).toContain('RUST_SIGNING_KEY');
    expect(undocKeys).toContain('COMPOSE_HTTP_PORT');
    expect(undocKeys).toContain('EMPTY_VAR');
    expect(undocKeys).not.toContain('COMMENTED_ONLY');
    expect(undocKeys).not.toContain('IGNORED_PY_COMMENT');
    expect(undocKeys).not.toContain('NODE_ENV');

    // 验证缺失键包含未在 .env 设值及值为空的键
    const missingKeys = drift.missingInEnv.map((item) => item.key);
    expect(missingKeys).toContain('REDIS_HOST');
    expect(missingKeys).toContain('GO_SERVICE_KEY');
    expect(missingKeys).toContain('EMPTY_VAR');
    expect(missingKeys).not.toContain('API_SECRET_TOKEN');
    expect(missingKeys).not.toContain('DB_URL');

    // 验证冗余键
    expect(drift.unusedInCode.map((u) => u.key)).toContain('LEGACY_UNUSED');
  });

  it('准确识别 .gitignore 漏防、重复键、语法错误与模板误填真实密钥', async () => {
    const ws = createTempWorkspace();
    const sec = syntheticSecrets();

    // 故意不忽略 .env.production，且在 .env.example 中误填高熵真实格式 Token
    writeFileSync(path.join(ws, '.gitignore'), '.env.local\n', 'utf8');
    writeFileSync(
      path.join(ws, '.env.production'),
      ['export SERVICE_KEY="real_prod_value_123456"', 'SERVICE_KEY=dup_value', 'INVALID LINE WITHOUT EQ'].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(ws, '.env.example'),
      `GITHUB_TOKEN=${sec.templateLeakValue}\nSAFE_KEY=your_safe_key_here\n`,
      'utf8',
    );

    await activate({ project: { rootPath: ws } });
    const inspect = await tools.inspect_env_files({});
    const drift = await tools.scan_env_drift({});

    const rawJson = JSON.stringify({ inspect, drift });
    expect(rawJson).not.toContain('real_prod_value_123456');
    expect(rawJson).not.toContain(sec.templateLeakValue);

    const prodFile = inspect.files.find((f) => f.file === '.env.production');
    expect(prodFile.gitignoreRisk).toBe(true);
    expect(prodFile.duplicateKeys.length).toBe(1);
    expect(prodFile.syntaxIssues.length).toBe(1);

    expect(drift.gitignoreRisks.some((r) => r.file === '.env.production')).toBe(true);
    expect(drift.templateSecretRisks.some((r) => r.file === '.env.example' && r.key === 'GITHUB_TOKEN')).toBe(true);

    // 验证 .gitignore 规则解析（含取反）
    const rules = parseGitignoreRules('.env\n.env.*\n!.env.example\n');
    expect(isIgnoredByGitignore('.env', rules)).toBe(true);
    expect(isIgnoredByGitignore('.env.local', rules)).toBe(true);
    expect(isIgnoredByGitignore('.env.example', rules)).toBe(false);
  });

  it('scan_secrets 精准识别多类硬编码密钥、过滤占位符并全行脱敏无泄露', async () => {
    const ws = createTempWorkspace();
    const sec = syntheticSecrets();

    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(
      path.join(ws, 'src', 'leaks.ts'),
      [
        `const awsKey = "${sec.aws}";`,
        `const combo = "${sec.ghPat}" + " " + "${sec.openai}";`,
        `const stripe = "${sec.stripeLive}";`,
        `const db = "postgres://admin:${sec.dbPassword}@db.internal:5432/prod";`,
        `const pem = "${sec.pemHeader}";`,
        `const client_secret = "${sec.highEntropy}";`,
        // 合法占位符与显式忽略行不应误报
        'const safePlaceholder = "your_api_key_here";',
        `const ignoredLine = "${sec.aws}"; // env-guard:ignore`,
      ].join('\n'),
      'utf8',
    );
    // 默认不扫描本地 .env
    writeFileSync(path.join(ws, '.env'), `OPENAI_API_KEY=${sec.openai}\n`, 'utf8');

    await activate({ project: { rootPath: ws } });
    const res = await tools.scan_secrets({});

    expect(res.ok).toBe(true);
    expect(res.totalFindings).toBeGreaterThanOrEqual(6);
    const ruleIds = new Set(res.findings.map((f) => f.ruleId));
    expect(ruleIds.has('aws-access-key-id')).toBe(true);
    expect(ruleIds.has('github-pat')).toBe(true);
    expect(ruleIds.has('openai-api-key')).toBe(true);
    expect(ruleIds.has('stripe-live-key')).toBe(true);
    expect(ruleIds.has('database-url-with-password')).toBe(true);
    expect(ruleIds.has('private-key-pem')).toBe(true);
    expect(ruleIds.has('high-entropy-secret-assignment')).toBe(true);

    // 验证占位符与忽略行未触发误报，且本地 .env 默认被排除
    expect(res.findings.every((f) => f.file !== '.env')).toBe(true);
    expect(res.findings.some((f) => f.line === 7 || f.line === 8)).toBe(false);

    // 核心安全红线：即使同一行存在两个密钥，返回 JSON 中也绝对不能包含任何原始密钥明文
    const jsonText = JSON.stringify(res);
    expect(jsonText).not.toContain(sec.aws);
    expect(jsonText).not.toContain(sec.ghPat);
    expect(jsonText).not.toContain(sec.openai);
    expect(jsonText).not.toContain(sec.stripeLive);
    expect(jsonText).not.toContain(sec.dbPassword);
    expect(jsonText).not.toContain(sec.highEntropy);
    expect(maskSecretValue('short')).toBe('[REDACTED]');
  });

  it('sync_env_example 支持 dryRun 预览、保留注释增量写入且绝不拷贝真实密钥', async () => {
    const ws = createTempWorkspace();
    const sec = syntheticSecrets();
    mkdirSync(path.join(ws, 'src'), { recursive: true });

    writeFileSync(path.join(ws, '.env'), `PAYMENT_API_KEY=${sec.envSecretValue}\n`, 'utf8');
    writeFileSync(path.join(ws, '.env.example'), '# 核心配置\nAPP_PORT=3000\n', 'utf8');
    writeFileSync(
      path.join(ws, 'src', 'pay.ts'),
      'export const k = process.env.PAYMENT_API_KEY;\nexport const u = process.env.WEBHOOK_ENDPOINT_URL;\n',
      'utf8',
    );

    await activate({ project: { rootPath: ws } });

    const previewRes = await tools.sync_env_example({ dryRun: true, extraKeys: ['EXTRA_ADMIN_TOKEN'] });
    expect(previewRes.dryRun).toBe(true);
    expect(previewRes.addedKeys).toEqual(['EXTRA_ADMIN_TOKEN', 'PAYMENT_API_KEY', 'WEBHOOK_ENDPOINT_URL']);
    expect(previewRes.preview).toContain('# 核心配置');
    expect(previewRes.preview).toContain('APP_PORT=3000');
    expect(previewRes.preview).toContain('PAYMENT_API_KEY=your_payment_api_key_here');
    expect(previewRes.preview).toContain('WEBHOOK_ENDPOINT_URL=https://example.com');
    expect(previewRes.preview).not.toContain(sec.envSecretValue);
    // dryRun 不应修改磁盘文件
    expect(readFileSync(path.join(ws, '.env.example'), 'utf8')).toBe('# 核心配置\nAPP_PORT=3000\n');

    const writeRes = await tools.sync_env_example({ dryRun: false, extraKeys: ['EXTRA_ADMIN_TOKEN'] });
    expect(writeRes.dryRun).toBe(false);
    const saved = readFileSync(path.join(ws, '.env.example'), 'utf8');
    expect(saved).toContain('# 核心配置');
    expect(saved).toContain('PAYMENT_API_KEY=your_payment_api_key_here');
    expect(saved).not.toContain(sec.envSecretValue);

    // 再次运行应幂等，不重复追加
    const secondRes = await tools.sync_env_example({ dryRun: false });
    expect(secondRes.addedCount).toBe(0);

    // 验证 parseEnvContentSafe 不会返回原值字段
    const parsed = parseEnvContentSafe(`TOKEN=${sec.envSecretValue}\n`);
    expect(JSON.stringify(parsed)).not.toContain(sec.envSecretValue);
  });

  it('双原生插件槽（panel 与 guard-capsule）首屏渲染与 dispatch 动作闭环正常', async () => {
    const ws = createTempWorkspace();
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(path.join(ws, '.env.example'), 'APP_KEY=your_app_key_here\n', 'utf8');
    writeFileSync(path.join(ws, 'src', 'index.ts'), 'export const k = process.env.NEW_MISSING_KEY;\n', 'utf8');
    await activate({ project: { rootPath: ws } });

    const initialPanel = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(initialPanel.view.type).toBe('column');
    expect(initialPanel.view.padding).toBeUndefined();
    expect(initialPanel.badgeText).toBe('1 个 Env');
    assertValidUiTree(initialPanel.view);

    const driftAction = await slots.panel.action('scan_drift', {}, { project: { rootPath: ws }, state: initialPanel.state });
    expect(driftAction.toast).toContain('发现');

    const updatedPanel = await slots.panel.render({ project: { rootPath: ws }, state: driftAction.state });
    expect(updatedPanel.badgeText).toContain('项风险');
    assertValidUiTree(updatedPanel.view);

    const capsuleRes = await slots['guard-capsule'].action('quick_scan', {}, { project: { rootPath: ws }, state: {} });
    expect(capsuleRes.toast).toContain('快速全检完成');
    const capsuleRender = await slots['guard-capsule'].render({ project: { rootPath: ws }, state: capsuleRes.state });
    expect(capsuleRender.view.type).toBe('column');
    assertValidUiTree(capsuleRender.view);
    expect(existsSync(path.join(ws, '.env.example'))).toBe(true);
  });

  it('校验 contractVersion/configSchema 契约并验证 ctx.config（maxFileSizeKB/strictEntropyCheck/exampleTemplateName）与单次覆盖', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.contractVersion).toBe(1);
    expect(manifest.configSchema.fields.map((f) => f.key)).toEqual([
      'maxFileSizeKB',
      'strictEntropyCheck',
      'exampleTemplateName',
    ]);
    for (const f of manifest.configSchema.fields) {
      expect(f.key).toMatch(/^[a-z][a-zA-Z0-9_-]{0,47}$/);
      expect(Buffer.byteLength(f.label, 'utf8')).toBeLessThanOrEqual(80);
    }

    // 非法模板名（含目录分隔符、尾部斜杠、空字节或指向 .env）必须安全回退到 .env.example
    for (const badTpl of ['.env', 'sub/.env.example', 'sub\\.env.example', '.env.example/', '.env.example\0']) {
      expect(resolvePluginConfig({ config: { exampleTemplateName: badTpl } }).exampleTemplateName).toBe('.env.example');
    }
    // 脏类型必须精确回退默认值而非误钳制到 min；数组 config 必须忽略且支持浅合并
    for (const dirty of [null, undefined, '', '   ', false, true, [], {}]) {
      expect(resolvePluginConfig({ config: { maxFileSizeKB: dirty } }).maxFileSizeKB).toBe(512);
    }
    expect(resolvePluginConfig({ config: [] }).maxFileSizeKB).toBe(512);
    expect(resolvePluginConfig({ config: { maxFileSizeKB: 1 } }).maxFileSizeKB).toBe(64);
    await activate({ config: { maxFileSizeKB: 128, strictEntropyCheck: false } });
    expect(resolvePluginConfig({ config: { exampleTemplateName: '.env.template' } })).toMatchObject({
      maxFileSizeKB: 128,
      strictEntropyCheck: false,
      exampleTemplateName: '.env.template',
    });

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-env-cfg-'));
    tempDirs.push(ws);
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(
      path.join(ws, 'src', 'app.js'),
      [
        'export const apiUrl = process.env.SERVICE_ENDPOINT;',
        'const custom_secret_1 = "aB3dE9fG2hJ7kL4mN8pQ1rS6tU0vW5xY";',
        'const custom_secret_2 = "zY9xW8vU7tS6rQ5pN4mL3kJ2hG1fE0dC";',
        'const awsKey = "AKIAIOSFODNN7EXAMPLE";',
      ].join('\n'),
    );
    // 构造一个 80KB 的大文件用于测试 maxFileSizeKB=64 跳过
    writeFileSync(
      path.join(ws, 'src', 'huge.js'),
      `// ${'x'.repeat(80 * 1024)}\nconst k = process.env.HUGE_ONLY_KEY;\n`,
    );

    const ctx = {
      project: { rootPath: ws },
      config: {
        maxFileSizeKB: 64,
        strictEntropyCheck: false,
        exampleTemplateName: '.env.template',
      },
    };
    await activate(ctx);

    // 即使 maxFindings 仅设为 1，前置高熵字面量也不得耗尽额度导致后续行 AWS 确定性密钥漏报
    const secretsRelaxed = await tools.scan_secrets({ maxFindings: 1 }, ctx);
    expect(secretsRelaxed.findings.some((f) => f.ruleId === 'high-entropy-secret-assignment')).toBe(false);
    expect(secretsRelaxed.findings.some((f) => f.ruleId === 'aws-access-key-id')).toBe(true);
    expect(secretsRelaxed.scannedFiles).toBe(1);

    const syncDefault = await tools.sync_env_example({}, ctx);
    expect(syncDefault.outputPath).toBe('.env.template');
    expect(existsSync(path.join(ws, '.env.template'))).toBe(true);

    // 单次入参 outputPath 优先覆盖 ctx.config.exampleTemplateName
    const syncOverride = await tools.sync_env_example({ outputPath: '.env.sample' }, ctx);
    expect(syncOverride.outputPath).toBe('.env.sample');
    expect(existsSync(path.join(ws, '.env.sample'))).toBe(true);
  });

  it('双语 locale/{zh,en}.json 元数据文件结构与字节上限合规', () => {
    const manifest = JSON.parse(readFileSync(new URL('./reeve.plugin.json', import.meta.url), 'utf8'));
    const allowedKeys = new Set(['title', 'description', 'detail']);

    for (const lang of ['zh', 'en']) {
      const localeUrl = new URL(`./locale/${lang}.json`, import.meta.url);
      const st = lstatSync(localeUrl);
      expect(st.isFile()).toBe(true);
      expect(st.isSymbolicLink()).toBe(false);
      const raw = readFileSync(localeUrl, 'utf8');
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(8192);
      const data = JSON.parse(raw);
      for (const k of Object.keys(data)) {
        expect(allowedKeys.has(k)).toBe(true);
      }
      expect(Buffer.byteLength(data.title, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.title, 'utf8')).toBeLessThanOrEqual(120);
      expect(Buffer.byteLength(data.description, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.description, 'utf8')).toBeLessThanOrEqual(1000);
      expect(Buffer.byteLength(data.detail, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.detail, 'utf8')).toBeLessThanOrEqual(16384);
      if (lang === 'zh') {
        expect(data.title).toBe(manifest.name);
      } else {
        expect(data.title).not.toMatch(/[\u4e00-\u9fff]/);
      }
    }
  });
});
