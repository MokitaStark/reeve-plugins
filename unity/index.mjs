import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  analyzeUnityPackages,
  buildUnityGuidMap,
  defaultUnityEditorLogPath,
  discoverUnityEditors,
  lintUnityProjectIntegrity,
  loadProjectUnityConfig,
  locateUnityProjectRoot,
  normalizeUnityEditorPath,
  parseEditorBuildSettings,
  parseNUnitTestResultsXml,
  parseProjectSettingsAsset,
  parseProjectVersionText,
  parseUnityEditorLog,
  parseUnityYamlScene,
  redactSecretText,
  resolveInsideWorkspace,
  runUnityProcess,
  saveProjectUnityConfig,
  scanUnityAssets,
  validateExecuteMethod,
} from './client.mjs';

const VALID_BUILD_TARGETS = new Set([
  'StandaloneWindows',
  'StandaloneWindows64',
  'StandaloneOSX',
  'StandaloneLinux64',
  'iOS',
  'Android',
  'WebGL',
  'WSAPlayer',
  'tvOS',
  'VisionOS',
  'LinuxHeadlessSimulation',
  'Win',
  'Win64',
  'OSXUniversal',
  'Linux64',
]);

async function readLogTailUtf8(filePath, maxBytes = 2 * 1024 * 1024) {
  const info = await stat(filePath).catch(() => null);
  if (!info || !info.isFile()) return null;
  const bytesToRead = Math.min(info.size, maxBytes);
  const start = Math.max(0, info.size - bytesToRead);
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await fh.read(buf, 0, bytesToRead, start);
    return { size: info.size, text: buf.subarray(0, bytesRead).toString('utf8') };
  } finally {
    await fh.close();
  }
}

let pluginContext = null;
let sessionConfig = {};

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

async function getEffectiveConfig(projectRoot, subDirOverride = '') {
  const saved = await loadProjectUnityConfig(projectRoot);
  return {
    editorPath: sessionConfig.editorPath || '',
    projectSubDir: subDirOverride || sessionConfig.projectSubDir || saved.projectSubDir || '',
  };
}

async function requireUnityRoot(projectRoot, subDirOverride = '') {
  const cfg = await getEffectiveConfig(projectRoot, subDirOverride);
  const located = await locateUnityProjectRoot(projectRoot, cfg.projectSubDir);
  if (!located) {
    throw new Error('未在工作区检测到 Unity 工程（缺少 ProjectSettings/ProjectVersion.txt 或 Packages/manifest.json）');
  }
  return { located, cfg };
}

async function resolveEditorBinary(explicitPath, requiredVersion, projectRoot = '') {
  const normalized = await normalizeUnityEditorPath(explicitPath || sessionConfig.editorPath || '');
  const editors = await discoverUnityEditors('', { projectRoot });
  if (normalized) {
    const found = editors.find((e) => path.resolve(e.path) === path.resolve(normalized));
    if (!found) {
      throw new Error(`指定的 Unity Editor 不在受信任安装目录或 UNITY_EDITOR_PATH 白名单中: ${normalized}`);
    }
    return { selected: found, discovered: editors };
  }
  if (editors.length === 0) {
    throw new Error('未在本机发现 Unity Editor，请设置受信任环境变量 UNITY_EDITOR_PATH 或通过 Unity Hub 安装');
  }
  const exact = requiredVersion ? editors.find((e) => e.version === requiredVersion) : null;
  return { selected: exact || editors[0], discovered: editors };
}

/** 插件激活钩子。 */
export async function activate(ctx) {
  pluginContext = ctx || null;
}

/** 插件停用钩子。 */
export async function deactivate() {
  sessionConfig = {};
  pluginContext = null;
}

export const tools = {
  async detect_project(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const cfg = await getEffectiveConfig(projectRoot, args.subDir || '');
    const located = await locateUnityProjectRoot(projectRoot, cfg.projectSubDir);
    if (!located) {
      return {
        detected: false,
        projectRoot,
        message: '未检测到 Unity 工程（未找到 ProjectSettings/ProjectVersion.txt 或 Packages/manifest.json）',
      };
    }

    const unityRoot = located.resolved;
    const versionRaw = await readFile(path.join(unityRoot, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8').catch(() => '');
    const versionInfo = parseProjectVersionText(versionRaw);

    const settingsRaw = await readFile(path.join(unityRoot, 'ProjectSettings', 'ProjectSettings.asset'), 'utf8').catch(() => '');
    const settings = parseProjectSettingsAsset(settingsRaw);

    const buildSettingsRaw = await readFile(path.join(unityRoot, 'ProjectSettings', 'EditorBuildSettings.asset'), 'utf8').catch(() => '');
    const buildScenes = parseEditorBuildSettings(buildSettingsRaw);

    let packageInfo = analyzeUnityPackages({});
    try {
      const manifestRaw = await readFile(path.join(unityRoot, 'Packages', 'manifest.json'), 'utf8');
      packageInfo = analyzeUnityPackages(JSON.parse(manifestRaw));
    } catch {
      // 忽略无效或缺失的 manifest.json
    }

    const rootEntries = await readdir(unityRoot, { withFileTypes: true }).catch(() => []);
    const solutionFiles = rootEntries
      .filter((e) => e.isFile() && (e.name.endsWith('.sln') || e.name.endsWith('.csproj')))
      .map((e) => e.name)
      .sort();

    return {
      detected: true,
      unityProjectDir: located.relative,
      editorVersion: versionInfo.editorVersion,
      editorVersionWithRevision: versionInfo.editorVersionWithRevision,
      productName: settings.productName,
      companyName: settings.companyName,
      bundleVersion: settings.bundleVersion,
      activeInputHandler: settings.activeInputHandler,
      renderPipeline: packageInfo.renderPipeline,
      packages: {
        dependencyCount: packageInfo.dependencyCount,
        hasTestFramework: packageInfo.hasTestFramework,
        hasInputSystem: packageInfo.hasInputSystem,
        hasAddressables: packageInfo.hasAddressables,
        hasNetcode: packageInfo.hasNetcode,
        hasTextMeshPro: packageInfo.hasTextMeshPro,
        dependencies: packageInfo.dependencies,
      },
      buildScenes,
      solutionFiles,
    };
  },

  async discover_editors(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const cfg = await getEffectiveConfig(projectRoot, args.subDir || '');
    const located = await locateUnityProjectRoot(projectRoot, cfg.projectSubDir).catch(() => null);
    let requiredVersion = '';
    if (located) {
      const raw = await readFile(path.join(located.resolved, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8').catch(() => '');
      requiredVersion = parseProjectVersionText(raw).editorVersion;
    }

    const editors = await discoverUnityEditors('', { projectRoot });
    const matched = requiredVersion ? editors.find((e) => e.version === requiredVersion) || null : null;
    return {
      platform: process.platform,
      requiredVersion,
      matchedEditor: matched,
      count: editors.length,
      editors,
    };
  },

  async connect(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    if (args.reset) {
      sessionConfig = {};
      if (args.persist && projectRoot) {
        const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/unity.json').resolved;
        await rm(cfgPath, { force: true });
      }
      return { ok: true, reset: true };
    }

    const next = { ...(await loadProjectUnityConfig(projectRoot)), ...sessionConfig };
    if (args.projectSubDir !== undefined) {
      const target = resolveInsideWorkspace(projectRoot, args.projectSubDir || '.');
      next.projectSubDir = target.relative;
    }
    if (args.editorPath !== undefined) {
      const normalized = await normalizeUnityEditorPath(args.editorPath);
      const found = await discoverUnityEditors('', { projectRoot });
      const matched = found.find((e) => path.resolve(e.path) === path.resolve(normalized));
      if (!matched) {
        throw new Error(`指定的 Unity Editor 不在受信任发现列表或 UNITY_EDITOR_PATH 中: ${args.editorPath}`);
      }
      next.editorPath = matched.path;
    }

    sessionConfig = next;
    let persistedPath = '';
    if (args.persist) {
      persistedPath = await saveProjectUnityConfig(projectRoot, { projectSubDir: next.projectSubDir || '' });
    }
    return {
      ok: true,
      config: next,
      persistedPath: persistedPath || undefined,
    };
  },

  async inspect_assets(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located } = await requireUnityRoot(projectRoot, args.subDir || '');
    const scanned = await scanUnityAssets(located.resolved, {
      kind: args.kind || 'all',
      pathPrefix: args.pathPrefix || '',
      limit: args.limit || 100,
    });
    return {
      unityProjectDir: located.relative,
      ...scanned,
    };
  },

  async inspect_scene_or_prefab(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const fileTarget = resolveInsideWorkspace(projectRoot, args.path);
    const lower = fileTarget.relative.toLowerCase();
    if (!lower.endsWith('.unity') && !lower.endsWith('.prefab')) {
      throw new Error('仅支持解析 .unity 场景或 .prefab 预制体文件');
    }
    const info = await stat(fileTarget.resolved);
    if (!info.isFile()) {
      throw new Error(`目标不是普通文件: ${fileTarget.relative}`);
    }
    if (info.size > 8 * 1024 * 1024) {
      throw new Error('场景或预制体文件超过 8 MB 解析上限（请确认是否为文本序列化 YAML）');
    }
    const raw = await readFile(fileTarget.resolved, 'utf8');
    if (!raw.startsWith('%YAML')) {
      throw new Error('该文件不是文本序列化 YAML（请在 Unity Project Settings → Editor → Asset Serialization 中启用 Force Text）');
    }

    const cfg = await getEffectiveConfig(projectRoot, args.subDir || '');
    const located = await locateUnityProjectRoot(projectRoot, cfg.projectSubDir).catch(() => null);
    const guidMap = located ? await buildUnityGuidMap(located.resolved) : new Map();
    const parsed = parseUnityYamlScene(raw, guidMap, Math.min(Math.max(Number(args.maxObjects) || 200, 1), 1000));

    return {
      path: fileTarget.relative,
      ...parsed,
    };
  },

  async lint_project_integrity(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located } = await requireUnityRoot(projectRoot, args.subDir || '');
    const lint = await lintUnityProjectIntegrity(located.resolved);
    return {
      unityProjectDir: located.relative,
      ...lint,
    };
  },

  async read_editor_logs(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    let targetPath = '';
    let sourceLabel = '';
    if (args.logPath) {
      const checked = resolveInsideWorkspace(projectRoot, args.logPath);
      targetPath = checked.resolved;
      sourceLabel = checked.relative;
    } else {
      targetPath = defaultUnityEditorLogPath();
      sourceLabel = targetPath;
    }

    const tailData = await readLogTailUtf8(targetPath, 2 * 1024 * 1024);
    if (!tailData) {
      return {
        found: false,
        logPath: sourceLabel,
        message: '未找到日志文件',
      };
    }
    const summary = parseUnityEditorLog(tailData.text, Math.min(Math.max(Number(args.tailLines) || 120, 10), 1000));
    return {
      found: true,
      logPath: sourceLabel,
      bytes: tailData.size,
      ...summary,
    };
  },

  async run_tests(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located, cfg } = await requireUnityRoot(projectRoot, args.subDir || '');
    const versionRaw = await readFile(path.join(located.resolved, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8').catch(() => '');
    const requiredVersion = parseProjectVersionText(versionRaw).editorVersion;
    const { selected } = await resolveEditorBinary(args.editorPath || cfg.editorPath || '', requiredVersion, projectRoot);

    const reeveDir = resolveInsideWorkspace(projectRoot, '.reeve').resolved;
    await mkdir(reeveDir, { recursive: true });
    const resultsFile = path.join(reeveDir, 'unity-test-results.xml');
    const logFile = path.join(reeveDir, 'unity-test.log');

    const testPlatform = args.testPlatform === 'PlayMode' ? 'PlayMode' : 'EditMode';
    const cliArgs = [
      '-batchmode',
      '-nographics',
      '-projectPath',
      located.resolved,
      '-runTests',
      '-testPlatform',
      testPlatform,
      '-testResults',
      resultsFile,
      '-logFile',
      logFile,
    ];
    if (args.testFilter) {
      cliArgs.push('-testFilter', String(args.testFilter));
    }
    if (Array.isArray(args.assemblyNames) && args.assemblyNames.length > 0) {
      cliArgs.push('-assemblyNames', args.assemblyNames.map(String).join(';'));
    }

    const execRes = await runUnityProcess(selected.path, cliArgs, located.resolved, args.timeoutMs || 240000);
    const xmlRaw = await readFile(resultsFile, 'utf8').catch(() => '');
    const testReport = xmlRaw ? parseNUnitTestResultsXml(xmlRaw) : { parsed: false };
    const logRaw = await readFile(logFile, 'utf8').catch(() => '');
    const logSummary = logRaw ? parseUnityEditorLog(logRaw, 80) : null;

    return {
      ok: execRes.exitCode === 0 && (!testReport.parsed || testReport.failed === 0),
      editorPath: selected.path,
      unityProjectDir: located.relative,
      testPlatform,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      resultsPath: '.reeve/unity-test-results.xml',
      logPath: '.reeve/unity-test.log',
      testReport,
      logSummary,
      stdout: redactSecretText(execRes.stdout),
      stderr: redactSecretText(execRes.stderr),
    };
  },

  async run_batchmode(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located, cfg } = await requireUnityRoot(projectRoot, args.subDir || '');
    const versionRaw = await readFile(path.join(located.resolved, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8').catch(() => '');
    const requiredVersion = parseProjectVersionText(versionRaw).editorVersion;
    const { selected } = await resolveEditorBinary(args.editorPath || cfg.editorPath || '', requiredVersion, projectRoot);

    const reeveDir = resolveInsideWorkspace(projectRoot, '.reeve').resolved;
    await mkdir(reeveDir, { recursive: true });
    const logFile = path.join(reeveDir, 'unity-batchmode.log');

    const cliArgs = [
      '-batchmode',
      '-nographics',
      '-quit',
      '-projectPath',
      located.resolved,
      '-logFile',
      logFile,
    ];
    if (args.buildTarget) {
      const target = String(args.buildTarget).trim();
      if (!VALID_BUILD_TARGETS.has(target)) {
        throw new Error(`不允许的 Unity buildTarget：${target}`);
      }
      cliArgs.push('-buildTarget', target);
    }
    if (args.executeMethod) {
      cliArgs.push('-executeMethod', validateExecuteMethod(args.executeMethod));
    }
    if (Array.isArray(args.extraArgs)) {
      const forbiddenFlags = [
        '-projectpath',
        '-logfile',
        '-executemethod',
        '-runtests',
        '-testplatform',
        '-testresults',
        '-exportpackage',
        '-importpackage',
        '-buildwindows64player',
        '-buildwindowsplayer',
        '-buildosxuniversalplayer',
        '-buildlinux64player',
        '-createproject',
        '-manuallicensefile',
        '-returnlicense',
        '-serial',
        '-username',
        '-password',
      ];
      for (const item of args.extraArgs) {
        const s = String(item);
        const low = s.trim().toLowerCase();
        if (
          low === '--' ||
          forbiddenFlags.some((flag) => low === flag || low.startsWith(`${flag}=`))
        ) {
          throw new Error(`不允许通过 extraArgs 传入受限参数：${s}`);
        }
        cliArgs.push(s);
      }
    }

    const execRes = await runUnityProcess(selected.path, cliArgs, located.resolved, args.timeoutMs || 240000);
    const logRaw = await readFile(logFile, 'utf8').catch(() => '');
    const logSummary = logRaw ? parseUnityEditorLog(logRaw, 100) : null;

    return {
      ok: execRes.exitCode === 0 && !execRes.timedOut,
      editorPath: selected.path,
      unityProjectDir: located.relative,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      logPath: '.reeve/unity-batchmode.log',
      logSummary,
      stdout: redactSecretText(execRes.stdout),
      stderr: redactSecretText(execRes.stderr),
    };
  },
};

/** 根据本地工程探测结果与上次扫描快照构建 Unity 右侧栏视图。 */
function buildUnityPanelResult(detected, state = {}) {
  const isDetected = Boolean(detected?.detected);
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = isDetected ? '已识别工程' : '未识别工程';
  let badgeTone = isDetected ? 'accent' : 'neutral';
  if (lastProbe) {
    if (!lastProbe.ok || (lastProbe.lintIssueCount ?? 0) > 0 || (lastProbe.compileErrorCount ?? 0) > 0) {
      badgeText = '发现告警';
      badgeTone = 'warning';
    } else if (isDetected) {
      badgeText = '检查通过';
      badgeTone = 'success';
    }
  }

  const detailChildren = [];
  if (!isDetected) {
    detailChildren.push({
      type: 'empty',
      title: '当前工作区未检测到 Unity 工程',
      subtitle: '打开包含 ProjectSettings 与 Packages 的目录，或通过 connect 指定子目录。',
    });
  } else {
    detailChildren.push({
      type: 'list_item',
      title: detected.productName || 'Unity 项目',
      subtitle: `目录：${detected.unityProjectDir || '.'} · 管线：${detected.renderPipeline || 'Built-in'}`,
      meta: detected.packages?.hasTestFramework ? '含 TestFramework' : `${detected.packages?.dependencyCount ?? 0} 个包`,
      tone: 'default',
    });
    if (Array.isArray(detected.buildScenes) && detected.buildScenes.length > 0) {
      detailChildren.push({
        type: 'list_item',
        title: `首场景：${detected.buildScenes[0].path}`,
        subtitle: `BuildSettings 共注册 ${detected.buildScenes.length} 个场景`,
        meta: detected.buildScenes[0].enabled ? '已启用' : '未启用',
        tone: 'subtle',
      });
    }
  }

  if (lastProbe) {
    if (lastProbe.error) {
      detailChildren.push({
        type: 'text',
        text: `诊断提示：${lastProbe.error}`,
        size: 'sm',
        tone: 'danger',
      });
    } else {
      detailChildren.push({
        type: 'list_item',
        title: lastProbe.matchedEditorVersion
          ? `本机 Editor 已匹配 (${lastProbe.matchedEditorVersion})`
          : `本机发现 ${lastProbe.editorCount ?? 0} 个 Unity Editor`,
        subtitle:
          lastProbe.lintIssueCount !== null && lastProbe.lintIssueCount !== undefined
            ? `静态完整性告警：${lastProbe.lintIssueCount} 项 · 日志编译错误：${lastProbe.compileErrorCount ?? 0} 处`
            : '尚未执行工程级 .meta 完整性检查',
        meta: (lastProbe.lintIssueCount ?? 0) === 0 && (lastProbe.compileErrorCount ?? 0) === 0 ? '健康' : '需关注',
        tone: (lastProbe.lintIssueCount ?? 0) === 0 && (lastProbe.compileErrorCount ?? 0) === 0 ? 'success' : 'warning',
      });
    }
  }

  return {
    badgeText,
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: 'ProjectSettings · 场景资产与无头测试', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '引擎版本 / 管线',
              value: isDetected ? detected.editorVersion || '未知版本' : '未识别',
              meta: isDetected ? detected.renderPipeline || 'Built-in' : '无 ProjectVersion.txt',
              tone: isDetected ? 'accent' : 'neutral',
            },
            {
              type: 'stat',
              label: lastProbe ? '编辑器 / 完整性' : '构建场景 / 包依赖',
              value: lastProbe
                ? `${lastProbe.editorCount ?? 0} 个编辑器`
                : isDetected
                  ? `${detected.buildScenes?.length ?? 0} 个场景`
                  : '—',
              meta: lastProbe
                ? lastProbe.lintIssueCount !== null && lastProbe.lintIssueCount !== undefined
                  ? `${lastProbe.lintIssueCount} 项静态告警`
                  : '已完成本机扫描'
                : isDetected
                  ? `${detected.packages?.dependencyCount ?? 0} 个 UPM 依赖`
                  : '等待扫描',
              tone:
                lastProbe && ((lastProbe.lintIssueCount ?? 0) > 0 || (lastProbe.compileErrorCount ?? 0) > 0)
                  ? 'warning'
                  : isDetected
                    ? 'success'
                    : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '扫描编辑器与工程完整性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '工程与环境概览',
          subtitle: lastProbe?.checkedAt ? `最近扫描：${lastProbe.checkedAt}` : '首屏已自动读取本地工程配置',
          gap: 6,
          children: detailChildren,
        },
        {
          type: 'card',
          title: '快捷研发指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '分析 Editor.log 编译报错',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Unity 插件读取最新 Editor.log，提取全部 C# 编译错误（error CSxxxx）与 Shader 错误并定位修复。',
              },
            },
            {
              type: 'button',
              label: '执行 EditMode 无头单元测试',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请先检查当前 Unity 工程的本机 Editor 匹配情况，然后运行 EditMode 无头测试并汇总 NUnit 测试结果。',
              },
            },
            {
              type: 'button',
              label: '静态检查 .meta 与场景层级',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Unity 插件的 lint_project_integrity 检查孤立 .meta、重复 GUID 与失效构建场景，并列出修复建议。',
              },
            },
          ],
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      let detected = { detected: false };
      try {
        detected = await tools.detect_project({}, ctx);
      } catch (err) {
        detected = { detected: false, message: redactSecretText(err?.message || err) };
      }
      return buildUnityPanelResult(detected, state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      let detected = { detected: false };
      try {
        detected = await tools.detect_project({}, ctx);
      } catch (err) {
        detected = { detected: false, message: redactSecretText(err?.message || err) };
      }

      if (handler !== 'probe') {
        return buildUnityPanelResult(detected, prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const editorsRes = await tools.discover_editors({}, ctx);
        let lintIssueCount = null;
        let compileErrorCount = 0;
        if (detected.detected) {
          const lintRes = await tools.lint_project_integrity({}, ctx);
          lintIssueCount = lintRes.issueCount ?? 0;
          const logRes = await tools.read_editor_logs({ tailLines: 40 }, ctx).catch(() => ({ found: false }));
          if (logRes?.found) {
            compileErrorCount = logRes.compileErrorCount ?? 0;
          }
        }

        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            editorCount: editorsRes.count ?? 0,
            matchedEditorVersion: editorsRes.matchedEditor?.version || '',
            lintIssueCount,
            compileErrorCount,
          },
        };
        const rendered = buildUnityPanelResult(detected, nextState);
        const toastMsg = detected.detected
          ? `Unity 扫描完成：发现 ${editorsRes.count} 个编辑器，静态告警 ${lintIssueCount ?? 0} 项`
          : `本机扫描完成：发现 ${editorsRes.count} 个 Unity Editor（当前目录非 Unity 工程）`;
        return {
          ...rendered,
          toast: toastMsg,
        };
      } catch (err) {
        const safeErr = redactSecretText(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildUnityPanelResult(detected, nextState);
        return {
          ...rendered,
          toast: `Unity 诊断异常：${safeErr}`,
        };
      }
    },
  },
};
