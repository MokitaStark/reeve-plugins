import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  defaultGodotLogDir,
  discoverGodotEditors,
  lintGodotProjectReferences,
  loadProjectGodotConfig,
  locateGodotProjectRoot,
  normalizeGodotBinPath,
  parseExportPresets,
  parseGodotCliOutput,
  parseProjectGodot,
  parseTscnScene,
  redactSecretText,
  resolveGodotResPath,
  resolveInsideWorkspace,
  runGodotProcess,
  saveProjectGodotConfig,
  scanGodotFiles,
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
  const saved = await loadProjectGodotConfig(projectRoot);
  return {
    godotBin: sessionConfig.godotBin || '',
    projectSubDir: subDirOverride || sessionConfig.projectSubDir || saved.projectSubDir || '',
  };
}

async function requireGodotRoot(projectRoot, subDirOverride = '') {
  const cfg = await getEffectiveConfig(projectRoot, subDirOverride);
  const located = await locateGodotProjectRoot(projectRoot, cfg.projectSubDir);
  if (!located) {
    throw new Error('未在工作区检测到 Godot 工程（缺少 project.godot）');
  }
  return { located, cfg };
}

async function resolveGodotBinary(explicitBin, cfg, projectRoot = '') {
  const target = explicitBin || cfg.godotBin || '';
  const editors = await discoverGodotEditors(projectRoot);
  if (target) {
    const norm = await normalizeGodotBinPath(target);
    const matched = editors.find((e) => path.resolve(e.path) === path.resolve(norm));
    if (!matched) {
      throw new Error(`指定的 Godot 可执行文件不在受信任安装目录或 GODOT_BIN 白名单中: ${target}`);
    }
    return matched;
  }
  if (editors.length === 0) {
    throw new Error('未在本机发现 Godot CLI，请设置受信任环境变量 GODOT_BIN 或在系统安装目录安装 Godot');
  }
  return editors[0];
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
    const located = await locateGodotProjectRoot(projectRoot, cfg.projectSubDir);
    if (!located) {
      return {
        detected: false,
        projectRoot,
        message: '未检测到 Godot 工程（未找到 project.godot）',
      };
    }

    const godotRaw = await readFile(path.join(located.resolved, 'project.godot'), 'utf8');
    const parsed = parseProjectGodot(godotRaw);
    const exportRaw = await readFile(path.join(located.resolved, 'export_presets.cfg'), 'utf8').catch(() => '');
    const exportPresets = exportRaw ? parseExportPresets(exportRaw) : [];

    const hasGut = await stat(path.join(located.resolved, 'addons', 'gut', 'gut_cmdln.gd'))
      .then((s) => s.isFile())
      .catch(() => false);
    const hasGdUnit4 = await stat(path.join(located.resolved, 'addons', 'gdUnit4', 'runtest.gd'))
      .then((s) => s.isFile())
      .catch(() => false);
    const rootEntries = await readdir(located.resolved, { withFileTypes: true }).catch(() => []);
    const dotnetFiles = rootEntries
      .filter((e) => e.isFile() && (e.name.endsWith('.csproj') || e.name.endsWith('.sln')))
      .map((e) => e.name)
      .sort();

    return {
      detected: true,
      godotProjectDir: located.relative,
      ...parsed,
      dotnetFiles,
      testFrameworks: {
        gut: hasGut,
        gdUnit4: hasGdUnit4,
      },
      exportPresets,
    };
  },

  async discover_editors(_args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const editors = await discoverGodotEditors(projectRoot);
    return {
      platform: process.platform,
      count: editors.length,
      editors,
    };
  },

  async connect(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    if (args.reset) {
      sessionConfig = {};
      if (args.persist && projectRoot) {
        const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/godot.json').resolved;
        await rm(cfgPath, { force: true });
      }
      return { ok: true, reset: true };
    }

    const next = { ...(await loadProjectGodotConfig(projectRoot)), ...sessionConfig };
    if (args.projectSubDir !== undefined) {
      const target = resolveInsideWorkspace(projectRoot, args.projectSubDir || '.');
      next.projectSubDir = target.relative;
    }
    if (args.godotBin !== undefined) {
      const editors = await discoverGodotEditors(projectRoot);
      const norm = await normalizeGodotBinPath(args.godotBin);
      const matched = editors.find((e) => path.resolve(e.path) === path.resolve(norm));
      if (!matched) {
        throw new Error(`指定的 Godot CLI 不在受信任的本机发现列表或 GODOT_BIN 中: ${args.godotBin}`);
      }
      next.godotBin = matched.path;
    }

    sessionConfig = next;
    let persistedPath = '';
    if (args.persist) {
      persistedPath = await saveProjectGodotConfig(projectRoot, { projectSubDir: next.projectSubDir || '' });
    }
    return {
      ok: true,
      config: next,
      persistedPath: persistedPath || undefined,
    };
  },

  async inspect_project_files(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located } = await requireGodotRoot(projectRoot, args.subDir || '');
    const scanned = await scanGodotFiles(located.resolved, {
      kind: args.kind || 'all',
      limit: args.limit || 150,
    });
    return {
      godotProjectDir: located.relative,
      ...scanned,
    };
  },

  async inspect_scene(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const rawPath = String(args.path || '').trim();
    let target;
    if (rawPath.startsWith('res://')) {
      const { located } = await requireGodotRoot(projectRoot, args.subDir || '');
      target = resolveGodotResPath(located.resolved, rawPath);
    } else {
      target = resolveInsideWorkspace(projectRoot, rawPath);
    }
    if (!target.relative.toLowerCase().endsWith('.tscn')) {
      throw new Error('仅支持解析文本格式的 .tscn 场景文件');
    }
    const info = await stat(target.resolved);
    if (!info.isFile()) {
      throw new Error(`目标不是普通文件: ${target.relative}`);
    }
    if (info.size > 8 * 1024 * 1024) {
      throw new Error('场景文件超过 8 MB 解析上限');
    }
    const raw = await readFile(target.resolved, 'utf8');
    const parsed = parseTscnScene(raw);
    return {
      path: target.relative,
      ...parsed,
    };
  },

  async lint_project_references(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located } = await requireGodotRoot(projectRoot, args.subDir || '');
    const lint = await lintGodotProjectReferences(located.resolved);
    return {
      godotProjectDir: located.relative,
      ...lint,
    };
  },

  async read_logs(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located } = await requireGodotRoot(projectRoot, args.subDir || '');
    let targetPath = '';
    let displayPath = '';
    if (args.logPath) {
      const checked = resolveInsideWorkspace(projectRoot, args.logPath);
      targetPath = checked.resolved;
      displayPath = checked.relative;
    } else {
      const projRaw = await readFile(path.join(located.resolved, 'project.godot'), 'utf8').catch(() => '');
      const projName = parseProjectGodot(projRaw).name;
      const logDir = defaultGodotLogDir(projName);
      if (!logDir) {
        return { found: false, message: 'project.godot 未设置 config/name，无法定位默认日志目录' };
      }
      const entries = await readdir(logDir, { withFileTypes: true }).catch(() => []);
      const logFiles = [];
      for (const e of entries) {
        if (!e.isFile() || !e.name.toLowerCase().endsWith('.log')) continue;
        const p = path.join(logDir, e.name);
        const st = await stat(p).catch(() => null);
        if (st) logFiles.push({ path: p, mtimeMs: st.mtimeMs });
      }
      logFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (logFiles.length === 0) {
        return { found: false, logPath: logDir, message: '未找到 Godot 运行日志文件' };
      }
      targetPath = logFiles[0].path;
      displayPath = targetPath;
    }

    const tailData = await readLogTailUtf8(targetPath, 2 * 1024 * 1024);
    if (!tailData) {
      return { found: false, logPath: displayPath, message: '日志文件不存在' };
    }
    const bounded = tailData.text;
    const parsed = parseGodotCliOutput(bounded);
    const tailLines = Math.min(Math.max(Number(args.tailLines) || 120, 10), 1000);
    const tail = bounded.split(/\r?\n/).slice(-tailLines).map((l) => redactSecretText(l)).join('\n');
    return {
      found: true,
      logPath: displayPath,
      bytes: tailData.size,
      ...parsed,
      tail,
    };
  },

  async check_scripts(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located, cfg } = await requireGodotRoot(projectRoot, args.subDir || '');
    const editor = await resolveGodotBinary(args.godotBin || '', cfg, projectRoot);

    let targets = Array.isArray(args.scriptPaths) ? args.scriptPaths.map(String).filter(Boolean) : [];
    if (targets.length === 0) {
      const scanned = await scanGodotFiles(located.resolved, { kind: 'scripts', limit: 30 });
      targets = scanned.scripts.filter((s) => s.endsWith('.gd')).slice(0, 20);
    }

    const timeoutMs = args.timeoutMs || 60000;
    if (targets.length === 0) {
      const execRes = await runGodotProcess(editor.path, ['--headless', '--path', located.resolved, '--quit'], located.resolved, timeoutMs);
      const parsed = parseGodotCliOutput(`${execRes.stdout}\n${execRes.stderr}`);
      return {
        ok: execRes.exitCode === 0 && parsed.errorCount === 0,
        godotBin: editor.path,
        version: editor.version,
        checkedScripts: [],
        exitCode: execRes.exitCode,
        ...parsed,
        stdout: execRes.stdout.slice(-4000),
        stderr: execRes.stderr.slice(-4000),
      };
    }

    const results = [];
    let totalErrors = 0;
    for (const item of targets) {
      const resolvedScript = resolveGodotResPath(located.resolved, item);
      const resArg = `res://${resolvedScript.relative}`;
      const execRes = await runGodotProcess(
        editor.path,
        ['--headless', '--path', located.resolved, '--check-only', '-s', resArg],
        located.resolved,
        timeoutMs,
      );
      const parsed = parseGodotCliOutput(`${execRes.stdout}\n${execRes.stderr}`);
      totalErrors += parsed.errorCount;
      results.push({
        script: resolvedScript.relative,
        ok: execRes.exitCode === 0 && parsed.errorCount === 0,
        exitCode: execRes.exitCode,
        errorCount: parsed.errorCount,
        errors: parsed.errors,
        warnings: parsed.warnings,
      });
    }

    return {
      ok: totalErrors === 0 && results.every((r) => r.ok),
      godotBin: editor.path,
      version: editor.version,
      checkedCount: results.length,
      totalErrors,
      results,
    };
  },

  async run_tests(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located, cfg } = await requireGodotRoot(projectRoot, args.subDir || '');
    const editor = await resolveGodotBinary(args.godotBin || '', cfg, projectRoot);

    let mode = args.framework || 'auto';
    const hasGut = await stat(path.join(located.resolved, 'addons', 'gut', 'gut_cmdln.gd'))
      .then((s) => s.isFile())
      .catch(() => false);
    const hasGdUnit4 = await stat(path.join(located.resolved, 'addons', 'gdUnit4', 'runtest.gd'))
      .then((s) => s.isFile())
      .catch(() => false);

    if (mode === 'auto') {
      if (hasGut) mode = 'gut';
      else if (hasGdUnit4) mode = 'gdunit4';
      else if (args.target && String(args.target).endsWith('.tscn')) mode = 'scene';
      else if (args.target) mode = 'script';
      else {
        throw new Error('未检测到 addons/gut 或 addons/gdUnit4，请通过 framework="scene"/"script" 与 target 指定测试入口');
      }
    }

    const cliArgs = ['--headless', '--path', located.resolved];
    if (mode === 'gut') {
      cliArgs.push('-s', 'addons/gut/gut_cmdln.gd', '-gexit');
      if (args.target) {
        const t = resolveGodotResPath(located.resolved, args.target);
        cliArgs.push(`-gdir=res://${t.relative}`);
      }
    } else if (mode === 'gdunit4') {
      cliArgs.push('-s', 'addons/gdUnit4/runtest.gd', '-c');
      if (args.target) {
        const t = resolveGodotResPath(located.resolved, args.target);
        cliArgs.push('-a', `res://${t.relative}`);
      }
    } else if (mode === 'scene') {
      if (!args.target) throw new Error('framework="scene" 必须提供 target 场景路径');
      const t = resolveGodotResPath(located.resolved, args.target);
      cliArgs.push(`res://${t.relative}`, '--quit');
    } else {
      if (!args.target) throw new Error('framework="script" 必须提供 target 脚本路径');
      const t = resolveGodotResPath(located.resolved, args.target);
      cliArgs.push('-s', `res://${t.relative}`);
    }

    const execRes = await runGodotProcess(editor.path, cliArgs, located.resolved, args.timeoutMs || 180000);
    const parsed = parseGodotCliOutput(`${execRes.stdout}\n${execRes.stderr}`);
    const failedCount = parsed.testSummary?.failed || 0;

    return {
      ok: execRes.exitCode === 0 && !execRes.timedOut && parsed.errorCount === 0 && failedCount === 0,
      framework: mode,
      godotBin: editor.path,
      version: editor.version,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      ...parsed,
      stdout: redactSecretText(execRes.stdout).slice(-8000),
      stderr: redactSecretText(execRes.stderr).slice(-8000),
    };
  },

  async export_build(args = {}, ctx) {
    const projectRoot = projectRootFrom(ctx);
    const { located, cfg } = await requireGodotRoot(projectRoot, args.subDir || '');
    const editor = await resolveGodotBinary(args.godotBin || '', cfg, projectRoot);

    const exportRaw = await readFile(path.join(located.resolved, 'export_presets.cfg'), 'utf8').catch(() => '');
    if (!exportRaw) {
      throw new Error('工程目录缺少 export_presets.cfg，无法执行导出');
    }
    const presets = parseExportPresets(exportRaw);
    const presetName = String(args.preset || '').trim();
    if (!presets.some((p) => p.name === presetName)) {
      throw new Error(`未在 export_presets.cfg 中找到导出预设: ${presetName}`);
    }

    const outTarget = resolveInsideWorkspace(projectRoot, args.outputPath);
    await mkdir(path.dirname(outTarget.resolved), { recursive: true });

    const mode = args.mode || 'release';
    const flag = mode === 'debug' ? '--export-debug' : mode === 'pack' ? '--export-pack' : '--export-release';
    const cliArgs = ['--headless', '--path', located.resolved, flag, presetName, outTarget.resolved];

    const execRes = await runGodotProcess(editor.path, cliArgs, located.resolved, args.timeoutMs || 240000);
    const parsed = parseGodotCliOutput(`${execRes.stdout}\n${execRes.stderr}`);
    const outStat = await stat(outTarget.resolved).catch(() => null);

    return {
      ok: execRes.exitCode === 0 && !execRes.timedOut && Boolean(outStat && outStat.isFile()),
      godotBin: editor.path,
      preset: presetName,
      mode,
      outputPath: outTarget.relative,
      outputBytes: outStat?.size || 0,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      ...parsed,
      stdout: redactSecretText(execRes.stdout).slice(-8000),
      stderr: redactSecretText(execRes.stderr).slice(-8000),
    };
  },
};

async function renderGodotPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  let detected = { detected: false };
  try {
    detected = await tools.detect_project({}, ctx);
  } catch {
    detected = { detected: false };
  }
  const probe = state.lastProbe || null;

  const versionLabel = detected.configVersion ? `Godot v${detected.configVersion}` : 'Godot';
  const listNodes = [];
  if (detected.detected) {
    listNodes.push({
      type: 'list_item',
      title: detected.name || 'Godot Project',
      subtitle: `主场景：${detected.mainScene || '未设置'} · 渲染：${detected.renderingMethod || '默认'}`,
      meta: versionLabel,
    });
  }
  if (probe) {
    if (probe.ok) {
      if ((probe.brokenRefs || []).length > 0) {
        for (const br of probe.brokenRefs.slice(0, 5)) {
          listNodes.push({
            type: 'list_item',
            title: `${br.file || ''}`,
            subtitle: `断链引用：${br.ref || br.message || ''}`,
            meta: '断链',
            tone: 'danger',
          });
        }
      } else if (detected.detected) {
        listNodes.push({
          type: 'list_item',
          title: 'res:// 资源引用静态校验通过',
          subtitle: `本机 Godot CLI：${probe.editorCount} 个可用`,
          meta: '健康',
          tone: 'success',
        });
      }
    } else {
      listNodes.push({ type: 'text', text: `校验异常：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else if (!detected.detected) {
    listNodes.push({
      type: 'empty',
      title: '当前目录未检测到 project.godot',
      subtitle: '打开 Godot 3/4 工程后可实时查看主场景与静态引用诊断',
    });
  }

  return {
    badgeText: detected.detected ? versionLabel : '未检测',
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
                { type: 'text', text: 'project.godot · 场景信号与 res:// 校验', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: detected.detected ? '已识别工程' : '非 Godot 目录',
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
              label: 'Autoload 单例',
              value: detected.detected ? `${(detected.autoloads || []).length}` : '—',
              meta: detected.mainScene || '无主场景',
            },
            {
              type: 'stat',
              label: '断链引用数',
              value: probe?.ok ? `${probe.brokenCount}` : '待校验',
              meta: probe?.updatedAt || '点击静态检查',
              tone: probe?.brokenCount > 0 ? 'danger' : 'default',
            },
          ],
        },
        {
          type: 'button',
          label: '扫描 Godot CLI 与 res:// 静态校验',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: 'Godot 研发快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '解析主场景节点树与信号连接',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 godot 插件读取工程主场景与关键 .tscn 文件，梳理节点父子层级、挂载脚本与信号连接。',
              },
            },
            {
              type: 'button',
              label: '执行全量 res:// 断链与脚本检查',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 godot 插件的 lint_project_references（及可用的 check_scripts）检查是否存在失效资源路径或 GDScript 语法问题。',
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
      return renderGodotPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const edRes = await tools.discover_editors({}, ctx);
          let brokenRefs = [];
          try {
            const lintRes = await tools.lint_project_references({}, ctx);
            brokenRefs = lintRes.brokenReferences || lintRes.issues || [];
          } catch {
            // 非 Godot 目录下忽略 lint 异常
          }
          const editors = edRes.editors || [];
          nextState.lastProbe = {
            ok: true,
            editorCount: editors.length,
            brokenCount: brokenRefs.length,
            brokenRefs,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderGodotPanel({ ...ctx, state: nextState });
          return {
            ...rendered,
            toast: brokenRefs.length > 0 ? `发现 ${brokenRefs.length} 处断链引用` : `静态引用检查通过（Godot CLI: ${editors.length}）`,
          };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderGodotPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `扫描失败：${nextState.lastProbe.error}` };
        }
      }
      return renderGodotPanel({ ...ctx, state: nextState });
    },
  },
};
