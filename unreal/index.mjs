import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  defaultUEPlatform,
  discoverUnrealEngines,
  inspectUnrealEngineRoot,
  lintUEProjectIntegrity,
  loadProjectUEConfig,
  locateUEProjectRoot,
  parseUEAutomationReport,
  parseUEIni,
  parseUELog,
  redactSecretText,
  resolveInsideWorkspace,
  runUEProcess,
  saveProjectUEConfig,
  scanUEModulesAndAssets,
} from './client.mjs';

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
  const saved = await loadProjectUEConfig(projectRoot);
  return {
    engineRoot: sessionConfig.engineRoot || '',
    projectSubDir: subDirOverride || sessionConfig.projectSubDir || saved.projectSubDir || '',
  };
}

async function requireUEProject(projectRoot, subDirOverride = '') {
  const cfg = await getEffectiveConfig(projectRoot, subDirOverride);
  const located = await locateUEProjectRoot(projectRoot, cfg.projectSubDir);
  if (!located) {
    throw new Error('未在工作区检测到 Unreal Engine 工程（缺少 *.uproject 文件）');
  }
  return { located, cfg };
}

async function resolveEngine(explicitEngineRoot, cfg, association, projectRoot = '') {
  const engines = await discoverUnrealEngines('', { projectRoot });
  const override = explicitEngineRoot || cfg.engineRoot || '';
  if (override) {
    const normOverride = path.resolve(override);
    const matchedOverride = engines.find((e) => path.resolve(e.engineRoot) === normOverride);
    if (!matchedOverride) {
      throw new Error(`指定的 Unreal Engine 根目录不在受信任安装目录或 UE_ENGINE_ROOT 白名单中: ${override}`);
    }
    return matchedOverride;
  }
  if (engines.length === 0) {
    throw new Error('未在本机发现 Unreal Engine 安装目录，请设置受信任环境变量 UE_ENGINE_ROOT 或通过 Epic Launcher 安装');
  }
  if (association) {
    const matched = engines.find(
      (e) =>
        e.version &&
        (e.version.shortVersion === association ||
          e.version.versionString === association ||
          e.engineRoot === association),
    );
    if (matched) return matched;
  }
  return engines[0];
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
    const located = await locateUEProjectRoot(projectRoot, cfg.projectSubDir);
    if (!located) {
      return {
        detected: false,
        projectRoot,
        message: '未检测到 Unreal Engine 工程（未找到 *.uproject 文件）',
      };
    }

    const uproject = JSON.parse(await readFile(located.uprojectPath, 'utf8'));
    const engineIniRaw = await readFile(path.join(located.resolved, 'Config', 'DefaultEngine.ini'), 'utf8').catch(() => '');
    const gameIniRaw = await readFile(path.join(located.resolved, 'Config', 'DefaultGame.ini'), 'utf8').catch(() => '');
    const engineIni = parseUEIni(engineIniRaw);
    const gameIni = parseUEIni(gameIniRaw);

    const mapsSec = engineIni['/Script/EngineSettings.GameMapsSettings'] || {};
    const rendererSec = engineIni['/Script/Engine.RendererSettings'] || {};
    const genSec = gameIni['/Script/EngineSettings.GeneralProjectSettings'] || {};

    return {
      detected: true,
      ueProjectDir: located.relative,
      uprojectFile: path.relative(located.base, located.uprojectPath).split(path.sep).join('/'),
      engineAssociation: uproject.EngineAssociation || '',
      category: uproject.Category || '',
      description: uproject.Description || '',
      modules: Array.isArray(uproject.Modules) ? uproject.Modules : [],
      plugins: Array.isArray(uproject.Plugins) ? uproject.Plugins : [],
      targetPlatforms: Array.isArray(uproject.TargetPlatforms) ? uproject.TargetPlatforms : [],
      configSummary: {
        projectName: genSec.ProjectName || '',
        projectVersion: genSec.ProjectVersion || '',
        gameDefaultMap: mapsSec.GameDefaultMap || '',
        editorStartupMap: mapsSec.EditorStartupMap || '',
        dynamicGlobalIllumination: rendererSec['r.DynamicGlobalIlluminationMethod'] || '',
        naniteEnabled: rendererSec['r.Nanite'] || '',
        defaultGraphicsRHI: rendererSec['DefaultGraphicsRHI'] || '',
      },
    };
  },

  async discover_engines(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const cfg = await getEffectiveConfig(projectRoot, args.subDir || '');
    const located = await locateUEProjectRoot(projectRoot, cfg.projectSubDir).catch(() => null);
    let association = '';
    if (located) {
      const up = JSON.parse(await readFile(located.uprojectPath, 'utf8').catch(() => '{}'));
      association = up.EngineAssociation || '';
    }

    const engines = await discoverUnrealEngines('', { projectRoot });
    const matched = association
      ? engines.find(
          (e) =>
            e.version &&
            (e.version.shortVersion === association ||
              e.version.versionString === association ||
              e.engineRoot === association),
        ) || null
      : null;

    return {
      platform: process.platform,
      engineAssociation: association,
      matchedEngine: matched,
      count: engines.length,
      engines,
    };
  },

  async connect(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    if (args.reset) {
      sessionConfig = {};
      if (args.persist && projectRoot) {
        const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/unreal.json').resolved;
        await rm(cfgPath, { force: true });
      }
      return { ok: true, reset: true };
    }

    const next = { ...(await loadProjectUEConfig(projectRoot)), ...sessionConfig };
    if (args.projectSubDir !== undefined) {
      const target = resolveInsideWorkspace(projectRoot, args.projectSubDir || '.');
      next.projectSubDir = target.relative;
    }
    if (args.engineRoot !== undefined) {
      const engines = await discoverUnrealEngines('', { projectRoot });
      const normRoot = path.resolve(args.engineRoot);
      const matched = engines.find((e) => path.resolve(e.engineRoot) === normRoot);
      if (!matched) {
        throw new Error(`指定的 Unreal Engine 根目录不在受信任安装目录或 UE_ENGINE_ROOT 中: ${args.engineRoot}`);
      }
      next.engineRoot = matched.engineRoot;
    }

    sessionConfig = next;
    let persistedPath = '';
    if (args.persist) {
      persistedPath = await saveProjectUEConfig(projectRoot, { projectSubDir: next.projectSubDir || '' });
    }
    return {
      ok: true,
      config: next,
      persistedPath: persistedPath || undefined,
    };
  },

  async inspect_modules(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located } = await requireUEProject(projectRoot, args.subDir || '');
    const scanned = await scanUEModulesAndAssets(located.resolved, {
      includeContentMaps: args.includeContentMaps !== false,
      limit: args.limit || 150,
    });
    return {
      ueProjectDir: located.relative,
      ...scanned,
    };
  },

  async lint_project_integrity(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located } = await requireUEProject(projectRoot, args.subDir || '');
    const lint = await lintUEProjectIntegrity(located.resolved, located.uprojectPath);
    return {
      ueProjectDir: located.relative,
      ...lint,
    };
  },

  async read_logs(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located } = await requireUEProject(projectRoot, args.subDir || '');

    let targetPath = '';
    let displayPath = '';
    if (args.logPath) {
      const checked = resolveInsideWorkspace(projectRoot, args.logPath);
      targetPath = checked.resolved;
      displayPath = checked.relative;
    } else {
      const logsDir = path.join(located.resolved, 'Saved', 'Logs');
      const entries = await readdir(logsDir, { withFileTypes: true }).catch(() => []);
      const logFiles = [];
      for (const e of entries) {
        if (!e.isFile() || !e.name.toLowerCase().endsWith('.log')) continue;
        const p = path.join(logsDir, e.name);
        const st = await stat(p).catch(() => null);
        if (st) logFiles.push({ path: p, mtimeMs: st.mtimeMs });
      }
      logFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (logFiles.length === 0) {
        return { found: false, message: 'Saved/Logs 下暂无 .log 日志文件' };
      }
      targetPath = logFiles[0].path;
      displayPath = path.relative(located.base, targetPath).split(path.sep).join('/');
    }

    const tailData = await readLogTailUtf8(targetPath, 2 * 1024 * 1024);
    if (!tailData) {
      return { found: false, logPath: displayPath, message: '日志文件不存在' };
    }
    const summary = parseUELog(tailData.text, Math.min(Math.max(Number(args.tailLines) || 120, 10), 1000));
    return {
      found: true,
      logPath: displayPath,
      bytes: tailData.size,
      ...summary,
    };
  },

  async build_target(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located, cfg } = await requireUEProject(projectRoot, args.subDir || '');
    const uproject = JSON.parse(await readFile(located.uprojectPath, 'utf8'));
    const engine = await resolveEngine(args.engineRoot || '', cfg, uproject.EngineAssociation || '', projectRoot);
    if (!engine.buildToolPath) {
      throw new Error(`Unreal Engine 目录缺少 Build 脚本（UBT）: ${engine.engineRoot}`);
    }

    let targetName = String(args.target || '').trim();
    if (!targetName) {
      const scanned = await scanUEModulesAndAssets(located.resolved, { includeContentMaps: false, limit: 20 });
      const editorTarget = scanned.targets.find((t) => t.type === 'Editor') || scanned.targets[0];
      targetName = editorTarget ? editorTarget.targetName : `${path.basename(located.uprojectName, '.uproject')}Editor`;
    }
    if (!/^[A-Za-z0-9_]+$/.test(targetName)) {
      throw new Error('target 名称只能包含字母、数字与下划线');
    }

    const platform = String(args.platform || defaultUEPlatform()).trim();
    const configuration = String(args.configuration || 'Development').trim();
    if (!/^[A-Za-z0-9_+]+$/.test(platform) || !/^[A-Za-z0-9_+]+$/.test(configuration)) {
      throw new Error('platform 与 configuration 只能包含字母、数字、下划线或加号');
    }
    const cliArgs = [
      targetName,
      platform,
      configuration,
      `-Project=${located.uprojectPath}`,
      '-WaitMutex',
      '-NoHotReloadFromIDE',
    ];

    const execRes = await runUEProcess(engine.buildToolPath, cliArgs, located.resolved, args.timeoutMs || 240000);
    const combined = `${execRes.stdout}\n${execRes.stderr}`;
    const logSummary = parseUELog(combined, 100);
    return {
      ok: execRes.exitCode === 0 && !execRes.timedOut,
      engineRoot: engine.engineRoot,
      target: targetName,
      platform,
      configuration,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      logSummary,
      stdout: redactSecretText(execRes.stdout).slice(-8000),
      stderr: redactSecretText(execRes.stderr).slice(-8000),
    };
  },

  async run_automation_tests(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located, cfg } = await requireUEProject(projectRoot, args.subDir || '');
    const uproject = JSON.parse(await readFile(located.uprojectPath, 'utf8'));
    const engine = await resolveEngine(args.engineRoot || '', cfg, uproject.EngineAssociation || '', projectRoot);
    if (!engine.editorCmdPath) {
      throw new Error(`Unreal Engine 目录缺少 UnrealEditor-Cmd 可执行文件: ${engine.engineRoot}`);
    }

    const filter = String(args.testFilter || '').trim();
    if (!filter || filter.startsWith('-') || !/^[A-Za-z0-9_.*+, -]+$/.test(filter)) {
      throw new Error('testFilter 格式无效（仅允许测试过滤标识符，禁止包含特殊字符或以 "-" 开头）');
    }

    const reportDir = resolveInsideWorkspace(projectRoot, '.reeve/ue-automation').resolved;
    await mkdir(reportDir, { recursive: true });

    const cliArgs = [
      located.uprojectPath,
      '-nullrhi',
      '-unattended',
      '-nop4',
      '-nosplash',
      '-stdout',
      '-FullStdOutLogOutput',
      `-ReportExportPath=${reportDir}`,
      `-ExecCmds=Automation RunTests ${filter};Quit`,
    ];

    const execRes = await runUEProcess(engine.editorCmdPath, cliArgs, located.resolved, args.timeoutMs || 240000);
    let report = { parsed: false };
    try {
      const rawReport = await readFile(path.join(reportDir, 'index.json'), 'utf8');
      report = parseUEAutomationReport(JSON.parse(rawReport));
    } catch {
      // 无 index.json 时依赖控制台日志摘要
    }
    const logSummary = parseUELog(`${execRes.stdout}\n${execRes.stderr}`, 100);

    return {
      ok: execRes.exitCode === 0 && !execRes.timedOut && (!report.parsed || report.failed === 0),
      engineRoot: engine.engineRoot,
      testFilter: filter,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      reportPath: '.reeve/ue-automation/index.json',
      report,
      logSummary,
      stdout: redactSecretText(execRes.stdout).slice(-8000),
      stderr: redactSecretText(execRes.stderr).slice(-8000),
    };
  },

  async run_uat(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located, cfg } = await requireUEProject(projectRoot, args.subDir || '');
    const uproject = JSON.parse(await readFile(located.uprojectPath, 'utf8'));
    const engine = await resolveEngine(args.engineRoot || '', cfg, uproject.EngineAssociation || '', projectRoot);
    if (!engine.uatPath) {
      throw new Error(`Unreal Engine 目录缺少 RunUAT 脚本: ${engine.engineRoot}`);
    }

    const targetPlatform = String(args.targetPlatform || defaultUEPlatform()).trim();
    const configuration = String(args.configuration || 'Development').trim();
    if (!/^[A-Za-z0-9_+]+$/.test(targetPlatform) || !/^[A-Za-z0-9_+]+$/.test(configuration)) {
      throw new Error('targetPlatform 与 configuration 只能包含字母、数字、下划线或加号');
    }
    const archiveTarget = resolveInsideWorkspace(projectRoot, args.archiveDir || '.reeve/ue-package');
    await mkdir(archiveTarget.resolved, { recursive: true });

    const cliArgs = [
      'BuildCookRun',
      `-project=${located.uprojectPath}`,
      '-noP4',
      `-platform=${targetPlatform}`,
      `-clientconfig=${configuration}`,
      '-build',
    ];
    if (args.cook !== false) cliArgs.push('-cook');
    if (args.packageBuild !== false) {
      cliArgs.push('-stage', '-package', '-archive', `-archivedirectory=${archiveTarget.resolved}`);
    }

    const execRes = await runUEProcess(engine.uatPath, cliArgs, located.resolved, args.timeoutMs || 240000);
    const logSummary = parseUELog(`${execRes.stdout}\n${execRes.stderr}`, 120);
    return {
      ok: execRes.exitCode === 0 && !execRes.timedOut,
      engineRoot: engine.engineRoot,
      targetPlatform,
      configuration,
      archiveDir: archiveTarget.relative,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      logSummary,
      stdout: redactSecretText(execRes.stdout).slice(-8000),
      stderr: redactSecretText(execRes.stderr).slice(-8000),
    };
  },
};

async function renderUnrealPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  let detected = { detected: false };
  try {
    detected = await tools.detect_project({}, ctx);
  } catch {
    detected = { detected: false };
  }
  const probe = state.lastProbe || null;

  const listNodes = [];
  if (detected.detected) {
    listNodes.push({
      type: 'list_item',
      title: detected.uprojectFile || 'UE Project',
      subtitle: `Engine: ${detected.engineAssociation || '未知'} · 模块 ${detected.moduleCount ?? (detected.modules || []).length}`,
      meta: detected.ueProjectDir || '.',
    });
  }
  if (probe) {
    if (probe.ok) {
      for (const eng of (probe.engines || []).slice(0, 3)) {
        listNodes.push({
          type: 'list_item',
          title: `UE ${eng.version?.versionString || eng.version?.shortVersion || 'Installed'}`,
          subtitle: eng.engineRoot || '',
          meta: 'Engine',
          tone: 'success',
        });
      }
      if ((probe.issues || []).length > 0) {
        for (const iss of probe.issues.slice(0, 4)) {
          listNodes.push({
            type: 'list_item',
            title: typeof iss === 'string' ? iss : iss.message || iss.code || '配置告警',
            meta: '校验',
            tone: 'warning',
          });
        }
      }
    } else {
      listNodes.push({ type: 'text', text: `诊断异常：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else if (!detected.detected) {
    listNodes.push({
      type: 'empty',
      title: '当前目录未检测到 .uproject',
      subtitle: '打开 Unreal Engine 4/5 工程后自动展示引擎版本与模块信息',
    });
  }

  return {
    badgeText: detected.detected ? `UE ${detected.engineAssociation || ''}`.trim() : '未检测',
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          justify: 'between',
          align: 'center',
          children: [
            {
              type: 'row',
              gap: 8,
              align: 'center',
              children: [
                { type: 'text', text: '.uproject · C++ 模块依赖与 UBT', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: detected.detected ? '已识别工程' : '非 UE 目录',
              tone: detected.detected ? 'success' : 'muted',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              label: '引擎关联版本',
              value: detected.detected ? detected.engineAssociation || 'Custom' : '—',
              meta: detected.detected ? `${(detected.plugins || []).length} 个插件配置` : '无 .uproject',
            },
            {
              type: 'stat',
              label: '本机引擎实例',
              value: probe?.ok ? `${probe.engineCount}` : '待扫描',
              meta: probe?.updatedAt || '点击扫描',
            },
          ],
        },
        {
          type: 'button',
          label: '扫描本机引擎与工程完整性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: 'UE 研发快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '分析 C++ 模块依赖与 UHT 规范',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 unreal 插件的 detect_project 与 inspect_modules 梳理当前工程的 C++ 模块依赖图并检查完整性。',
              },
            },
            {
              type: 'button',
              label: '排查 Saved/Logs 编译或崩溃报错',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 unreal 插件读取 Saved/Logs 最新日志，定位编译错误、Ensure 断言或崩溃堆栈原因。',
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
      return renderUnrealPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const engRes = await tools.discover_engines({}, ctx);
          let issues = [];
          try {
            const lintRes = await tools.lint_project_integrity({}, ctx);
            issues = lintRes.issues || lintRes.warnings || [];
          } catch {
            // 非 UE 工程目录下跳过完整性校验异常
          }
          const engines = engRes.engines || [];
          nextState.lastProbe = {
            ok: true,
            engineCount: engines.length,
            engines,
            issues,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderUnrealPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `发现 ${engines.length} 个本机 Unreal Engine 实例` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderUnrealPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `扫描失败：${nextState.lastProbe.error}` };
        }
      }
      return renderUnrealPanel({ ...ctx, state: nextState });
    },
  },
};
