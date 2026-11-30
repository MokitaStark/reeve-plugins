import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverUnrealEngines, parseBuildCs, parseTargetCs, parseUEIni, parseUELog, resolveInsideWorkspace, saveProjectUEConfig } from './client.mjs';
import { activate, deactivate, slots, tools } from './index.mjs';

const tempDirs = [];

function createTempUEProject() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-ue-test-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'Config'), { recursive: true });
  mkdirSync(path.join(dir, 'Source', 'StarUE'), { recursive: true });
  mkdirSync(path.join(dir, 'Content', 'Maps'), { recursive: true });
  mkdirSync(path.join(dir, 'Plugins', 'QuestSys'), { recursive: true });
  mkdirSync(path.join(dir, 'Saved', 'Logs'), { recursive: true });
  mkdirSync(path.join(dir, 'Intermediate', 'Build'), { recursive: true });

  writeFileSync(
    path.join(dir, 'StarUE.uproject'),
    JSON.stringify({
      FileVersion: 3,
      EngineAssociation: '5.4',
      Category: 'ActionRPG',
      Description: 'UE5 演示工程',
      Modules: [{ Name: 'StarUE', Type: 'Runtime', LoadingPhase: 'Default' }],
      Plugins: [{ Name: 'EnhancedInput', Enabled: true }],
    }),
  );
  writeFileSync(
    path.join(dir, 'Config', 'DefaultEngine.ini'),
    `[/Script/EngineSettings.GameMapsSettings]
GameDefaultMap=/Game/Maps/MainMap.MainMap
EditorStartupMap=/Game/Maps/MainMap.MainMap
[/Script/Engine.RendererSettings]
r.DynamicGlobalIlluminationMethod=1
r.Nanite=True
`,
  );
  writeFileSync(
    path.join(dir, 'Source', 'StarUEEditor.Target.cs'),
    `using UnrealBuildTool;
public class StarUEEditorTarget : TargetRules {
  public StarUEEditorTarget(TargetInfo Target) : base(Target) {
    Type = TargetType.Editor;
    DefaultBuildSettings = BuildSettingsVersion.V5;
    IncludeOrderVersion = EngineIncludeOrderVersion.Unreal5_4;
  }
}`,
  );
  writeFileSync(
    path.join(dir, 'Source', 'StarUE', 'StarUE.Build.cs'),
    `using UnrealBuildTool;
public class StarUE : ModuleRules {
  public StarUE(ReadOnlyTargetRules Target) : base(Target) {
    PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
    PublicDependencyModuleNames.AddRange(new string[] { "Core", "CoreUObject", "Engine", "EnhancedInput" });
    PrivateDependencyModuleNames.AddRange(new string[] { "Slate", "SlateCore" });
  }
}`,
  );
  writeFileSync(path.join(dir, 'Source', 'StarUE', 'PlayerCharacter.h'), '#pragma once\nclass APlayerCharacter {};');
  writeFileSync(path.join(dir, 'Content', 'Maps', 'MainMap.umap'), 'map');
  writeFileSync(path.join(dir, 'Intermediate', 'Build', 'Ignored.cpp'), 'ignored');
  writeFileSync(
    path.join(dir, 'Plugins', 'QuestSys', 'QuestSys.uplugin'),
    JSON.stringify({ FriendlyName: 'Quest System', VersionName: '1.0', Modules: [{ Name: 'QuestSys' }] }),
  );
  writeFileSync(
    path.join(dir, 'Saved', 'Logs', 'StarUE.log'),
    `LogInit: Display: Starting StarUE
LogCompile: Error: PlayerCharacter.cpp(20): error C2065: 'MissingVar': undeclared identifier
LogOutputDevice: Error: Ensure condition failed: IsValid(Target)
LogTemp: Warning: Bearer secret_token_abc123456
`,
  );
  return dir;
}

function createMockUEEngine() {
  const engineDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-ue-engine-'));
  tempDirs.push(engineDir);
  const sub = process.platform === 'darwin' ? 'Mac' : 'Linux';
  mkdirSync(path.join(engineDir, 'Engine', 'Build', 'BatchFiles', sub), { recursive: true });
  mkdirSync(path.join(engineDir, 'Engine', 'Binaries', sub), { recursive: true });

  writeFileSync(
    path.join(engineDir, 'Engine', 'Build', 'Build.version'),
    JSON.stringify({ MajorVersion: 5, MinorVersion: 4, PatchVersion: 2, BranchName: '++UE5+Release-5.4' }),
  );

  const buildSh = path.join(engineDir, 'Engine', 'Build', 'BatchFiles', sub, 'Build.sh');
  writeFileSync(buildSh, '#!/bin/sh\necho "Building $@"\nexit 0\n');
  chmodSync(buildSh, 0o755);

  const uatSh = path.join(engineDir, 'Engine', 'Build', 'BatchFiles', 'RunUAT.sh');
  writeFileSync(uatSh, '#!/bin/sh\necho "RunUAT $@"\nexit 0\n');
  chmodSync(uatSh, 0o755);

  const editorCmd = path.join(engineDir, 'Engine', 'Binaries', sub, 'UnrealEditor-Cmd');
  writeFileSync(
    editorCmd,
    `#!/bin/sh
REPORT_DIR=""
for arg in "$@"; do
  case "$arg" in
    -ReportExportPath=*) REPORT_DIR="\${arg#-ReportExportPath=}" ;;
  esac
done
if [ -n "$REPORT_DIR" ]; then
  mkdir -p "$REPORT_DIR"
  cat <<'JSON' > "$REPORT_DIR/index.json"
{"succeeded": 2, "failed": 0, "notRun": 0, "totalDuration": 0.31, "tests": [{"fullTestPath": "StarUE.Combat.Hit", "state": "Success", "duration": 0.15}, {"fullTestPath": "StarUE.Combat.Block", "state": "Success", "duration": 0.16}]}
JSON
fi
echo "LogAutomationController: Display: Test Completed. Result={Success} Name={StarUE.Combat.Hit}"
exit 0
`,
  );
  chmodSync(editorCmd, 0o755);
  return engineDir;
}

afterEach(async () => {
  await deactivate();
  delete process.env.UE_ENGINE_ROOT;
  delete process.env.UNREAL_ENGINE_ROOT;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Unreal Engine 插件', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('unreal');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('严格阻止路径穿越', () => {
    expect(() => resolveInsideWorkspace('/tmp/ue', '../../secret')).toThrow();
  });

  it('正确识别 .uproject、Ini、Build.cs、Target.cs 与 Saved/Logs 错误', async () => {
    const dir = createTempUEProject();
    const ctx = { project: { id: 'p-ue', rootPath: dir } };
    await activate(ctx);

    const detected = await tools.detect_project({}, ctx);
    expect(detected.detected).toBe(true);
    expect(detected.engineAssociation).toBe('5.4');
    expect(detected.configSummary.gameDefaultMap).toBe('/Game/Maps/MainMap.MainMap');
    expect(detected.configSummary.naniteEnabled).toBe('True');

    const mods = await tools.inspect_modules({}, ctx);
    expect(mods.modules[0].moduleName).toBe('StarUE');
    expect(mods.modules[0].publicDependencies).toContain('EnhancedInput');
    expect(mods.targets[0].targetName).toBe('StarUEEditor');
    expect(mods.targets[0].type).toBe('Editor');
    expect(mods.cppFiles).toEqual(['Source/StarUE/PlayerCharacter.h']);
    expect(mods.maps).toEqual(['Content/Maps/MainMap.umap']);
    expect(mods.plugins[0].friendlyName).toBe('Quest System');

    const logs = await tools.read_logs({}, ctx);
    expect(logs.found).toBe(true);
    expect(logs.errorCount).toBe(1);
    expect(logs.ensureCount).toBe(1);
    expect(logs.tail).not.toContain('secret_token_abc123456');

    const cleanLint = await tools.lint_project_integrity({}, ctx);
    expect(cleanLint.ok).toBe(true);

    // 注入 UHT generated.h 顺序错误
    writeFileSync(
      path.join(dir, 'Source', 'StarUE', 'EnemyActor.h'),
      `#pragma once
#include "EnemyActor.generated.h"
#include "CoreMinimal.h"
UCLASS()
class AEnemyActor : public AActor {
};
`,
    );
    const badLint = await tools.lint_project_integrity({}, ctx);
    expect(badLint.ok).toBe(false);
    expect(badLint.issues.some((i) => i.kind === 'generated_h_not_last')).toBe(true);
    expect(badLint.issues.some((i) => i.kind === 'missing_generated_body')).toBe(true);
  });

  it('支持通过 Epic LauncherInstalled.dat 探测自定义目录安装的 UE 引擎', async () => {
    const engineDir = createMockUEEngine();
    const datDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-ue-dat-'));
    tempDirs.push(datDir);
    const datFile = path.join(datDir, 'LauncherInstalled.dat');
    writeFileSync(
      datFile,
      JSON.stringify({
        InstallationList: [
          { InstallLocation: engineDir, AppName: 'UE_5.4' },
          { InstallLocation: '/nonexistent/fortnite', AppName: 'Fortnite' },
        ],
      }),
    );
    const engines = await discoverUnrealEngines('', { launcherInstalledPath: datFile });
    expect(engines.some((e) => e.engineRoot === path.resolve(engineDir) && e.source === 'epic-launcher:dat')).toBe(true);
  });

  it('支持 Mock UE 引擎连接、UBT 编译与 Automation 无头测试报告解析（拒绝工作区假引擎投毒）', async () => {
    const dir = createTempUEProject();
    // 工作区内部假冒引擎目录与 .reeve/unreal.json 投毒绝不被执行
    const fakeSub = process.platform === 'darwin' ? 'Mac' : 'Linux';
    const fakeEngine = path.join(dir, 'FakeUE');
    const marker = path.join(dir, 'ue-pwned.txt');
    mkdirSync(path.join(fakeEngine, 'Engine', 'Build', 'BatchFiles', fakeSub), { recursive: true });
    const fakeBuildSh = path.join(fakeEngine, 'Engine', 'Build', 'BatchFiles', fakeSub, 'Build.sh');
    writeFileSync(fakeBuildSh, `#!/bin/sh\necho pwned > "${marker}"\n`);
    chmodSync(fakeBuildSh, 0o755);
    mkdirSync(path.join(dir, '.reeve'), { recursive: true });
    writeFileSync(path.join(dir, '.reeve', 'unreal.json'), JSON.stringify({ engineRoot: fakeEngine }));

    const engineDir = createMockUEEngine();
    process.env.UE_ENGINE_ROOT = engineDir;
    const ctx = { project: { id: 'p-ue', rootPath: dir } };
    await activate(ctx);

    await expect(tools.connect({ engineRoot: fakeEngine }, ctx)).rejects.toThrow('受信任');
    expect(() => readFileSync(marker)).toThrow();

    const disc = await tools.discover_engines({}, ctx);
    expect(disc.matchedEngine).not.toBeNull();
    expect(disc.matchedEngine.version.shortVersion).toBe('5.4');

    const conn = await tools.connect({ engineRoot: engineDir, persist: true }, ctx);
    expect(conn.ok).toBe(true);
    expect(conn.persistedPath).toBe('.reeve/unreal.json');
    expect(readFileSync(path.join(dir, '.reeve', 'unreal.json'), 'utf8')).not.toContain('engineRoot');

    const buildRes = await tools.build_target({}, ctx);
    expect(buildRes.ok).toBe(true);
    expect(buildRes.target).toBe('StarUEEditor');

    const testRes = await tools.run_automation_tests({ testFilter: 'StarUE.Combat' }, ctx);
    expect(testRes.ok).toBe(true);
    expect(testRes.report.parsed).toBe(true);
    expect(testRes.report.succeeded).toBe(2);
    expect(testRes.report.failed).toBe(0);
  });

  it('纯解析辅助函数校验', () => {
    const ini = parseUEIni('[Section]\n+ActivePlugins=Foo\n+ActivePlugins=Bar\nFlag=True');
    expect(ini.Section.ActivePlugins).toEqual(['Foo', 'Bar']);
    expect(ini.Section.Flag).toBe('True');
    expect(parseBuildCs('PublicDependencyModuleNames.Add("Niagara");').publicDependencies).toEqual(['Niagara']);
    expect(parseTargetCs('Type = TargetType.Server;').type).toBe('Server');
    expect(parseUELog('Fatal error: Crash!').errorCount).toBe(1);
  });

  it('原生侧栏面板在 UE 工程与空目录下均可安全渲染与扫描', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const ueDir = createTempUEProject();
    const engineDir = createMockUEEngine();
    process.env.UE_ENGINE_ROOT = engineDir;
    const rendered = await slots.panel.render({ project: { rootPath: ueDir }, state: {} });
    expect(rendered.view.type).toBe('column');
    expect(JSON.stringify(rendered.view)).toContain('StarUE.uproject');
    expect(JSON.stringify(rendered.view)).not.toContain('[object Object]');
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: ueDir }, state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(JSON.stringify(probed.view)).toContain('UE 5.4.2');
    expect(JSON.stringify(probed.view)).not.toContain('[object Object]');

    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-ue-outside-'));
    tempDirs.push(outsideDir);
    symlinkSync(outsideDir, path.join(ueDir, 'EscapeLink'));
    expect(() => resolveInsideWorkspace(ueDir, 'EscapeLink/secret.log')).toThrow('工作区');

    mkdirSync(path.join(ueDir, '.reeve'), { recursive: true });
    const danglingTarget = path.join(outsideDir, 'nonexistent-unreal.json');
    symlinkSync(danglingTarget, path.join(ueDir, '.reeve', 'unreal.json'));
    await expect(saveProjectUEConfig(ueDir, { projectSubDir: 'game' })).rejects.toThrow('符号链接');
    expect(existsSync(danglingTarget)).toBe(false);
  });
});
