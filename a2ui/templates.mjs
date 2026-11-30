import { A2UI_STANDARD_CATALOG } from './catalog.mjs';

/** 内置三套完整的 A2UI 交互模板，用于即开即用的演示与测试。 */
export const A2UI_TEMPLATES = {
  'travel-booking': {
    id: 'travel-booking',
    title: '行程预订交互表单',
    description: '演示 Card、TextField、ChoicePicker、DateTimeInput、Slider、CheckBox 与 Button 双向数据绑定。',
    messages: [
      {
        version: 'v0.9',
        createSurface: {
          surfaceId: 'travel_booking',
          root: 'booking_root',
          catalogId: A2UI_STANDARD_CATALOG.catalogId,
        },
      },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'travel_booking',
          components: [
            { id: 'booking_root', component: 'Column', children: ['booking_card'] },
            {
              id: 'booking_card',
              component: 'Card',
              children: [
                'booking_title',
                'booking_subtitle',
                'booking_divider',
                'dest_input',
                'cabin_picker',
                'depart_date',
                'budget_slider',
                'insurance_check',
                'action_row',
              ],
            },
            { id: 'booking_title', component: 'Text', text: { '@path': '/header/title' }, usageHint: 'h2' },
            { id: 'booking_subtitle', component: 'Text', text: { '@path': '/header/subtitle' }, usageHint: 'caption' },
            { id: 'booking_divider', component: 'Divider' },
            {
              id: 'dest_input',
              component: 'TextField',
              label: '目的地城市',
              placeholder: '例如：东京 / 上海',
              text: { '@path': '/form/destination' },
            },
            {
              id: 'cabin_picker',
              component: 'ChoicePicker',
              label: '舱位等级',
              value: { '@path': '/form/cabin' },
              options: [
                { label: '经济舱', value: 'economy' },
                { label: '超级经济舱', value: 'premium' },
                { label: '商务舱', value: 'business' },
              ],
            },
            {
              id: 'depart_date',
              component: 'DateTimeInput',
              label: '出发日期',
              enableDate: true,
              enableTime: false,
              value: { '@path': '/form/departDate' },
            },
            {
              id: 'budget_slider',
              component: 'Slider',
              label: '预算上限（千元）',
              minValue: 2,
              maxValue: 30,
              step: 1,
              value: { '@path': '/form/budgetK' },
            },
            {
              id: 'insurance_check',
              component: 'CheckBox',
              label: '包含航班延误与取消保障',
              value: { '@path': '/form/includeInsurance' },
            },
            { id: 'action_row', component: 'Row', children: ['submit_btn', 'reset_btn'] },
            {
              id: 'submit_btn',
              component: 'Button',
              child: 'submit_btn_label',
              primary: true,
              action: {
                name: 'submit_booking',
                context: {
                  destination: { '@path': '/form/destination' },
                  cabin: { '@path': '/form/cabin' },
                  departDate: { '@path': '/form/departDate' },
                  budgetK: { '@path': '/form/budgetK' },
                  includeInsurance: { '@path': '/form/includeInsurance' },
                },
              },
            },
            { id: 'submit_btn_label', component: 'Text', text: '提交查询航班' },
            {
              id: 'reset_btn',
              component: 'Button',
              child: 'reset_btn_label',
              action: {
                name: 'reset_booking',
                context: { destination: { '@path': '/form/destination' } },
              },
            },
            { id: 'reset_btn_label', component: 'Text', text: '重置偏好' },
          ],
        },
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'travel_booking',
          path: '/',
          value: {
            header: {
              title: '智能差旅预订向导',
              subtitle: '由 A2UI v0.9 数据模型驱动的动态生成式表单',
            },
            form: {
              destination: '东京 (HND)',
              cabin: 'premium',
              departDate: '2026-12-15',
              budgetK: 12,
              includeInsurance: true,
            },
          },
        },
      },
    ],
  },
  'release-dashboard': {
    id: 'release-dashboard',
    title: '版本发布监控看板',
    description: '演示 Tabs、ListView 数据模板展开、Text 语义标题与状态按钮交互。',
    messages: [
      {
        version: 'v0.9',
        createSurface: {
          surfaceId: 'release_dashboard',
          root: 'dash_root',
          catalogId: A2UI_STANDARD_CATALOG.catalogId,
        },
      },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'release_dashboard',
          components: [
            { id: 'dash_root', component: 'Column', children: ['dash_title', 'dash_tabs'] },
            { id: 'dash_title', component: 'Text', text: { '@path': '/release/name' }, usageHint: 'h2' },
            {
              id: 'dash_tabs',
              component: 'Tabs',
              tabItems: [
                { title: '检查项列表', child: 'checks_list' },
                { title: '发布审批', child: 'approval_card' },
              ],
            },
            {
              id: 'checks_list',
              component: 'ListView',
              itemTemplate: { componentId: 'check_item_card', path: '/checks' },
            },
            {
              id: 'check_item_card',
              component: 'Card',
              children: ['check_item_title', 'check_item_detail'],
            },
            { id: 'check_item_title', component: 'Text', text: { '@path': 'title' }, usageHint: 'h4' },
            { id: 'check_item_detail', component: 'Text', text: { '@path': 'statusText' }, usageHint: 'caption' },
            {
              id: 'approval_card',
              component: 'Card',
              children: ['approval_note', 'approval_btn'],
            },
            { id: 'approval_note', component: 'TextField', label: '发布备注', text: { '@path': '/release/note' } },
            {
              id: 'approval_btn',
              component: 'Button',
              child: 'approval_btn_text',
              primary: true,
              action: {
                name: 'approve_release',
                context: {
                  release: { '@path': '/release/name' },
                  note: { '@path': '/release/note' },
                },
              },
            },
            { id: 'approval_btn_text', component: 'Text', text: '批准全量发布' },
          ],
        },
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'release_dashboard',
          path: '/',
          value: {
            release: {
              name: 'Reeve v0.1.015 灰度发布看板',
              note: '所有端到端冒烟测试与性能门禁均已通过',
            },
            checks: [
              { title: 'Go 后端单测 (-race)', statusText: '通过 · 耗时 18.4s · 覆盖率 82%' },
              { title: '桌面端打包签名校验', statusText: '通过 · macOS Universal 已就绪' },
              { title: 'A2UI 插件协议一致性', statusText: '通过 · 支持 v0.8 / v0.9 / v1.0' },
            ],
          },
        },
      },
    ],
  },
  'incident-triage': {
    id: 'incident-triage',
    title: '线上故障排查工单',
    description: '演示 v1.0 agent_to_renderer 信封、Modal 折叠详情与高优先级事件流转。',
    messages: [
      {
        version: 'v1.0',
        agent_to_renderer: {
          createSurface: {
            surfaceId: 'incident_triage',
            root: 'inc_root',
            '@catalogId': A2UI_STANDARD_CATALOG.v1CatalogId,
          },
        },
      },
      {
        version: 'v1.0',
        agent_to_renderer: {
          updateComponents: {
            surfaceId: 'incident_triage',
            components: [
              { id: 'inc_root', component: 'Column', children: ['inc_card', 'inc_modal'] },
              {
                id: 'inc_card',
                component: 'Card',
                children: ['inc_title', 'inc_severity', 'inc_summary', 'inc_ack_btn'],
              },
              { id: 'inc_title', component: 'Text', text: { '@path': '/incident/title' }, usageHint: 'h2' },
              {
                id: 'inc_severity',
                component: 'ChoicePicker',
                label: '定级评估',
                value: { '@path': '/incident/severity' },
                options: [
                  { label: 'P0 阻断', value: 'P0' },
                  { label: 'P1 严重', value: 'P1' },
                  { label: 'P2 一般', value: 'P2' },
                ],
              },
              {
                id: 'inc_summary',
                component: 'TextField',
                label: '处置结论',
                textFieldType: 'longText',
                text: { '@path': '/incident/actionPlan' },
              },
              {
                id: 'inc_ack_btn',
                component: 'Button',
                child: 'inc_ack_label',
                primary: true,
                action: {
                  name: 'escalate_incident',
                  context: {
                    incidentId: { '@path': '/incident/id' },
                    severity: { '@path': '/incident/severity' },
                    actionPlan: { '@path': '/incident/actionPlan' },
                  },
                },
              },
              { id: 'inc_ack_label', component: 'Text', text: '确认响应并同步值班频道' },
              {
                id: 'inc_modal',
                component: 'Modal',
                title: '最近错误堆栈与影响面',
                entryPointChild: 'inc_modal_entry',
                contentChild: 'inc_modal_body',
              },
              { id: 'inc_modal_entry', component: 'Text', text: '查看诊断细节' },
              { id: 'inc_modal_body', component: 'Text', text: { '@path': '/incident/trace' } },
            ],
          },
        },
      },
      {
        version: 'v1.0',
        agent_to_renderer: {
          updateDataModel: {
            surfaceId: 'incident_triage',
            '@path': '/',
            value: {
              incident: {
                id: 'INC-2026-884',
                title: '支付网关上游延迟毛刺 (ap-east-1)',
                severity: 'P1',
                actionPlan: '切换至备用节点池并保持限流阈值 800 RPS 观察 10 分钟。',
                trace: 'upstream timeout after 3000ms at gateway/pool.go:214 (affected 1.8% requests)',
              },
            },
          },
        },
      },
    ],
  },
};
