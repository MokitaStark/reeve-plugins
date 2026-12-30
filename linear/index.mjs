import {
  isLoopbackHost,
  isBlockedMetadataOrLinkLocalHost,
  assertSafeHttpBaseUrl as _sharedAssertSafeHttpBaseUrl,
  readBoundedText,
  readBoundedJson,
} from '../_shared/http.mjs';
function assertSafeHttpBaseUrl(rawUrl, label = 'LINEAR_API_URL') {
  return _sharedAssertSafeHttpBaseUrl(rawUrl, label);
}

function sanitizeLinearMessage(raw) {
  let msg = String(raw || '');
  const apiKey = String(process.env.LINEAR_API_KEY || '').trim();
  if (apiKey.length >= 4) {
    msg = msg.split(apiKey).join('***');
  }
  return msg
    .replace(/\blin_api_[A-Za-z0-9_]+/g, 'lin_api_***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

async function linearGraphql(_args, query, variables = {}) {
  const apiKey = String(process.env.LINEAR_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('缺少 Linear 访问密钥，请配置环境变量 LINEAR_API_KEY');
  }
  const url = assertSafeHttpBaseUrl(process.env.LINEAR_API_URL || 'https://api.linear.app/graphql', 'LINEAR_API_URL');
  const authorization = apiKey.startsWith('lin_api_')
    ? apiKey
    : /^Bearer\s+/i.test(apiKey)
      ? apiKey
      : `Bearer ${apiKey}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Reeve-Linear-Plugin/1.0',
      },
      body: JSON.stringify({ query, variables }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Linear 网络请求失败：${sanitizeLinearMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok || parsed?.errors?.length) {
    const msg = parsed?.errors?.[0]?.message || res.statusText || 'GraphQL 请求失败';
    throw new Error(`Linear API 错误 (${res.status})：${sanitizeLinearMessage(msg)}`);
  }
  return parsed?.data || {};
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_teams(args = {}) {
    const data = await linearGraphql(
      args,
      `query ListTeams {
        teams {
          nodes {
            id
            key
            name
            states { nodes { id name type } }
          }
        }
      }`,
    );
    const nodes = data?.teams?.nodes || [];
    return {
      count: nodes.length,
      teams: nodes.map((t) => ({
        id: t.id,
        key: t.key,
        name: t.name,
        states: t.states?.nodes || [],
      })),
    };
  },

  async list_issues(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const filter = {};
    if (args.teamKey) filter.team = { key: { eq: String(args.teamKey).trim() } };
    if (args.state) filter.state = { name: { eqIgnoreCase: String(args.state).trim() } };
    if (args.query) {
      filter.or = [
        { title: { containsIgnoreCase: String(args.query).trim() } },
        { description: { containsIgnoreCase: String(args.query).trim() } },
      ];
    }

    const data = await linearGraphql(
      args,
      `query ListIssues($first: Int, $filter: IssueFilter) {
        issues(first: $first, filter: $filter) {
          nodes {
            id
            identifier
            title
            priority
            url
            updatedAt
            state { id name type }
            assignee { name email }
            team { id key name }
          }
        }
      }`,
      { first: limit, filter: Object.keys(filter).length > 0 ? filter : undefined },
    );
    const nodes = data?.issues?.nodes || [];
    return {
      count: nodes.length,
      issues: nodes,
    };
  },

  async get_issue(args = {}) {
    const id = String(args.id || '').trim();
    if (!id) throw new Error('Issue id 不能为空');
    const data = await linearGraphql(
      args,
      `query GetIssue($id: String!) {
        issue(id: $id) {
          id
          identifier
          title
          description
          priority
          url
          state { id name type }
          assignee { name email }
          comments(first: 20) {
            nodes {
              id
              body
              createdAt
              user { name }
            }
          }
        }
      }`,
      { id },
    );
    if (!data?.issue) throw new Error(`未找到 Linear Issue：${id}`);
    return {
      ...data.issue,
      comments: data.issue.comments?.nodes || [],
    };
  },

  async create_issue(args = {}) {
    const teamId = String(args.teamId || '').trim();
    const title = String(args.title || '').trim();
    if (!teamId || !title) throw new Error('teamId 与 title 均为必填');
    const input = {
      teamId,
      title,
      description: args.description || undefined,
      priority: args.priority,
      stateId: args.stateId || undefined,
    };
    const data = await linearGraphql(
      args,
      `mutation CreateIssue($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue { id identifier title url state { name } }
        }
      }`,
      { input },
    );
    return {
      ok: Boolean(data?.issueCreate?.success),
      issue: data?.issueCreate?.issue || null,
    };
  },

  async update_issue(args = {}) {
    const id = String(args.id || '').trim();
    if (!id) throw new Error('Issue id 不能为空');
    const input = {};
    if (args.stateId) input.stateId = args.stateId;
    if (args.title) input.title = args.title;
    if (args.priority !== undefined) input.priority = args.priority;

    let updated = null;
    if (Object.keys(input).length > 0) {
      const res = await linearGraphql(
        args,
        `mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
          issueUpdate(id: $id, input: $input) {
            success
            issue { id identifier title url state { id name } }
          }
        }`,
        { id, input },
      );
      updated = res?.issueUpdate?.issue || null;
    }

    let commentCreated = false;
    if (args.comment) {
      const cRes = await linearGraphql(
        args,
        `mutation CreateComment($input: CommentCreateInput!) {
          commentCreate(input: $input) { success }
        }`,
        { input: { issueId: id, body: String(args.comment) } },
      );
      commentCreated = Boolean(cRes?.commentCreate?.success);
    }

    return {
      ok: true,
      issue: updated,
      commentCreated,
    };
  },
};

function renderLinearPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const hasKey = Boolean(String(process.env.LINEAR_API_KEY || '').trim());
  const probe = state.lastProbe || null;

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const issue of (probe.issues || []).slice(0, 6)) {
        listNodes.push({
          type: 'list_item',
          title: `${issue.identifier} · ${issue.title}`,
          subtitle: issue.state?.name || '未知状态',
          meta: issue.assignee?.name || issue.team?.key || '',
          action: {
            type: 'insert_text',
            text: `请调用 linear 插件读取 Issue ${issue.identifier} 的详细描述与评论，并协助完成代码实现。`,
          },
        });
      }
      if ((probe.issues || []).length === 0) {
        listNodes.push({ type: 'empty', title: '暂无待办 Issue', subtitle: `已同步 ${probe.teamCount || 0} 个团队` });
      }
    } else {
      listNodes.push({ type: 'text', text: `同步失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: hasKey ? '点击同步团队与最新 Issue' : '缺少 LINEAR_API_KEY',
      subtitle: '配置 LINEAR_API_KEY 后可一键拉取 Issue 并回填输入框',
    });
  }

  return {
    badgeText: probe?.ok ? `${probe.issueCount}` : hasKey ? '就绪' : '未配置',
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
                { type: 'text', text: 'GraphQL 工作流 · 敏捷 Issue 同步', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: hasKey ? '凭据就绪' : '待配置密钥',
              tone: hasKey ? 'success' : 'warning',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              label: '团队数量',
              value: probe?.ok ? `${probe.teamCount}` : '—',
              meta: hasKey ? 'GraphQL API' : '需 LINEAR_API_KEY',
            },
            {
              type: 'stat',
              label: '最近 Issue',
              value: probe?.ok ? `${probe.issueCount}` : '—',
              meta: probe?.updatedAt || '点击同步',
            },
          ],
        },
        {
          type: 'button',
          label: '同步团队与最新 Issue',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '敏捷协同快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '拉取高优待办并拆解方案',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 linear 插件查询高优先级待处理 Issue，结合当前代码仓库给出实施方案。',
              },
            },
            {
              type: 'button',
              label: '将当前变更创建为新 Issue',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请根据我们当前讨论的待办事项，先查询 Linear 团队并在对应团队中创建结构化 Issue。',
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
      return renderLinearPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const [teamsRes, issuesRes] = await Promise.all([
            tools.list_teams({}),
            tools.list_issues({ limit: 8 }),
          ]);
          nextState.lastProbe = {
            ok: true,
            teamCount: teamsRes.count || 0,
            issueCount: issuesRes.count || 0,
            issues: issuesRes.issues || [],
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderLinearPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `已同步 ${teamsRes.count} 个团队与 ${issuesRes.count} 条 Issue` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderLinearPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `同步失败：${nextState.lastProbe.error}` };
        }
      }
      return renderLinearPanel({ ...ctx, state: nextState });
    },
  },
};
