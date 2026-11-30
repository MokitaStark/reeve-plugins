import { existsSync, readdirSync } from 'node:fs';

const ENV_TEMPLATE_NAME_RE =
  /^(?:\.env|env)(?:\.[A-Za-z0-9_-]+)?\.(?:example|sample|template|dist)$/i;
const ENV_FILE_NAME_RE = /^\.env(?:\.[A-Za-z0-9_.-]+)?$/i;

function isEnvTemplateFileNameLocal(name) {
  return ENV_TEMPLATE_NAME_RE.test(String(name || ''));
}

function isEnvFileNameLocal(name) {
  return ENV_FILE_NAME_RE.test(String(name || '')) || ENV_TEMPLATE_NAME_RE.test(String(name || ''));
}

export function quickInspectRootEnvPresence(rootPath) {
  if (!rootPath || !existsSync(rootPath)) {
    return { envFiles: [], templateFiles: [], hasGitignore: false };
  }
  try {
    const entries = readdirSync(rootPath, { withFileTypes: true });
    const envFiles = [];
    const templateFiles = [];
    let hasGitignore = false;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (entry.name === '.gitignore') {
        hasGitignore = true;
        continue;
      }
      if (isEnvFileNameLocal(entry.name)) {
        if (isEnvTemplateFileNameLocal(entry.name)) {
          templateFiles.push(entry.name);
        } else {
          envFiles.push(entry.name);
        }
      }
    }
    envFiles.sort();
    templateFiles.sort();
    return { envFiles, templateFiles, hasGitignore };
  } catch {
    return { envFiles: [], templateFiles: [], hasGitignore: false };
  }
}


export function buildPanelView(presence, snapshot = {}, state = {}) {
  const drift = snapshot.drift || state.lastDrift || null;
  const secrets = snapshot.secrets || state.lastSecrets || null;
  const totalEnvFiles = presence.envFiles.length + presence.templateFiles.length;
  const driftCount = drift ? drift.missingInEnvCount + drift.undocumentedCount + drift.gitignoreRiskCount : 0;
  const secretCount = secrets ? secrets.totalFindings : 0;
  const totalIssues = driftCount + secretCount;

  const badgeText =
    drift || secrets
      ? totalIssues === 0
        ? '0 风险'
        : `${totalIssues} 项风险`
      : totalEnvFiles > 0
        ? `${totalEnvFiles} 个 Env`
        : '待扫描';
  const badgeTone =
    drift || secrets ? (secretCount > 0 ? 'danger' : driftCount > 0 ? 'warning' : 'success') : 'accent';

  const findingItems = [];
  if (secrets && Array.isArray(secrets.topFindings)) {
    for (const item of secrets.topFindings.slice(0, 4)) {
      findingItems.push({
        type: 'list_item',
        title: `[${item.severity.toUpperCase()}] ${item.label}`,
        subtitle: `${item.file}:${item.line} · ${item.maskedMatch}`,
        meta: item.ruleId,
        tone: item.severity === 'critical' ? 'danger' : 'warning',
      });
    }
  }
  if (drift && Array.isArray(drift.topIssues)) {
    for (const item of drift.topIssues.slice(0, 4)) {
      findingItems.push({
        type: 'list_item',
        title: item.title,
        subtitle: item.subtitle,
        meta: item.kind,
        tone: item.tone || 'warning',
      });
    }
  }

  return {
    badgeText,
    state: {
      ...state,
      ...(drift ? { lastDrift: drift } : {}),
      ...(secrets ? { lastSecrets: secrets } : {}),
    },
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: 'Env Guard 本地脱敏守卫', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: 'Env / 模板文件',
              value: `${presence.envFiles.length} / ${presence.templateFiles.length}`,
              meta: presence.hasGitignore ? '.gitignore 已存在' : '缺少 .gitignore',
              tone: presence.hasGitignore ? 'accent' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '漂移 / 密钥告警',
              value: `${drift ? driftCount : '-'} / ${secrets ? secretCount : '-'}`,
              meta: drift || secrets ? '全程脱敏零泄密' : '点击下方一键巡检',
              tone: secretCount > 0 ? 'danger' : driftCount > 0 ? 'warning' : 'success',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'button',
              label: '扫描环境漂移',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'scan_drift' },
            },
            {
              type: 'button',
              label: '扫描密钥泄漏',
              variant: 'default',
              action: { type: 'dispatch', handler: 'scan_secrets' },
            },
          ],
        },
        {
          type: 'card',
          title: '最新脱敏巡检结果',
          subtitle:
            drift || secrets
              ? `漂移扫描：${drift?.scannedAt || '未运行'} · 密钥扫描：${secrets?.scannedAt || '未运行'}`
              : '纯本地离线分析，绝不读取并回传明文密钥',
          gap: 6,
          children:
            findingItems.length > 0
              ? findingItems
              : [
                  {
                    type: 'empty',
                    title: drift || secrets ? '未发现环境漂移或明文密钥风险' : '尚未执行安全巡检',
                    subtitle:
                      drift || secrets
                        ? '当前工作区环境变量契约与防泄密检查均已通过。'
                        : '点击上方按钮可秒级完成跨语言 .env 漂移与硬编码密钥排查。',
                  },
                ],
        },
        {
          type: 'card',
          title: 'AI 协同治理',
          subtitle: '一键填入脱敏修复指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '让 AI 同步 .env.example 模板',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请先调用 plugin_env_guard__scan_env_drift 检查环境变量漂移，再用 plugin_env_guard__sync_env_example（先 dryRun: true 预览）帮我更新 .env.example 模板。',
              },
            },
            {
              type: 'button',
              label: '让 AI 排查并治理源码密钥风险',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_env_guard__scan_secrets 扫描当前项目是否存在硬编码密钥或 .env 漏保护风险，并按严重级别给出修复方案。',
              },
            },
          ],
        },
      ],
    },
  };
}

export function buildCapsuleView(presence, snapshot = {}, state = {}) {
  const drift = snapshot.drift || state.lastDrift || null;
  const secrets = snapshot.secrets || state.lastSecrets || null;
  const driftCount = drift ? drift.missingInEnvCount + drift.undocumentedCount + drift.gitignoreRiskCount : 0;
  const secretCount = secrets ? secrets.totalFindings : 0;
  const badgeText =
    secrets && secretCount > 0
      ? `${secretCount} 密钥告警`
      : drift && driftCount > 0
        ? `${driftCount} 环境漂移`
        : drift || secrets
          ? 'Env 安全'
          : 'Env 就绪';

  return {
    badgeText,
    state: {
      ...state,
      ...(drift ? { lastDrift: drift } : {}),
      ...(secrets ? { lastSecrets: secrets } : {}),
    },
    view: {
      type: 'column',
      gap: 8,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: 'Env Guard 状态', weight: 'semibold', grow: 1 },
            {
              type: 'badge',
              text: badgeText,
              tone: secretCount > 0 ? 'danger' : driftCount > 0 ? 'warning' : 'success',
            },
          ],
        },
        {
          type: 'text',
          text: `根目录检测到 ${presence.envFiles.length} 个本地 .env 文件、${presence.templateFiles.length} 个模板文件。`,
          size: 'sm',
          tone: 'muted',
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'button',
              label: '快速全检',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'quick_scan' },
            },
            {
              type: 'button',
              label: '打开详情面板',
              variant: 'quiet',
              action: { type: 'open_slot', target: 'panel' },
            },
          ],
        },
      ],
    },
  };
}

