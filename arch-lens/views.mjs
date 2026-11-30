import { existsSync } from 'node:fs';
import path from 'node:path';

export function dirGroupForFile(relPath, depth) {
  const dir = path.posix.dirname(relPath);
  if (dir === '.' || !dir) return '.';
  const parts = dir.split('/').filter(Boolean);
  return parts.slice(0, depth).join('/') || '.';
}

export function buildMermaidDiagram(nodes, edges, maxEdges) {
  const selectedEdges = edges.slice(0, maxEdges);
  const usedNodes = new Set();
  for (const e of selectedEdges) {
    usedNodes.add(e.from);
    usedNodes.add(e.to);
  }
  const nodeList = usedNodes.size > 0 ? [...usedNodes].sort() : nodes.slice(0, 20);
  const idMap = new Map();
  nodeList.forEach((label, idx) => {
    idMap.set(label, `N${idx + 1}`);
  });

  const escapeLabel = (s) => String(s || '').replace(/"/g, "'");
  const lines = ['graph LR'];
  for (const label of nodeList) {
    lines.push(`  ${idMap.get(label)}["${escapeLabel(label)}"]`);
  }
  for (const e of selectedEdges) {
    const fromId = idMap.get(e.from);
    const toId = idMap.get(e.to);
    if (!fromId || !toId) continue;
    const edgeLabel = e.weight && e.weight > 1 ? ` -->|${e.weight}| ` : e.typeOnly ? ' -.-> ' : ' --> ';
    lines.push(`  ${fromId}${edgeLabel}${toId}`);
  }
  return lines.join('\n');
}

function escapeXml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildCouplingBarChartSvg(hotspots) {
  const rows = (Array.isArray(hotspots) ? hotspots : []).slice(0, 6);
  const width = 460;
  const rowH = 26;
  const padTop = 26;
  const padBottom = 14;
  const height = Math.max(90, padTop + rows.length * rowH + padBottom);
  const maxScore = Math.max(1, ...rows.map((r) => Number(r.couplingScore) || 0));

  const elements = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
    `<text x="10" y="16" font-size="11" font-weight="600" fill="#64748B">Top 耦合热点模块（Coupling = 2 × Fan-In + Fan-Out）</text>`,
    `<line x1="10" y1="22" x2="${width - 10}" y2="22" stroke="#94A3B8" stroke-opacity="0.25" stroke-width="1"/>`,
  ];

  if (rows.length === 0) {
    elements.push(
      `<text x="10" y="54" font-size="12" fill="#94A3B8">暂无内部模块耦合热点数据</text>`,
    );
  } else {
    rows.forEach((item, idx) => {
      const y = padTop + idx * rowH + 6;
      const rawName = String(item.file || '');
      const shortName = rawName.length > 28 ? `...${rawName.slice(-25)}` : rawName;
      const score = Number(item.couplingScore) || 0;
      const barWidth = Math.max(6, Math.round((score / maxScore) * 195));
      const fill = score >= 14 ? '#EF4444' : score >= 7 ? '#F59E0B' : '#3B82F6';
      elements.push(
        `<text x="10" y="${y + 11}" font-size="10.5" fill="#475569">${escapeXml(shortName)}</text>`,
        `<rect x="200" y="${y + 1}" width="195" height="12" rx="4" fill="#94A3B8" fill-opacity="0.16"/>`,
        `<rect x="200" y="${y + 1}" width="${barWidth}" height="12" rx="4" fill="${fill}" fill-opacity="0.88"/>`,
        `<text x="404" y="${y + 11}" font-size="10.5" font-weight="600" fill="#334155">${escapeXml(String(score))} (${escapeXml(String(item.fanIn))}/${escapeXml(String(item.fanOut))})</text>`,
      );
    });
  }

  elements.push('</svg>');
  return elements.join('');
}

export function quickDetectProjectMarkers(rootPath) {
  if (!rootPath || !existsSync(rootPath)) return [];
  const checks = [
    ['package.json', 'JS/TS'],
    ['tsconfig.json', 'TypeScript'],
    ['go.mod', 'Go'],
    ['pyproject.toml', 'Python'],
    ['requirements.txt', 'Python'],
    ['Cargo.toml', 'Rust'],
  ];
  const found = [];
  for (const [file, label] of checks) {
    if (existsSync(path.join(rootPath, file)) && !found.includes(label)) {
      found.push(label);
    }
  }
  return found;
}

export function summarizeForUi(graph, cycleRes, hotspotRes, mermaid) {
  return {
    scannedAt: new Date().toISOString().slice(11, 19),
    nodeCount: graph.nodes.length,
    edgeCount: graph.edgeMeta.size,
    cycleCount: cycleRes.totalCycles,
    largeFileCount: hotspotRes.largeFiles.length,
    orphanCount: hotspotRes.orphanCandidates.length,
    totalDebtMarkers: hotspotRes.summary.totalDebtMarkers,
    topCycles: cycleRes.cycles.slice(0, 5),
    topCoupled: hotspotRes.mostCoupled.slice(0, 6),
    mermaid,
  };
}

export function buildPanelView(markers, snapshot = null, state = {}) {
  const arch = snapshot || state.arch || null;
  const impact = state.lastImpact || null;
  const badgeText = arch
    ? arch.cycleCount > 0
      ? `${arch.cycleCount} 处循环`
      : `${arch.nodeCount} 模块`
    : markers.length > 0
      ? markers.slice(0, 2).join('/')
      : '待扫描';
  const badgeTone = arch ? (arch.cycleCount > 0 ? 'warning' : 'success') : 'accent';

  const impactChildren = [];
  if (impact) {
    impactChildren.push({
      type: 'list_item',
      title: `风险等级：${impact.riskLevel.toUpperCase()}（波及 ${impact.totalAffected} 个文件 / ${impact.impactRatio}%）`,
      subtitle: `直接依赖 ${impact.directCount} · 间接波及 ${impact.transitiveCount} · 受影响测试 ${impact.affectedTestCount}`,
      meta: impact.targets.join(', ').slice(0, 32),
      tone: impact.riskLevel === 'high' ? 'danger' : impact.riskLevel === 'medium' ? 'warning' : 'success',
    });
    for (const dep of (impact.topDependents || []).slice(0, 4)) {
      impactChildren.push({
        type: 'list_item',
        title: dep.file,
        subtitle: `跳数 ${dep.depth}${dep.via ? ` · 经由 ${dep.via}` : ''}`,
        meta: dep.isTest ? 'TEST' : `D${dep.depth}`,
        tone: dep.isTest ? 'accent' : 'neutral',
      });
    }
  } else {
    impactChildren.push({
      type: 'empty',
      title: '输入目标文件查询变更爆炸半径',
      subtitle: '例如 src/auth.ts 或 internal/domain，一键识别上游调用链与需补跑的测试。',
    });
  }

  return {
    badgeText,
    state: { ...state, ...(arch ? { arch } : {}) },
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: 'Arch Lens 纯只读架构透视', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '模块 / 依赖边',
              value: arch ? `${arch.nodeCount} / ${arch.edgeCount}` : '- / -',
              meta: markers.length > 0 ? markers.join(' · ') : '支持 TS/Go/Py/Rust',
              tone: 'accent',
            },
            {
              type: 'stat',
              grow: 1,
              label: '循环依赖 / 债务',
              value: arch ? `${arch.cycleCount} / ${arch.totalDebtMarkers}` : '- / -',
              meta: arch ? `扫描于 ${arch.scannedAt}` : '点击下方一键体检',
              tone: arch && arch.cycleCount > 0 ? 'warning' : 'success',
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
              label: '扫描架构体检',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'scan_arch' },
            },
            {
              type: 'button',
              label: '打开全幅工作台',
              variant: 'default',
              action: { type: 'open_slot', target: 'studio' },
            },
          ],
        },
        {
          type: 'card',
          title: '变更爆炸半径速查（Impact Radius）',
          subtitle: '支持单文件或目录相对路径，100% 离线只读',
          gap: 8,
          children: [
            {
              type: 'row',
              gap: 6,
              children: [
                {
                  type: 'input',
                  field: 'impactTarget',
                  placeholder: '输入相对路径，如 src/index.ts',
                  value: String(state.impactTarget || ''),
                  grow: 1,
                  action: { type: 'dispatch', handler: 'analyze_impact' },
                },
                {
                  type: 'button',
                  label: '分析',
                  variant: 'primary',
                  action: { type: 'dispatch', handler: 'analyze_impact' },
                },
              ],
            },
            ...impactChildren,
          ],
        },
      ],
    },
  };
}

export function buildStudioView(markers, snapshot = null, state = {}) {
  const arch = snapshot || state.arch || null;
  const impact = state.lastImpact || null;
  const badgeText = arch ? `${arch.nodeCount} 模块` : '待扫描';

  const cycleItems =
    arch && arch.topCycles.length > 0
      ? arch.topCycles.map((c, idx) => ({
          type: 'list_item',
          title: `环 #${idx + 1}（${c.size} 个模块）：${c.chain.join(' → ')}`,
          subtitle: c.suggestedBreakEdge
            ? `建议断环边：${c.suggestedBreakEdge.from} → ${c.suggestedBreakEdge.to}（${c.suggestedBreakEdge.reason}）`
            : '建议抽离共享接口解耦',
          meta: c.suggestedBreakEdge?.typeOnly ? 'type-only' : 'runtime',
          tone: 'warning',
        }))
      : [
          {
            type: 'empty',
            title: arch ? '未检测到循环依赖环' : '尚未执行全库架构扫描',
            subtitle: arch ? '当前模块依赖图为干净的无环有向结构。' : '点击「立即扫描架构图谱」生成耦合热力图与循环依赖报告。',
          },
        ];

  const headerActions = [
    {
      type: 'button',
      label: '立即扫描架构图谱',
      variant: 'primary',
      action: { type: 'dispatch', handler: 'scan_arch' },
    },
    {
      type: 'button',
      label: '让 AI 制定解耦重构计划',
      variant: 'quiet',
      action: {
        type: 'insert_text',
        text: '请调用 plugin_arch_lens__find_circular_deps 与 plugin_arch_lens__scan_code_hotspots 分析当前项目的循环依赖与高耦合热点，并给出分步重构计划。',
      },
    },
  ];
  if (arch?.mermaid) {
    headerActions.push({
      type: 'button',
      label: '复制 Mermaid 依赖图',
      variant: 'default',
      action: { type: 'copy_text', text: arch.mermaid },
    });
  }

  return {
    badgeText,
    state: { ...state, ...(arch ? { arch } : {}) },
    view: {
      type: 'column',
      gap: 12,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          wrap: true,
          children: [
            { type: 'text', text: '代码架构与依赖透视工作台', size: 'lg', weight: 'semibold', grow: 1 },
            { type: 'badge', text: markers.length > 0 ? markers.join(' / ') : '多语言静态分析', tone: 'accent' },
            ...headerActions,
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '已索引模块',
              value: arch ? String(arch.nodeCount) : '-',
              meta: arch ? `${arch.edgeCount} 条内部依赖边` : '尚未扫描',
              tone: 'accent',
            },
            {
              type: 'stat',
              grow: 1,
              label: '循环依赖环',
              value: arch ? String(arch.cycleCount) : '-',
              meta: arch && arch.cycleCount > 0 ? '建议优先断环' : '无环健康',
              tone: arch && arch.cycleCount > 0 ? 'warning' : 'success',
            },
            {
              type: 'stat',
              grow: 1,
              label: '大文件 / 孤立候选',
              value: arch ? `${arch.largeFileCount} / ${arch.orphanCount}` : '- / -',
              meta: arch ? `TODO/FIXME 债务：${arch.totalDebtMarkers}` : '等待体检',
              tone: 'neutral',
            },
          ],
        },
        {
          type: 'card',
          title: '模块耦合度分布热力图',
          subtitle: arch ? `扫描时间：${arch.scannedAt}` : '展示 Top 6 高扇入/高扇出热点模块',
          gap: 8,
          children: [
            {
              type: 'svg',
              svg: buildCouplingBarChartSvg(arch?.topCoupled || []),
              width: 460,
              height: Math.max(90, 26 + Math.min(6, (arch?.topCoupled || []).length) * 26 + 14),
            },
          ],
        },
        {
          type: 'card',
          title: '循环依赖诊断与断环建议',
          subtitle: '基于 Tarjan 强连通分量算法确定性识别',
          gap: 6,
          children: cycleItems,
        },
        {
          type: 'card',
          title: '变更影响半径查询（Blast Radius）',
          subtitle: '输入待改动的相对文件或目录路径，预测上游波及范围与需补跑的测试',
          gap: 8,
          children: [
            {
              type: 'row',
              gap: 8,
              children: [
                {
                  type: 'input',
                  field: 'impactTarget',
                  placeholder: '例如 src/auth/session.ts 或 internal/extensions',
                  value: String(state.impactTarget || ''),
                  grow: 1,
                  action: { type: 'dispatch', handler: 'analyze_impact' },
                },
                {
                  type: 'button',
                  label: '计算影响半径',
                  variant: 'primary',
                  action: { type: 'dispatch', handler: 'analyze_impact' },
                },
              ],
            },
            ...(impact
              ? [
                  {
                    type: 'list_item',
                    title: `目标：${impact.targets.join(', ')}`,
                    subtitle: `风险 ${impact.riskLevel.toUpperCase()} · 直接依赖 ${impact.directCount} · 间接波及 ${impact.transitiveCount} · 受影响测试 ${impact.affectedTestCount}`,
                    meta: `${impact.impactRatio}%`,
                    tone: impact.riskLevel === 'high' ? 'danger' : impact.riskLevel === 'medium' ? 'warning' : 'success',
                  },
                ]
              : []),
          ],
        },
      ],
    },
  };
}

