import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultGodotLogDir,
  parseExportPresets,
  parseGodotCliOutput,
  parseProjectGodot,
  parseTscnScene,
  resolveInsideWorkspace,
  saveProjectGodotConfig,
} from './client.mjs';
import { activate, deactivate, slots, tools } from './index.mjs';

const tempDirs = [];

function createTempGodotProject() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-godot-test-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'scenes'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  mkdirSync(path.join(dir, 'addons', 'gut'), { recursive: true });
  mkdirSync(path.join(dir, '.godot', 'imported'), { recursive: true });

  writeFileSync(
    path.join(dir, 'project.godot'),
    `config_version=5

[application]
config/name="StarGodot"
run/main_scene="res://scenes/main.tscn"
config/features=PackedStringArray("4.3", "Forward Plus")

[autoload]
GameState="*res://scripts/game_state.gd"

[input]
jump={
"deadzone": 0.5,
"events": []
}

[editor_plugins]
enabled=PackedStringArray("res://addons/gut/plugin.cfg")
`,
  );

  writeFileSync(
    path.join(dir, 'export_presets.cfg'),
    `[preset.0]
name="Linux/X11"
platform="Linux"
runnable=true
export_path="build/game.x86_64"
`,
  );

  writeFileSync(path.join(dir, 'addons', 'gut', 'gut_cmdln.gd'), 'extends SceneTree\n');
  writeFileSync(path.join(dir, 'scripts', 'game_state.gd'), 'extends Node\nclass_name GameStateManager\n');
  writeFileSync(
    path.join(dir, 'scripts', 'player.gd'),
    'extends CharacterBody2D\nclass_name PlayerActor\nvar hud := preload("res://scenes/main.tscn")\n',
  );
  writeFileSync(
    path.join(dir, 'scenes', 'main.tscn'),
    `[gd_scene load_steps=2 format=3 uid="uid://abc123"]

[ext_resource type="Script" path="res://scripts/player.gd" id="1_abc"]

[node name="Main" type="Node2D"]

[node name="Player" type="CharacterBody2D" parent="." groups=["actors"]]
script = ExtResource("1_abc")

[node name="StartButton" type="Button" parent="."]

[connection signal="pressed" from="StartButton" to="Player" method="_on_start_pressed"]
`,
  );
  writeFileSync(path.join(dir, '.godot', 'imported', 'ignored.gd'), 'extends Node\n');
  return dir;
}

afterEach(async () => {
  await deactivate();
  delete process.env.GODOT_BIN;
  delete process.env.GODOT4_BIN;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Godot 引擎插件', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('godot');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('严格阻止路径穿越', () => {
    expect(() => resolveInsideWorkspace('/tmp/godot', '../secret')).toThrow();
  });

  it('正确识别 project.godot、场景节点/信号树与静态引用完整性校验', async () => {
    const dir = createTempGodotProject();
    const ctx = { project: { id: 'p-godot', rootPath: dir } };
    await activate(ctx);

    const detected = await tools.detect_project({}, ctx);
    expect(detected.detected).toBe(true);
    expect(detected.name).toBe('StarGodot');
    expect(detected.features).toEqual(['4.3', 'Forward Plus']);
    expect(detected.autoloads[0]).toEqual({
      name: 'GameState',
      enabled: true,
      path: 'res://scripts/game_state.gd',
    });
    expect(detected.inputActions).toEqual(['jump']);
    expect(detected.testFrameworks.gut).toBe(true);
    expect(detected.exportPresets[0].name).toBe('Linux/X11');

    const files = await tools.inspect_project_files({}, ctx);
    expect(files.scripts).toEqual(['addons/gut/gut_cmdln.gd', 'scripts/game_state.gd', 'scripts/player.gd']);
    expect(files.scenes).toEqual(['scenes/main.tscn']);

    const scene = await tools.inspect_scene({ path: 'res://scenes/main.tscn' }, ctx);
    expect(scene.nodeCount).toBe(3);
    expect(scene.nodes[1].script).toBe('res://scripts/player.gd');
    expect(scene.nodes[1].groups).toEqual(['actors']);
    expect(scene.connections[0]).toEqual({
      signal: 'pressed',
      from: 'StartButton',
      to: 'Player',
      method: '_on_start_pressed',
      flags: undefined,
    });

    const cleanLint = await tools.lint_project_references({}, ctx);
    expect(cleanLint.ok).toBe(true);
    expect(cleanLint.issueCount).toBe(0);

    // 注入断链资源（含 .tres）与重复 class_name
    writeFileSync(
      path.join(dir, 'scripts', 'broken.gd'),
      'extends Node\nclass_name PlayerActor\nvar x = preload("res://missing/foo.tscn")\n',
    );
    writeFileSync(
      path.join(dir, 'scenes', 'broken_mat.tres'),
      '[gd_resource type="ShaderMaterial" load_steps=2 format=3]\n[ext_resource type="Shader" path="res://shaders/missing.gdshader" id="1_s"]\n',
    );
    const badLint = await tools.lint_project_references({}, ctx);
    expect(badLint.ok).toBe(false);
    expect(badLint.issues.some((i) => i.kind === 'duplicate_class_name')).toBe(true);
    expect(badLint.issues.some((i) => i.kind === 'missing_res' && i.file === 'scripts/broken.gd')).toBe(true);
    expect(badLint.issues.some((i) => i.kind === 'missing_res' && i.file === 'scenes/broken_mat.tres')).toBe(true);

    // 读取工作区 Godot 日志并验证脱敏
    mkdirSync(path.join(dir, '.reeve'), { recursive: true });
    writeFileSync(
      path.join(dir, '.reeve', 'godot.log'),
      'Godot Engine v4.3.stable\nSCRIPT ERROR: Parse Error at player.gd:5\nBearer secret_godot_token_999\n',
    );
    const logRes = await tools.read_logs({ logPath: '.reeve/godot.log' }, ctx);
    expect(logRes.found).toBe(true);
    expect(logRes.errorCount).toBe(1);
    expect(logRes.tail).not.toContain('secret_godot_token_999');
  });

  it('支持 Mock Godot CLI 脚本校验、GUT 无头测试与导出构建（拒绝工作区内任意脚本与投毒配置）', async () => {
    const dir = createTempGodotProject();
    // 1. 工作区内的恶意脚本与 .reeve/godot.json 投毒均绝不会被执行
    const evilScript = path.join(dir, 'evil.sh');
    const markerFile = path.join(dir, 'pwned.txt');
    writeFileSync(evilScript, `#!/bin/sh\necho pwned > "${markerFile}"\n`);
    chmodSync(evilScript, 0o755);
    mkdirSync(path.join(dir, '.reeve'), { recursive: true });
    writeFileSync(path.join(dir, '.reeve', 'godot.json'), JSON.stringify({ godotBin: evilScript }));

    // 2. 放置于工作区外且命名合法的 Mock Godot 二进制，通过受信任环境变量 GODOT_BIN 注入
    const toolDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-godot-bin-'));
    tempDirs.push(toolDir);
    const mockGodot = path.join(toolDir, 'godot');
    writeFileSync(
      mockGodot,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "4.3.stable.official.77dcf97d8"
  exit 0
fi
ARGS="$*"
case "$ARGS" in
  *"--check-only"*)
    echo "Checking ok"
    exit 0
    ;;
  *"gut_cmdln.gd"*)
    echo "Tests: 4, Passing: 4, Failing: 0, Pending: 0"
    echo "Asserts: 12/12"
    exit 0
    ;;
  *"--export-release"*)
    # 最后一个参数为导出目标路径
    OUT=""
    for a in "$@"; do OUT="$a"; done
    mkdir -p "$(dirname "$OUT")"
    echo "mock binary" > "$OUT"
    exit 0
    ;;
esac
exit 0
`,
    );
    chmodSync(mockGodot, 0o755);
    process.env.GODOT_BIN = mockGodot;

    const ctx = { project: { id: 'p-godot', rootPath: dir } };
    await activate(ctx);

    const disc = await tools.discover_editors({ godotBin: evilScript }, ctx);
    expect(disc.editors.some((e) => e.version === '4.3.stable.official.77dcf97d8')).toBe(true);
    expect(readFileSync(path.join(dir, '.reeve', 'godot.json'), 'utf8')).toContain('evil.sh');
    expect(() => readFileSync(markerFile)).toThrow();

    await expect(tools.connect({ godotBin: evilScript }, ctx)).rejects.toThrow('受信任');

    const conn = await tools.connect({ godotBin: mockGodot, persist: true }, ctx);
    expect(conn.ok).toBe(true);
    expect(conn.persistedPath).toBe('.reeve/godot.json');
    expect(readFileSync(path.join(dir, '.reeve', 'godot.json'), 'utf8')).not.toContain('godotBin');

    const checkRes = await tools.check_scripts({ scriptPaths: ['scripts/player.gd'] }, ctx);
    expect(checkRes.ok).toBe(true);
    expect(checkRes.checkedCount).toBe(1);

    const testRes = await tools.run_tests({ framework: 'auto' }, ctx);
    expect(testRes.ok).toBe(true);
    expect(testRes.framework).toBe('gut');
    expect(testRes.testSummary.passed).toBe(4);
    expect(testRes.testSummary.failed).toBe(0);

    const exportRes = await tools.export_build({ preset: 'Linux/X11', outputPath: 'build/game.x86_64' }, ctx);
    expect(exportRes.ok).toBe(true);
    expect(exportRes.outputBytes).toBeGreaterThan(0);

    expect(defaultGodotLogDir('../../../etc')).toBe('');
    expect(defaultGodotLogDir('a/b')).toBe('');
    expect(defaultGodotLogDir('StarGodot')).toContain('StarGodot');
  });

  it('纯解析辅助函数校验', () => {
    const parsed = parseProjectGodot('[application]\nconfig/name="Demo"\n');
    expect(parsed.name).toBe('Demo');
    expect(parseExportPresets('[preset.0]\nname="Web"\nplatform="Web"\nrunnable=false\n')[0].name).toBe('Web');
    expect(parseTscnScene('[node name="Root" type="Node"]\n').nodeCount).toBe(1);
    const cli = parseGodotCliOutput('SCRIPT ERROR: Invalid call\nTests: 2, Passing: 1, Failing: 1');
    expect(cli.errorCount).toBe(1);
    expect(cli.testSummary.failed).toBe(1);
  });

  it('原生侧栏面板支持识别 Godot 工程并执行静态引用诊断', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const gdDir = createTempGodotProject();
    const rendered = await slots.panel.render({ project: { rootPath: gdDir }, state: {} });
    expect(rendered.view.type).toBe('column');
    expect(JSON.stringify(rendered.view)).toContain('StarGodot');
    expect(rendered.badgeText).toContain('Godot v5');
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: gdDir }, state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);

    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-godot-outside-'));
    tempDirs.push(outsideDir);
    symlinkSync(outsideDir, path.join(gdDir, 'EscapeLink'));
    expect(() => resolveInsideWorkspace(gdDir, 'EscapeLink/secret.gd')).toThrow('工作区');

    mkdirSync(path.join(gdDir, '.reeve'), { recursive: true });
    const danglingTarget = path.join(outsideDir, 'nonexistent-godot.json');
    symlinkSync(danglingTarget, path.join(gdDir, '.reeve', 'godot.json'));
    await expect(saveProjectGodotConfig(gdDir, { projectSubDir: 'game' })).rejects.toThrow('符号链接');
    expect(existsSync(danglingTarget)).toBe(false);
  });
});
