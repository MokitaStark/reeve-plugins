import { execFile } from 'node:child_process';
import { constants as fsConstants, existsSync, lstatSync, realpathSync } from 'node:fs';
import { access, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const UE_SKIP_DIRS = new Set([
  '.git',
  '.vs',
  '.idea',
  '.vscode',
  '.reeve',
  'Intermediate',
  'Saved',
  'Binaries',
  'DerivedDataCache',
  'Build',
  'node_modules',
]);

const SECRET_PATTERNS = [
  /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(\b(?:password|passwd|secret|token|api[_-]?key|epic_auth)\s*[=:]\s*)([^\s"',;]+)/gi,
];

/** 脱敏日志与命令输出中的凭据片段。 */
export function redactSecretText(text) {
  let out = String(text || '');
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '$1***');
  }
  return out;
}

function pathExistsOrSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function assertNotDanglingOrOutsideSymlink(targetPath, base) {
  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = realpathSync(targetPath);
    } catch {
      throw new Error('不允许通过悬空或越界符号链接访问项目工作区之外的路径');
    }
    const relTarget = path.relative(base, realTarget);
    if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
      throw new Error('不允许通过符号链接访问项目工作区之外的路径');
    }
  }
}

/** 校验并解析项目工作区内的安全路径，拦截目录穿越、越界与悬空符号链接。 */
function resolveNearestRealpath(targetPath, base) {
  let cursor = path.resolve(targetPath);
  const tail = [];
  while (!pathExistsOrSymlink(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  if (pathExistsOrSymlink(cursor)) {
    assertNotDanglingOrOutsideSymlink(cursor, base);
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

export function resolveInsideWorkspace(rootPath, subPath = '.') {
  const rawBase = path.resolve(rootPath || '.');
  const base = existsSync(rawBase) ? realpathSync(rawBase) : rawBase;
  const raw = String(subPath || '.').trim() || '.';
  if (raw.includes('\0')) {
    throw new Error('路径禁止包含空字节');
  }
  const candidate = path.resolve(base, raw);
  const relCand = path.relative(base, candidate);
  if (relCand.startsWith('..') || path.isAbsolute(relCand)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  const resolved = resolveNearestRealpath(candidate, base);
  assertNotDanglingOrOutsideSymlink(candidate, base);
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  return {
    base,
    resolved,
    relative: rel ? rel.split(path.sep).join('/') : '.',
  };
}

async function pathExists(targetPath) {
  try {
    await access(targetPath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function isExecutableFile(targetPath) {
  try {
    const info = await stat(targetPath);
    if (!info.isFile()) return false;
    if (process.platform !== 'win32') {
      await access(targetPath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function defaultUEPlatform() {
  if (process.platform === 'darwin') return 'Mac';
  if (process.platform === 'win32') return 'Win64';
  return 'Linux';
}

/** 判断候选路径（含符号链接解引用）是否位于项目工作区内。 */
export async function isPathInsideRoot(candidatePath, projectRoot) {
  if (!projectRoot || !candidatePath) return false;
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedCandidate = path.resolve(candidatePath);
  const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
  const realCandidate = await realpath(resolvedCandidate).catch(() => resolvedCandidate);
  const relResolved = path.relative(resolvedRoot, resolvedCandidate);
  if (!relResolved.startsWith('..') && !path.isAbsolute(relResolved)) {
    return true;
  }
  const relReal = path.relative(realRoot, realCandidate);
  return !relReal.startsWith('..') && !path.isAbsolute(relReal);
}

/** 读取项目 `.reeve/unreal.json`（安全起见忽略工作区内配置的可执行引擎路径）。 */
export async function loadProjectUEConfig(projectRoot) {
  if (!projectRoot) return {};
  try {
    const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/unreal.json').resolved;
    const parsed = JSON.parse(await readFile(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      projectSubDir: typeof parsed.projectSubDir === 'string' ? parsed.projectSubDir : '',
    };
  } catch {
    return {};
  }
}

/** 保存项目 `.reeve/unreal.json`（仅持久化工程子目录，禁止写入引擎可执行根目录）。 */
export async function saveProjectUEConfig(projectRoot, config) {
  if (!projectRoot) throw new Error('缺少项目工作区路径');
  const { base, resolved: reeveDir } = resolveInsideWorkspace(projectRoot, '.reeve');
  await mkdir(reeveDir, { recursive: true });
  const realDir = await realpath(reeveDir);
  const relDir = path.relative(base, realDir);
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new Error('目标目录符号链接越界，拒绝保存 UE 配置');
  }
  const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/unreal.json').resolved;
  assertNotDanglingOrOutsideSymlink(cfgPath, base);
  const safeCfg = {
    projectSubDir: typeof config?.projectSubDir === 'string' ? config.projectSubDir : '',
  };
  await writeFile(cfgPath, JSON.stringify(safeCfg, null, 2) + '\n', 'utf8');
  return '.reeve/unreal.json';
}

/** 在工作区根目录或一级子目录定位 `*.uproject` 工程。 */
export async function locateUEProjectRoot(projectRoot, subDir = '') {
  if (!projectRoot) {
    throw new Error('当前项目未配置工作区根目录');
  }
  const candidates = [];
  if (subDir) {
    candidates.push(resolveInsideWorkspace(projectRoot, subDir));
  } else {
    candidates.push(resolveInsideWorkspace(projectRoot, '.'));
    const entries = await readdir(path.resolve(projectRoot), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || UE_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }
      candidates.push(resolveInsideWorkspace(projectRoot, entry.name));
    }
  }

  for (const candidate of candidates) {
    const entries = await readdir(candidate.resolved, { withFileTypes: true }).catch(() => []);
    const uproject = entries.find((e) => e.isFile() && e.name.toLowerCase().endsWith('.uproject'));
    if (uproject) {
      return {
        ...candidate,
        uprojectName: uproject.name,
        uprojectPath: path.join(candidate.resolved, uproject.name),
      };
    }
  }
  return null;
}

/** 解析 UE INI 文件（支持 `+`/`-`/`.` 数组前缀）。 */
export function parseUEIni(rawText) {
  const sections = {};
  let currentSection = '';
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      if (!sections[currentSection]) sections[currentSection] = {};
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0 || !currentSection) continue;
    let key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    const isArrayOp = key.startsWith('+') || key.startsWith('-') || key.startsWith('.') || key.startsWith('!');
    if (isArrayOp) key = key.slice(1).trim();
    if (isArrayOp) {
      if (!Array.isArray(sections[currentSection][key])) sections[currentSection][key] = [];
      sections[currentSection][key].push(val);
    } else {
      sections[currentSection][key] = val;
    }
  }
  return sections;
}

function extractQuotedTokens(block) {
  const tokens = [];
  const re = /"([^"]+)"/g;
  let m;
  while ((m = re.exec(String(block || ''))) !== null) {
    tokens.push(m[1]);
  }
  return tokens;
}

/** 解析 UE C# `.Build.cs` 模块依赖与关键构建标志。 */
export function parseBuildCs(rawText, filePath = '') {
  const text = String(rawText || '');
  const collectModules = (prop) => {
    const out = new Set();
    const re = new RegExp(`${prop}\\.(?:AddRange\\s*\\(\\s*new\\s+string\\[\\]\\s*\\{([\\s\\S]*?)\\}\\s*\\)|Add\\s*\\(([^)]*)\\))`, 'g');
    let m;
    while ((m = re.exec(text)) !== null) {
      for (const tok of extractQuotedTokens(m[1] || m[2] || '')) {
        out.add(tok);
      }
    }
    return [...out];
  };

  const classMatch = text.match(/class\s+([A-Za-z0-9_]+)\s*:\s*ModuleRules/);
  const pchMatch = text.match(/PCHUsage\s*=\s*PCHUsageMode\.([A-Za-z0-9_]+)/);
  return {
    moduleName: classMatch ? classMatch[1] : path.basename(filePath, '.Build.cs'),
    path: filePath,
    pchUsage: pchMatch ? pchMatch[1] : '',
    publicDependencies: collectModules('PublicDependencyModuleNames'),
    privateDependencies: collectModules('PrivateDependencyModuleNames'),
    dynamicallyLoadedModules: collectModules('DynamicallyLoadedModuleNames'),
  };
}

/** 解析 UE C# `.Target.cs` 配置。 */
export function parseTargetCs(rawText, filePath = '') {
  const text = String(rawText || '');
  const classMatch = text.match(/class\s+([A-Za-z0-9_]+)\s*:\s*TargetRules/);
  const typeMatch = text.match(/Type\s*=\s*TargetType\.([A-Za-z0-9_]+)/);
  const buildSettingsMatch = text.match(/DefaultBuildSettings\s*=\s*BuildSettingsVersion\.([A-Za-z0-9_]+)/);
  const includeOrderMatch = text.match(/IncludeOrderVersion\s*=\s*EngineIncludeOrderVersion\.([A-Za-z0-9_]+)/);
  const baseName = path.basename(filePath, '.Target.cs');
  return {
    targetName: classMatch ? classMatch[1].replace(/Target$/, '') || baseName : baseName,
    path: filePath,
    type: typeMatch ? typeMatch[1] : '',
    defaultBuildSettings: buildSettingsMatch ? buildSettingsMatch[1] : '',
    includeOrderVersion: includeOrderMatch ? includeOrderMatch[1] : '',
  };
}

/** 检查指定 Unreal Engine 根目录下的工具链与版本信息。 */
export async function inspectUnrealEngineRoot(engineRoot, source = 'discovered') {
  const resolved = path.resolve(engineRoot);
  const buildVersionPath = path.join(resolved, 'Engine', 'Build', 'Build.version');
  let versionInfo = null;
  if (await pathExists(buildVersionPath)) {
    try {
      const v = JSON.parse(await readFile(buildVersionPath, 'utf8'));
      versionInfo = {
        major: v.MajorVersion,
        minor: v.MinorVersion,
        patch: v.PatchVersion,
        versionString: `${v.MajorVersion}.${v.MinorVersion}.${v.PatchVersion}`,
        shortVersion: `${v.MajorVersion}.${v.MinorVersion}`,
        branchName: v.BranchName || '',
      };
    } catch {
      // 忽略损坏的 Build.version
    }
  }

  const platformSub = process.platform === 'win32' ? 'Win64' : process.platform === 'darwin' ? 'Mac' : 'Linux';
  const scriptExt = process.platform === 'win32' ? '.bat' : '.sh';
  const editorCandidates = process.platform === 'win32'
    ? [
        path.join(resolved, 'Engine', 'Binaries', 'Win64', 'UnrealEditor-Cmd.exe'),
        path.join(resolved, 'Engine', 'Binaries', 'Win64', 'UE4Editor-Cmd.exe'),
      ]
    : [
        path.join(resolved, 'Engine', 'Binaries', platformSub, 'UnrealEditor-Cmd'),
        path.join(resolved, 'Engine', 'Binaries', platformSub, 'UE4Editor-Cmd'),
      ];

  let editorCmdPath = '';
  for (const c of editorCandidates) {
    if (await isExecutableFile(c)) {
      editorCmdPath = c;
      break;
    }
  }

  const buildScript = path.join(resolved, 'Engine', 'Build', 'BatchFiles', platformSub, `Build${scriptExt}`);
  const buildRootBat = path.join(resolved, 'Engine', 'Build', 'BatchFiles', `Build${scriptExt}`);
  const uatScript = path.join(resolved, 'Engine', 'Build', 'BatchFiles', `RunUAT${scriptExt}`);

  let buildToolPath = '';
  if (await pathExists(buildScript)) buildToolPath = buildScript;
  else if (await pathExists(buildRootBat)) buildToolPath = buildRootBat;

  const uatPath = (await pathExists(uatScript)) ? uatScript : '';

  if (!versionInfo && !editorCmdPath && !buildToolPath && !uatPath) {
    return null;
  }

  return {
    engineRoot: resolved,
    source,
    version: versionInfo,
    editorCmdPath,
    buildToolPath,
    uatPath,
  };
}

function epicLauncherInstalledPaths() {
  if (process.platform === 'win32') {
    return [path.join(process.env.ProgramData || 'C:\\ProgramData', 'Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat')];
  }
  if (process.platform === 'darwin') {
    return [
      '/Users/Shared/Epic/UnrealEngineLauncher/LauncherInstalled.dat',
      path.join(os.homedir(), 'Library', 'Application Support', 'Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat'),
    ];
  }
  return [];
}

/** 跨平台发现本机 Unreal Engine 4/5 安装目录（仅探测受信任环境变量、Epic Launcher 与标准安装目录）。 */
export async function discoverUnrealEngines(_unusedOverrideRoot = '', options = {}) {
  const candidates = [];
  if (process.env.UE_ENGINE_ROOT) candidates.push({ root: process.env.UE_ENGINE_ROOT, source: 'env:UE_ENGINE_ROOT' });
  if (process.env.UNREAL_ENGINE_ROOT) candidates.push({ root: process.env.UNREAL_ENGINE_ROOT, source: 'env:UNREAL_ENGINE_ROOT' });

  const launcherFiles = options.launcherInstalledPath
    ? [options.launcherInstalledPath]
    : epicLauncherInstalledPaths();
  for (const datPath of launcherFiles) {
    if (!(await pathExists(datPath))) continue;
    try {
      const parsed = JSON.parse(await readFile(datPath, 'utf8'));
      const list = Array.isArray(parsed?.InstallationList) ? parsed.InstallationList : [];
      for (const item of list) {
        if (item?.InstallLocation && /^UE[_-]/i.test(String(item.AppName || ''))) {
          candidates.push({ root: item.InstallLocation, source: 'epic-launcher:dat' });
        }
      }
    } catch {
      // 忽略无效的 LauncherInstalled.dat
    }
  }

  const scanEpicDir = async (dir, source) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isDirectory() && /^UE[_-]?/i.test(e.name)) {
        candidates.push({ root: path.join(dir, e.name), source });
      }
    }
  };

  if (process.platform === 'darwin') {
    await scanEpicDir('/Users/Shared/Epic Games', 'epic-launcher');
  } else if (process.platform === 'win32') {
    await scanEpicDir('C:\\Program Files\\Epic Games', 'epic-launcher');
    await scanEpicDir('D:\\Program Files\\Epic Games', 'epic-launcher');
  } else {
    const home = os.homedir();
    if (home) {
      const homeEntries = await readdir(home, { withFileTypes: true }).catch(() => []);
      for (const e of homeEntries) {
        if (e.isDirectory() && /^UnrealEngine/i.test(e.name)) {
          candidates.push({ root: path.join(home, e.name), source: 'home-dir' });
        }
      }
    }
    await scanEpicDir('/opt', 'opt-dir');
  }

  const seen = new Set();
  const engines = [];
  const projectRoot = options.projectRoot || '';
  for (const item of candidates) {
    const resolved = path.resolve(item.root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (await isPathInsideRoot(resolved, projectRoot)) continue;
    const inspected = await inspectUnrealEngineRoot(resolved, item.source);
    if (inspected) engines.push(inspected);
  }
  return engines;
}

/** 扫描 UE 工程的 Source/Plugins/Content 结构（跳过 Intermediate/Saved/Binaries/DerivedDataCache）。 */
export async function scanUEModulesAndAssets(ueRoot, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 150, 1), 500);
  const includeContentMaps = options.includeContentMaps !== false;

  const buildFiles = [];
  const targetFiles = [];
  const plugins = [];
  const cppFiles = [];
  const maps = [];
  let uassetCount = 0;

  const queue = [ueRoot];
  let visitedDirs = 0;
  while (queue.length > 0 && visitedDirs < 2000) {
    const dirPath = queue.shift();
    visitedDirs++;
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (UE_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        queue.push(path.join(dirPath, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const fullPath = path.join(dirPath, entry.name);
      const rel = path.relative(ueRoot, fullPath).split(path.sep).join('/');
      const lower = entry.name.toLowerCase();

      if (lower.endsWith('.build.cs')) {
        const raw = await readFile(fullPath, 'utf8').catch(() => '');
        buildFiles.push(parseBuildCs(raw, rel));
      } else if (lower.endsWith('.target.cs')) {
        const raw = await readFile(fullPath, 'utf8').catch(() => '');
        targetFiles.push(parseTargetCs(raw, rel));
      } else if (lower.endsWith('.uplugin')) {
        try {
          const parsed = JSON.parse(await readFile(fullPath, 'utf8'));
          plugins.push({
            path: rel,
            friendlyName: parsed.FriendlyName || path.basename(rel, '.uplugin'),
            versionName: parsed.VersionName || '',
            enabledByDefault: parsed.EnabledByDefault,
            modules: Array.isArray(parsed.Modules) ? parsed.Modules.map((m) => m.Name) : [],
          });
        } catch {
          plugins.push({ path: rel, parseError: true });
        }
      } else if (lower.endsWith('.h') || lower.endsWith('.hpp') || lower.endsWith('.cpp') || lower.endsWith('.cc')) {
        if (cppFiles.length < limit) cppFiles.push(rel);
      } else if (lower.endsWith('.umap')) {
        if (includeContentMaps && maps.length < limit) maps.push(rel);
      } else if (lower.endsWith('.uasset')) {
        uassetCount++;
      }
    }
  }

  buildFiles.sort((a, b) => a.path.localeCompare(b.path));
  targetFiles.sort((a, b) => a.path.localeCompare(b.path));
  plugins.sort((a, b) => a.path.localeCompare(b.path));
  cppFiles.sort();
  maps.sort();

  return {
    modules: buildFiles,
    targets: targetFiles,
    plugins,
    cppFiles,
    maps,
    uassetCount,
  };
}

/** 静态检查 UE 工程完整性（模块 Build.cs 对齐、默认地图存在性、UHT generated.h 规则）。 */
export async function lintUEProjectIntegrity(ueRoot, uprojectPath) {
  const issues = [];
  const uproject = JSON.parse(await readFile(uprojectPath, 'utf8'));
  const scanned = await scanUEModulesAndAssets(ueRoot, { includeContentMaps: false, limit: 500 });
  const buildModuleNames = new Set(scanned.modules.map((m) => m.moduleName));

  for (const mod of Array.isArray(uproject.Modules) ? uproject.Modules : []) {
    if (mod?.Name && !buildModuleNames.has(mod.Name)) {
      issues.push({
        severity: 'error',
        kind: 'missing_module_build_cs',
        file: path.basename(uprojectPath),
        target: mod.Name,
        message: `.uproject 声明的模块 "${mod.Name}" 缺少对应的 ${mod.Name}.Build.cs`,
      });
    }
  }

  const engineIniRaw = await readFile(path.join(ueRoot, 'Config', 'DefaultEngine.ini'), 'utf8').catch(() => '');
  const engineIni = parseUEIni(engineIniRaw);
  const mapsSec = engineIni['/Script/EngineSettings.GameMapsSettings'] || {};
  for (const key of ['GameDefaultMap', 'EditorStartupMap']) {
    const val = String(mapsSec[key] || '').trim();
    if (!val.startsWith('/Game/')) continue;
    const assetRel = val.slice('/Game/'.length).split('.')[0];
    if (!assetRel) continue;
    const mapDiskPath = path.join(ueRoot, 'Content', `${assetRel}.umap`);
    if (!(await pathExists(mapDiskPath))) {
      issues.push({
        severity: 'warning',
        kind: 'missing_startup_map',
        file: 'Config/DefaultEngine.ini',
        target: val,
        message: `${key} 指向的关卡文件不存在: Content/${assetRel}.umap`,
      });
    }
  }

  let checkedHeaders = 0;
  for (const rel of scanned.cppFiles) {
    if (!rel.endsWith('.h') && !rel.endsWith('.hpp')) continue;
    checkedHeaders++;
    const fullPath = path.join(ueRoot, rel);
    const raw = await readFile(fullPath, 'utf8').catch(() => '');
    const hasReflectMacro = /\b(UCLASS|USTRUCT|UENUM|UINTERFACE)\s*\(/.test(raw);
    if (!hasReflectMacro) continue;

    const baseName = path.basename(rel, path.extname(rel));
    const expectedGenInclude = `${baseName}.generated.h`;
    const includes = [...raw.matchAll(/^\s*#\s*include\s+["<]([^">]+)[">]/gm)].map((m) => m[1]);
    const genIndex = includes.findIndex((inc) => inc.toLowerCase() === expectedGenInclude.toLowerCase());
    if (genIndex === -1) {
      issues.push({
        severity: 'error',
        kind: 'missing_generated_h',
        file: rel,
        target: expectedGenInclude,
        message: `使用 UHT 反射宏的头文件缺少 #include "${expectedGenInclude}"`,
      });
    } else if (genIndex !== includes.length - 1) {
      issues.push({
        severity: 'error',
        kind: 'generated_h_not_last',
        file: rel,
        target: expectedGenInclude,
        message: `UHT 要求 #include "${expectedGenInclude}" 必须位于头文件所有 #include 的最后一条`,
      });
    }

    if (/\b(UCLASS|USTRUCT|UINTERFACE)\s*\(/.test(raw) && !/\bGENERATED_(?:BODY|UCLASS_BODY|USTRUCT_BODY)\s*\(/.test(raw)) {
      issues.push({
        severity: 'error',
        kind: 'missing_generated_body',
        file: rel,
        message: `声明了 UCLASS/USTRUCT/UINTERFACE 但缺少 GENERATED_BODY() 宏`,
      });
    }
  }

  return {
    checkedModules: Array.isArray(uproject.Modules) ? uproject.Modules.length : 0,
    checkedHeaders,
    issueCount: issues.length,
    ok: !issues.some((i) => i.severity === 'error'),
    issues,
  };
}

/** 解析 UE 日志或编译输出中的错误、警告、Ensure 与 Automation 结果。 */
export function parseUELog(rawText, tailLines = 120) {
  const lines = String(rawText || '').split(/\r?\n/);
  const errors = [];
  const warnings = [];
  const ensures = [];
  const automationSummary = [];

  for (let i = 0; i < lines.length; i++) {
    const line = redactSecretText(lines[i]);
    if (/Ensure condition failed/i.test(line)) {
      if (ensures.length < 40) ensures.push({ line: i + 1, text: line.trim() });
    } else if (/LogCompile:\s*Error:|:\s*error\s+[A-Z]*\d+|Fatal error:|Error:\s+/i.test(line)) {
      if (errors.length < 100) errors.push({ line: i + 1, text: line.trim() });
    } else if (/LogAutomationController:.*(?:Test Completed|Success|Fail|Result=)/i.test(line)) {
      if (automationSummary.length < 100) automationSummary.push({ line: i + 1, text: line.trim() });
    } else if (/:\s*warning[:\s]|Log.*:\s*Warning:/i.test(line)) {
      if (warnings.length < 60) warnings.push({ line: i + 1, text: line.trim() });
    }
  }

  return {
    totalLines: lines.length,
    errorCount: errors.length,
    warningCount: warnings.length,
    ensureCount: ensures.length,
    errors,
    ensures,
    warnings,
    automationSummary,
    tail: lines.slice(-tailLines).map((l) => redactSecretText(l)).join('\n'),
  };
}

/** 解析 UE Automation Report `index.json`。 */
export function parseUEAutomationReport(reportJson) {
  const tests = Array.isArray(reportJson?.tests) ? reportJson.tests : [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failures = [];
  for (const t of tests) {
    const state = String(t?.state || '').toLowerCase();
    if (state === 'success' || state === 'passed') {
      passed++;
    } else if (state === 'fail' || state === 'failed') {
      failed++;
      failures.push({
        name: t.fullTestPath || t.testDisplayName || '(unknown)',
        duration: Number(t.duration) || 0,
        entries: Array.isArray(t.entries) ? t.entries.slice(0, 10) : [],
      });
    } else {
      skipped++;
    }
  }
  return {
    parsed: Boolean(reportJson && Array.isArray(reportJson.tests)),
    succeeded: Number(reportJson?.succeeded ?? passed),
    failed: Number(reportJson?.failed ?? failed),
    notRun: Number(reportJson?.notRun ?? skipped),
    totalDuration: Number(reportJson?.totalDuration) || 0,
    failures,
  };
}

/** 安全执行 UE CLI 工具（UBT / UnrealEditor-Cmd / RunUAT）。 */
export function runUEProcess(binPath, args, cwd, timeoutMs = 240000) {
  const boundedTimeout = Math.min(Math.max(Number(timeoutMs) || 240000, 5000), 600000);
  const startedAt = Date.now();
  const isWinBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(String(binPath || ''));
  let execBin = binPath;
  let execArgs = args;
  let windowsVerbatimArguments = false;
  if (isWinBatch) {
    const tokens = [binPath, ...(Array.isArray(args) ? args : [])].map((v) => String(v));
    for (const token of tokens) {
      if (/[&|<>^%!\r\n"\x00]/.test(token)) {
        return Promise.reject(new Error('Windows 批处理参数包含受限 Shell 元字符，已拒绝执行'));
      }
    }
    const quoted = tokens.map((t) => (/[\s()]/.test(t) ? `"${t}"` : t)).join(' ');
    execBin = process.env.ComSpec || 'cmd.exe';
    execArgs = ['/d', '/s', '/c', `"${quoted}"`];
    windowsVerbatimArguments = true;
  }
  return new Promise((resolve, reject) => {
    execFile(
      execBin,
      execArgs,
      {
        cwd,
        timeout: boundedTimeout,
        maxBuffer: 12 * 1024 * 1024,
        killSignal: 'SIGTERM',
        windowsVerbatimArguments,
      },
      (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') {
          reject(new Error(`未找到 Unreal 可执行文件或脚本: ${binPath}`));
          return;
        }
        const exitCode = err && typeof err.code === 'number' ? err.code : err ? -1 : 0;
        resolve({
          exitCode,
          timedOut: Boolean(err && err.killed),
          durationMs: Date.now() - startedAt,
          stdout: redactSecretText(String(stdout || '')),
          stderr: redactSecretText(String(stderr || '')),
        });
      },
    );
  });
}
