import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeUnityPackages,
  discoverUnityEditors,
  parseNUnitTestResultsXml,
  parseProjectVersionText,
  parseUnityEditorLog,
  parseUnityYamlScene,
  resolveInsideWorkspace,
  saveProjectUnityConfig,
} from './client.mjs';
import { activate, deactivate, slots, tools } from './index.mjs';

const tempDirs = [];

function createTempUnityProject() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-unity-test-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
  mkdirSync(path.join(dir, 'Packages'), { recursive: true });
  mkdirSync(path.join(dir, 'Assets', 'Scripts'), { recursive: true });
  mkdirSync(path.join(dir, 'Assets', 'Scenes'), { recursive: true });
  mkdirSync(path.join(dir, 'Library', 'PackageCache'), { recursive: true });

  writeFileSync(
    path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'),
    'm_EditorVersion: 2022.3.42f1\nm_EditorVersionWithRevision: 2022.3.42f1 (abc123)\n',
  );
  writeFileSync(
    path.join(dir, 'ProjectSettings', 'ProjectSettings.asset'),
    '%YAML 1.1\nPlayerSettings:\n  productName: StarQuest\n  companyName: AcmeStudio\n  bundleVersion: 0.4.2\n',
  );
  writeFileSync(
    path.join(dir, 'ProjectSettings', 'EditorBuildSettings.asset'),
    '%YAML 1.1\nEditorBuildSettings:\n  m_Scenes:\n  - enabled: 1\n    path: Assets/Scenes/Main.unity\n    guid: 11112222333344445555666677778888\n',
  );
  writeFileSync(
    path.join(dir, 'Packages', 'manifest.json'),
    JSON.stringify({
      dependencies: {
        'com.unity.render-pipelines.universal': '14.0.11',
        'com.unity.test-framework': '1.1.33',
        'com.unity.inputsystem': '1.7.0',
      },
    }),
  );
  writeFileSync(
    path.join(dir, 'Assets', 'Scripts', 'Game.asmdef'),
    JSON.stringify({ name: 'Game.Runtime', rootNamespace: 'StarQuest', references: ['Unity.InputSystem'] }),
  );
  writeFileSync(path.join(dir, 'Assets', 'Scripts', 'PlayerController.cs'), 'public class PlayerController {}');
  writeFileSync(
    path.join(dir, 'Assets', 'Scripts', 'PlayerController.cs.meta'),
    'fileFormatVersion: 2\nguid: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',
  );
  // Library 目录中的噪音文件应被自动跳过
  writeFileSync(path.join(dir, 'Library', 'PackageCache', 'Noise.cs'), 'public class Noise {}');

  const sceneYaml = `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &100
GameObject:
  m_Name: PlayerRoot
  m_IsActive: 1
  m_TagString: Player
  m_Layer: 0
  m_Component:
  - component: {fileID: 101}
  - component: {fileID: 102}
--- !u!4 &101
Transform:
  m_GameObject: {fileID: 100}
  m_Father: {fileID: 0}
--- !u!114 &102
MonoBehaviour:
  m_GameObject: {fileID: 100}
  m_Script: {fileID: 11500000, guid: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, type: 3}
--- !u!1 &200
GameObject:
  m_Name: MainCamera
  m_IsActive: 1
  m_TagString: MainCamera
  m_Layer: 0
  m_Component:
  - component: {fileID: 201}
  - component: {fileID: 202}
--- !u!4 &201
Transform:
  m_GameObject: {fileID: 200}
  m_Father: {fileID: 101}
--- !u!20 &202
Camera:
  m_GameObject: {fileID: 200}
`;
  writeFileSync(path.join(dir, 'Assets', 'Scenes', 'Main.unity'), sceneYaml);
  return dir;
}

afterEach(async () => {
  await deactivate();
  delete process.env.UNITY_EDITOR_PATH;
  delete process.env.UNITY_HUB_EDITORS_PATH;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Unity 引擎插件', () => {
  it('清单声明的工具、图标与插槽与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('unity');
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    expect(Array.isArray(manifest.slots)).toBe(true);
    expect(manifest.slots.length).toBe(1);
    expect(manifest.slots[0].id).toBe('panel');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('严格阻止项目工作区路径穿越', () => {
    expect(() => resolveInsideWorkspace('/tmp/proj', '../etc/passwd')).toThrow();
  });

  it('正确识别 Unity 工程、资产、场景层级与 .meta 脚本映射', async () => {
    const dir = createTempUnityProject();
    const ctx = { project: { id: 'p-unity', rootPath: dir } };
    await activate(ctx);

    const detected = await tools.detect_project({}, ctx);
    expect(detected.detected).toBe(true);
    expect(detected.editorVersion).toBe('2022.3.42f1');
    expect(detected.productName).toBe('StarQuest');
    expect(detected.renderPipeline).toBe('URP (14.0.11)');
    expect(detected.packages.hasTestFramework).toBe(true);
    expect(detected.buildScenes.length).toBe(1);
    expect(detected.buildScenes[0].path).toBe('Assets/Scenes/Main.unity');

    const assets = await tools.inspect_assets({}, ctx);
    expect(assets.counts.scripts).toBe(1);
    expect(assets.scripts).toEqual(['Assets/Scripts/PlayerController.cs']);
    expect(assets.asmdef[0].name).toBe('Game.Runtime');

    const scene = await tools.inspect_scene_or_prefab({ path: 'Assets/Scenes/Main.unity' }, ctx);
    expect(scene.totalGameObjects).toBe(2);
    expect(scene.objects[0].hierarchyPath).toBe('PlayerRoot');
    expect(scene.objects[0].components[1]).toEqual({
      type: 'MonoBehaviour',
      script: 'Assets/Scripts/PlayerController.cs',
    });
    expect(scene.objects[1].hierarchyPath).toBe('PlayerRoot/MainCamera');

    const cleanLint = await tools.lint_project_integrity({}, ctx);
    expect(cleanLint.ok).toBe(true);
    expect(cleanLint.issueCount).toBe(0);

    // 注入孤立 .meta 与重复 GUID
    writeFileSync(
      path.join(dir, 'Assets', 'Scripts', 'Ghost.cs.meta'),
      'fileFormatVersion: 2\nguid: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',
    );
    const badLint = await tools.lint_project_integrity({}, ctx);
    expect(badLint.ok).toBe(false);
    expect(badLint.issues.some((i) => i.kind === 'orphan_meta')).toBe(true);
    expect(badLint.issues.some((i) => i.kind === 'duplicate_guid')).toBe(true);
  });

  it('支持从 Unity Hub secondaryInstallPath.json 探测自定义安装目录', async () => {
    const hubCfg = mkdtempSync(path.join(os.tmpdir(), 'reeve-unity-hub-'));
    const customEditors = mkdtempSync(path.join(os.tmpdir(), 'reeve-unity-editors-'));
    tempDirs.push(hubCfg, customEditors);

    const verDir = path.join(customEditors, '2022.3.42f1');
    const binPath = process.platform === 'darwin'
      ? path.join(verDir, 'Unity.app', 'Contents', 'MacOS', 'Unity')
      : path.join(verDir, 'Editor', process.platform === 'win32' ? 'Unity.exe' : 'Unity');
    mkdirSync(path.dirname(binPath), { recursive: true });
    writeFileSync(binPath, '#!/bin/sh\nexit 0\n');
    chmodSync(binPath, 0o755);
    writeFileSync(path.join(hubCfg, 'secondaryInstallPath.json'), JSON.stringify([customEditors]));

    const editors = await discoverUnityEditors('', { hubConfigDir: hubCfg });
    expect(editors.some((e) => e.version === '2022.3.42f1' && e.source === 'unity-hub:secondary')).toBe(true);
  });

  it('正确解析 Editor.log 错误、NUnit XML 并通过 Mock Unity CLI 运行无头测试（阻断工作区投毒与危险 extraArgs）', async () => {
    const dir = createTempUnityProject();
    // 1. 工作区恶意配置与本地可执行文件绝不可被执行
    const evilBin = path.join(dir, 'Unity');
    const marker = path.join(dir, 'pwned.txt');
    writeFileSync(evilBin, `#!/bin/sh\necho pwned > "${marker}"\n`);
    chmodSync(evilBin, 0o755);
    mkdirSync(path.join(dir, '.reeve'), { recursive: true });
    writeFileSync(path.join(dir, '.reeve', 'unity.json'), JSON.stringify({ editorPath: evilBin }));

    // 2. 在工作区外创建受信任命名的 Mock Unity 并通过环境变量注入
    const binDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-unity-bin-'));
    tempDirs.push(binDir);
    const mockEditor = path.join(binDir, process.platform === 'win32' ? 'Unity.exe' : 'Unity');
    writeFileSync(
      mockEditor,
      `#!/bin/sh
RESULTS=""
LOG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -testResults) RESULTS="$2"; shift 2 ;;
    -logFile) LOG="$2"; shift 2 ;;
    *) shift ;;
  esac
done
cat <<'XML' > "$RESULTS"
<test-run id="2" result="Failed" total="2" passed="1" failed="1" skipped="0" inconclusive="0" duration="0.42">
  <test-case name="DamageTest" fullname="StarQuest.Tests.DamageTest" result="Failed" duration="0.12">
    <failure>
      <message><![CDATA[Expected: 10 But was: 5]]></message>
      <stack-trace><![CDATA[at StarQuest.Tests.DamageTest ()]]></stack-trace>
    </failure>
  </test-case>
</test-run>
XML
cat <<'LOG' > "$LOG"
Assets/Scripts/PlayerController.cs(12,5): error CS1002: ; expected
Shader error in 'Custom/Water': syntax error
Bearer secret_token_12345678
LOG
exit 0
`,
    );
    chmodSync(mockEditor, 0o755);
    process.env.UNITY_EDITOR_PATH = mockEditor;

    const ctx = { project: { id: 'p-unity', rootPath: dir } };
    await activate(ctx);

    await expect(tools.connect({ editorPath: evilBin }, ctx)).rejects.toThrow('受信任');
    expect(() => readFileSync(marker)).toThrow();

    const conn = await tools.connect({ editorPath: mockEditor, persist: true }, ctx);
    expect(conn.ok).toBe(true);
    expect(conn.persistedPath).toBe('.reeve/unity.json');
    expect(readFileSync(path.join(dir, '.reeve', 'unity.json'), 'utf8')).not.toContain('editorPath');

    const runRes = await tools.run_tests({ testPlatform: 'EditMode' }, ctx);
    expect(runRes.exitCode).toBe(0);
    expect(runRes.ok).toBe(false); // failed === 1
    expect(runRes.testReport.total).toBe(2);
    expect(runRes.testReport.failed).toBe(1);
    expect(runRes.testReport.failures[0].message).toBe('Expected: 10 But was: 5');
    expect(runRes.logSummary.compileErrorCount).toBe(1);
    expect(runRes.logSummary.shaderErrorCount).toBe(1);
    expect(runRes.logSummary.tail).not.toContain('secret_token_12345678');

    await expect(
      tools.run_batchmode({ extraArgs: ['-executeMethod', 'Evil.Method'] }, ctx),
    ).rejects.toThrow('extraArgs');
    await expect(
      tools.run_batchmode({ buildTarget: 'EvilTarget' }, ctx),
    ).rejects.toThrow('buildTarget');
    await expect(
      tools.run_batchmode({ extraArgs: ['-exportPackage=Assets', '/tmp/out.unitypackage'] }, ctx),
    ).rejects.toThrow('extraArgs');

    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-unity-outside-'));
    tempDirs.push(outsideDir);
    symlinkSync(outsideDir, path.join(dir, 'Assets', 'EscapeLink'));
    expect(() => resolveInsideWorkspace(dir, 'Assets/EscapeLink/pwn.cs')).toThrow('工作区');

    const logRead = await tools.read_editor_logs({ logPath: '.reeve/unity-test.log' }, ctx);
    expect(logRead.found).toBe(true);
    expect(logRead.compileErrors[0].text).toContain('error CS1002');
  });

  it('纯解析辅助函数对边界输入表现稳健', () => {
    expect(parseProjectVersionText('m_EditorVersion: 6000.0.10f1')).toEqual({
      editorVersion: '6000.0.10f1',
      editorVersionWithRevision: '',
    });
    expect(analyzeUnityPackages({ dependencies: { 'com.unity.render-pipelines.high-definition': '16.0.0' } }).renderPipeline).toBe('HDRP (16.0.0)');
    expect(parseNUnitTestResultsXml('<empty/>').parsed).toBe(false);
    expect(parseUnityEditorLog('NullReferenceException: Object reference not set').exceptionCount).toBe(1);
    expect(parseUnityYamlScene('', new Map()).totalGameObjects).toBe(0);
  });

  it('右侧栏插槽首屏可直接展示工程版本/管线，且 probe 扫描编辑器与完整性结果正常', async () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-unity-empty-'));
    tempDirs.push(emptyDir);
    const emptyRender = await slots.panel.render({ project: { id: 'p-empty', rootPath: emptyDir }, state: {} });
    expect(emptyRender.badgeText).toBe('未识别工程');

    const dir = createTempUnityProject();
    const ctx = { project: { id: 'p-unity', rootPath: dir }, state: {} };
    const initRender = await slots.panel.render(ctx);
    expect(initRender.badgeText).toBe('已识别工程');
    expect(JSON.stringify(initRender.view)).toContain('2022.3.42f1');
    expect(JSON.stringify(initRender.view)).toContain('URP (14.0.11)');

    const okProbe = await slots.panel.action('probe', {}, ctx);
    expect(okProbe.badgeText).toBe('检查通过');
    expect(okProbe.state.lastProbe.ok).toBe(true);
    expect(okProbe.state.lastProbe.lintIssueCount).toBe(0);

    // 注入孤立 .meta 触发完整性告警徽标
    writeFileSync(
      path.join(dir, 'Assets', 'Scripts', 'Orphan.cs.meta'),
      'fileFormatVersion: 2\nguid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n',
    );
    const warnProbe = await slots.panel.action('probe', {}, ctx);
    expect(warnProbe.badgeText).toBe('发现告警');
    expect(warnProbe.state.lastProbe.lintIssueCount).toBeGreaterThan(0);
  });

  it('拦截 .reeve/unity.json 悬空符号链接写入逃逸', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-unity-sym-ws-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-unity-sym-out-'));
    tempDirs.push(ws, outside);
    mkdirSync(path.join(ws, '.reeve'), { recursive: true });
    const danglingTarget = path.join(outside, 'nonexistent-unity.json');
    symlinkSync(danglingTarget, path.join(ws, '.reeve', 'unity.json'));

    expect(() => resolveInsideWorkspace(ws, '.reeve/unity.json')).toThrow('符号链接');
    await expect(saveProjectUnityConfig(ws, { projectSubDir: 'game' })).rejects.toThrow('符号链接');
    expect(existsSync(danglingTarget)).toBe(false);
  });
});
