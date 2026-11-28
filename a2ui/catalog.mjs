// Google A2UI（Agent-to-User Interface）协议解析、校验、数据绑定与状态注册表内核。
// 严禁向 stdout 写入任何非协议文本（禁止 console.log）。

export const A2UI_PROTOCOL_VERSIONS = ['v0.8', 'v0.9', 'v1.0'];

export const A2UI_MIME_TYPES = ['application/a2ui+json', 'application/json+a2ui'];

export const A2UI_STANDARD_CATALOG = {
  catalogId: 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json',
  legacyCatalogId: 'https://a2ui.org/specification/v0_8/standard_catalog_definition.json',
  v1CatalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
  versions: A2UI_PROTOCOL_VERSIONS,
  mimeTypes: A2UI_MIME_TYPES,
  components: {
    Column: {
      category: 'layout',
      description: '垂直弹性布局容器，支持 children 与 distribution/alignment。',
      props: ['children', 'distribution', 'alignment', 'weight'],
    },
    Row: {
      category: 'layout',
      description: '水平弹性布局容器，支持 children 与 distribution/alignment。',
      props: ['children', 'distribution', 'alignment', 'weight'],
    },
    Card: {
      category: 'layout',
      description: '带表面背景与边框的圆角卡片容器，通过 child 或 children 容纳子组件。',
      props: ['child', 'children', 'title', 'subtitle', 'weight'],
    },
    List: {
      category: 'layout',
      description: '列表容器，支持静态 children 或基于 dataBinding/template 的动态列表项展开。',
      props: ['children', 'direction', 'alignment', 'template', 'itemTemplate'],
    },
    ListView: {
      category: 'layout',
      description: 'v0.9/v1.0 数据驱动列表视图，通过 itemTemplate/template 渲染数组数据。',
      props: ['children', 'itemTemplate', 'template', 'direction'],
    },
    Tabs: {
      category: 'layout',
      description: '多标签页切换容器，tabItems 每项包含 title/label 与 child。',
      props: ['tabItems', 'tabs', 'activeTab'],
    },
    Modal: {
      category: 'layout',
      description: '模态/聚焦浮层容器，由 entryPointChild 与 contentChild 组成。',
      props: ['entryPointChild', 'contentChild', 'title', 'open'],
    },
    Divider: {
      category: 'layout',
      description: '水平或垂直分割线。',
      props: ['axis'],
    },
    Text: {
      category: 'display',
      description: '文本与富文本展示组件，usageHint 支持 h1/h2/h3/h4/h5/caption/body。',
      props: ['text', 'usageHint', 'variant'],
    },
    Image: {
      category: 'display',
      description: '图片展示组件，通过 url、alt 与 usageHint 描述图像尺寸与语义。',
      props: ['url', 'alt', 'fit', 'usageHint'],
    },
    Icon: {
      category: 'display',
      description: '标准语义图标组件。',
      props: ['name'],
    },
    Video: {
      category: 'display',
      description: '视频播放器组件。',
      props: ['url', 'posterUrl'],
    },
    AudioPlayer: {
      category: 'display',
      description: '音频播放器组件。',
      props: ['url', 'description'],
    },
    Button: {
      category: 'input',
      description: '交互触发按钮，包含 child（或 label）与 action（name + context）。',
      props: ['child', 'label', 'primary', 'variant', 'action'],
    },
    TextField: {
      category: 'input',
      description: '单行或多行文本输入框，支持 text/value 双向绑定与 textFieldType。',
      props: ['label', 'text', 'value', 'placeholder', 'textFieldType', 'validationRegexp'],
    },
    CheckBox: {
      category: 'input',
      description: '布尔复选框/开关组件，支持 value/checked 双向绑定。',
      props: ['label', 'value', 'checked'],
    },
    Slider: {
      category: 'input',
      description: '连续或离散数值滑块组件，支持 minValue/maxValue/step 与 value 绑定。',
      props: ['label', 'value', 'minValue', 'maxValue', 'min', 'max', 'step'],
    },
    ChoicePicker: {
      category: 'input',
      description: '选项选择器（单选或多选），options 含 label 与 value。',
      props: ['label', 'options', 'value', 'selections', 'variant', 'maxAllowedSelections'],
    },
    MultipleChoice: {
      category: 'input',
      description: 'v0.8 选项选择器兼容组件，支持 options 与 selections 绑定。',
      props: ['label', 'options', 'selections', 'maxAllowedSelections'],
    },
    DateTimeInput: {
      category: 'input',
      description: '日期与时间输入组件，支持 enableDate/enableTime 与 value 绑定。',
      props: ['label', 'value', 'enableDate', 'enableTime', 'min', 'max'],
    },
  },
};
