// TaleWeaver 全局类型定义（与 Rust 后端 / 产品文档 06 对齐）

// ===== 作品与层级（五类作品树）=====
// 小说=卷→章、影视=集→场、舞台=幕→场、短剧=集(单层)、动漫=集→分镜(Cut)
export type ProjectType = "novel" | "film" | "stage" | "short" | "animation";

export interface ProjectSummary {
  id: string;
  title: string;
  type: ProjectType | null;
  author?: string;
  /** 书架状态分组：未归类 / 挖坑中 / 已完成 / 已弃坑（缺省按未归类） */
  status?: string;
  /** 封面底色 #RRGGBB */
  coverColor?: string;
  /** 封面图标编号（见 covericons.ts） */
  icon?: string;
  /** 图标颜色 #RRGGBB */
  iconColor?: string;
  /** 封面图片：作品 assets/ 下的文件名 */
  coverImage?: string;
  /** 全书当前字数 */
  wordCount: number;
  /** 累计实际编辑分钟数 */
  editMinutes: number;
}

export interface DocumentSummary {
  id: string;
  kind: string;
  title: string;
  group_id: string | null;
  word_count: number | null;
  finalized?: boolean; // 已定稿（存在正式版本），左栏条目显示 ✓
}

export interface ManuscriptGroup {
  id: string;
  title: string;
}

export interface ProjectDetails {
  id: string;
  title: string;
  type: ProjectType;
  template: string | null;
  author?: string;
  status?: string;
  coverColor?: string;
  icon?: string;
  iconColor?: string;
  coverImage?: string;
  documents: DocumentSummary[];
  groups: ManuscriptGroup[];
}

// ===== 版本体系 =====
export type RevisionSource = "manual" | "automatic" | "protect" | "restore";

export interface RevisionSummary {
  id: string;
  label: string;
  created_at: string;
  source: RevisionSource;
}

export interface Work {
  generation: number;
  document: unknown; // Tiptap JSON 文档树
  history: RevisionSummary[];
  recovery: boolean;
}

export interface SaveResult {
  generation: number;
  hash: string;
  history_changed?: boolean;
  history_warning: boolean;
}

// ===== 标记系统（6 类）=====
export type MarkerType =
  | "highlight" // 高亮（6 色可命名）
  | "foreshadow" // 伏笔（下划线，未回收/已回收）
  | "character" // 角色（描边标签，分类色）
  | "setting" // 设定（描边标签，设定色）
  | "comment" // 批注（右上角角标）
  | "status"; // 状态（短标签胶囊）

// 后端 markers() 扫描结果（全书标记，供左树高亮筛选 / 右树大纲展示 / 提及章节反查）
export interface Marker {
  type: MarkerType;
  text: string;
  note?: string | boolean; // 伏笔=是否已回收(布尔) / 批注=内容 / 状态=标签
  /** 伏笔配对 id（新建时生成，回收据此找到原伏笔） */
  foreshadowId?: string;
  /** 伏笔回收位置：章节 id */
  recoveredDoc?: string;
  /** 伏笔回收位置：文字 */
  recoveredText?: string;
  /**
   * 伏笔标记的位别（1.4.0 #5）：true = 填坑处（回收动作留下的标记），
   * false / 缺省 = 埋坑处。旧数据无此字段，一律按埋坑处解读。
   */
  recovery?: boolean;
  /** 高亮色槽 key（red/orange/yellow/green/blue/purple/pink）；旧数据为空时看 color */
  key?: string;
  color?: string; // 高亮颜色（hex，仅旧数据有）
  /** 角色 / 设定标记关联的资料 id（「提及章节」据此反查） */
  refId?: string;
  /** 角色 / 设定标记上显示的名字 */
  label?: string;
  /** 该文字在正文出现的总次数（含未标记的重复提及；后端扫描时算入） */
  count?: number;
  /** 名字扫描兜底条目（1.4.0：章内没有任何标记但正文出现过名字，由后端补出） */
  synthetic?: boolean;
  documentId: string;
  documentTitle: string;
}

// ===== 角色 / 称谓 / 设定 =====
export type AliasType = "本名" | "昵称" | "尊称" | "化名" | "绰号" | "代号" | "编号" | "自定义";

export interface Alias {
  text: string;
  type: AliasType;
  used_by?: string; // 可选：谁会这样叫他，留空=通用
  note?: string;
}

/** 角色分类（文档 02 第 7.3 节 / 06 第 4.5 节）：分类色用于正文描边标签 */
export interface CharacterCategory {
  id: string;
  name: string;
  /** 分类色（正文提及标记的描边色） */
  color: string;
  /** 此分类角色在正文中的提及高亮是否开启（照蓝本：分类级开关） */
  highlight: boolean;
}

export interface Character {
  id: string;
  name: string; // 主称谓
  /** 所属分类 id */
  categoryId?: string;
  /** 旧数据的分类色（分类实体出现前按角色存），有分类时以分类色为准 */
  category_color?: string;
  aliases: Alias[];
  bio?: string; // 小传
  /** 表格模式的扩展字段：列名 -> 内容（背景 / 性格 / 外貌 / 其他 / 自定义列） */
  fields?: Record<string, string>;
  mention_count?: number; // 提及章节数（由索引重算）
}

/** 设定分类：用户自定义分组；设定色固定，不带颜色字段 */
export interface SettingCategory {
  id: string;
  name: string;
  /** 此分类设定在正文中的提及高亮是否开启 */
  highlight: boolean;
}

export interface Setting {
  id: string;
  name: string;
  /** 所属分类 id */
  categoryId?: string;
  /** 旧数据按名字记的分类（迁移用） */
  category?: string;
  content?: string;
  /** 子设定（无限层，用户 2026-12-07 定） */
  children?: Setting[];
}

// ===== 灵感箱 =====
export interface InspirationItem {
  id: string;
  text: string;
  image?: string;
  link?: string;
  tags: string[];
  /** 锚点：挂在某章（可选带一段正文做定位提示） */
  anchor?: { document_id: string; text?: string } | null;
  /** 钉住：写作时固定在面板顶部（只显示锚定当前章 + 未锚定的） */
  pinned?: boolean;
  created_at: string;
}

// ===== 作品资料（planning_state.content 结构）=====
// 大纲 = 目录树（总纲 → 卷纲 → 章纲，结构由作品层级决定）+ 每纲一段富文本正文（文档 06 第 4.2 节）
// 正文存 HTML：纯文本入口（新建卷弹窗）按行转成段落，与富文本是同一份数据。
export interface OutlineNode {
  id: string;
  text: string;
  children?: OutlineNode[];
}

/** 一份纲的正文（富文本 HTML） */
export type OutlineBody = string;

/** 导图节点上的标记（与大纲正文选字标记同源） */
export type OutlineMarkType = "foreshadow" | "comment" | "status";
export interface OutlineMark {
  type: OutlineMarkType;
  /** 批注内容 / 状态标签 */
  text?: string;
  /** 伏笔是否已回收 */
  resolved?: boolean;
  /** 回收位置文字 */
  recoveredText?: string;
  /** 回收位置的大纲 key / 章节 id */
  recoveredAt?: string;
}

/** 大纲导图节点；根节点固定不入库，数组存的是根的子节点（最多 5 层） */
export interface OutlineTreeNode {
  id: string;
  text: string;
  children?: OutlineTreeNode[];
  marks?: OutlineMark[];
}

export interface OutlineData {
  total?: OutlineBody; // 总纲
  groups?: Record<string, OutlineBody>; // groupId -> 卷纲 / 集纲 / 幕纲
  chapters?: Record<string, OutlineBody>; // documentId -> 章纲
  /** 导图树（树为主数据）；key = total / g:<groupId> / c:<documentId> */
  trees?: Record<string, OutlineTreeNode[]>;
}

// ===== 脑图（构思工具，与章节结构无关）=====
// 用户 2026-12-07 定：脑图是构思与思考的产物，不是确定的产物；
// 大纲与实际章节完全对应（伏笔 / 状态 / 批注都与章节锚定），脑图不绑章节。
export interface MindMapItem {
  id: string;
  /** 用户自由命名 */
  name: string;
  /** 展开方式（simple-mind-map 布局值） */
  layout: string;
  /** 主题（我们自定义的 5 套） */
  theme: string;
  /** 节点树：{ data: { text, uid, richText, _fullText? }, children: [] } */
  data: unknown;
  createdAt: string;
  updatedAt: string;
  /**
   * 1.8.0：来源。只有「从外部文件导入」的脑图才带这个字段，手建脑图没有。
   * 用来在列表上显示来源名，以及结果页说清「这张图从哪来」。
   */
  source?: {
    /** 导入时的文件名（不含扩展名） */
    name: string;
    importedAt: string;
  };
  /**
   * 1.8.0：最近一次成功「转为…」的时间。带上它 = 列表上显示「已转换」角标。
   * 只是标记，不影响任何写入逻辑；用户之后随便改脑图也不会清掉它
   * （改过的图再转一次是允许的，那时 updatedAt 会更新）。
   */
  convertedAt?: string;
}

// ===== 1.8.0 脑图导入 =====

/** 后端 `/mindmap/parse` 的返回（结构见《1.8.0-架构设计》§4.1） */
export interface MindmapRawNode {
  text: string;
  children: MindmapRawNode[];
}

export interface MindmapParseResult {
  format: "xmind" | "freemind" | "opml";
  root: MindmapRawNode;
  stats: {
    nodes: number;
    maxDepth: number;
    /** 超过 64 层被折叠掉的节点数（防爆栈，不是产品 6 层上限） */
    truncatedDepth: number;
    /**
     * 文字超 20 字的节点数。**计数口径是 UTF-16 code unit**（与前端 `plain.length` 一致），
     * 一个 emoji 记 2 个字符。写提示文案时不要写死「超过 20 字」，
     * 否则 emoji 场景会和这个数字对不上。
     */
    textsOver20: number;
    /** >1 表示源文件有多个画布，我们只导入了第一个 */
    multiCanvas: number;
  };
  /** XMind 的结构类建议（timeline / fishbone / organizationStructure…），前端可自行决定是否采用 */
  layoutHint?: string | null;
  /** true = 源文件里有未转义的 `&`，我们按原样读了（不是我们改坏的） */
  lenientXml?: boolean;
}

// ===== 1.8.0 结构批量写入 =====

/** `/projects/{id}/structure/apply` 的请求体（§4.3） */
export interface StructureRequest {
  mode: "append" | "rebuild";
  /** mode=rebuild 时必填。keep=正文变未归属 / purge=正文一并删 */
  rebuild?: { text: "keep" | "purge" };
  groups: { title: string; documents: { title: string }[] }[];
  /** 短剧 / 无卷时的落点 */
  looseDocuments: { title: string }[];
}

export interface StructureResult {
  removed: { groups: number; documents: number; releasedDocuments: number };
  groups: { id: string; title: string; documents: { id: string; title: string }[] }[];
  looseDocuments: { id: string; title: string }[];
}

// ===== 1.8.0 映射模型与转换（§5.3）=====

export type NodeLevel =
  | "volume"
  | "chapter"
  | "plot"
  | "character"
  | "setting"
  | "note"
  | "ignore";

/** 判定来源：AI 还是规则。用户手改只打 `touched`，不改 source 语义 */
export type JudgeSource = "ai" | "rule";

export interface MapNode {
  /** "n1" / "n2.1"：按路径生成的稳定短 id，跨渲染不变（AI 结果靠它回填） */
  key: string;
  /** ⭐ 完整原文（`fullTextOf`），不是画布上截断后的 20 字 */
  text: string;
  /** 1 = 根（D-2：根不建卷不建章，只作主题容器） */
  depth: number;
  level: NodeLevel;
  source: JudgeSource;
  /** 用户手动改过 level（UI 打「已调整」角标） */
  touched?: boolean;
  /** 该分支 AI 失败、已回落规则（预览行标注「本分支已回落规则」） */
  fellBack?: boolean;
  /** AI 失败且不可回落（剧本四类），必须用户手动指定层级才能转换 */
  needsManual?: boolean;
  children: MapNode[];
}

export interface MapPlan {
  /** 根节点，level 恒为 "note" */
  root: MapNode;
  /** 扁平索引，供 AI 结果回填 / 预览行定位 */
  byKey: Map<string, MapNode>;
  /**
   * 作品类型。**落点判定要用它**：短剧是单层作品，同一个「卷」层级在短剧里必须落成「集」
   * （looseDocument）而不是真建卷，否则预览说「1 卷」、执行建出「0 卷 1 集」。
   *
   * 可选：老调用方（测试里手搓的 plan）不填时按 `novel` 算 —— 那是最保守的默认，
   * 不会把卷误算成集。
   */
  type?: ProjectType;
}

export interface ConvertTargets {
  outline: boolean;
  characters: boolean;
  setting: boolean;
}

export type ConvertDest = "new" | "append" | "rebuild";

export interface ConvertDraft {
  dest: ConvertDest;
  targets: ConvertTargets;
  newTitle?: string;
  newType?: ProjectType;
  /** D-1：只在点「开始转换」时弹框采集，不给默认值 */
  rebuildText?: "keep" | "purge";
}

export interface ConvertCounts {
  volumes: number;
  chapters: number;
  characters: number;
  settings: number;
  /** 含整棵被忽略的子树 */
  ignored: number;
  /** 超大纲 5 层被折叠的节点数（P1-03） */
  overflowDepth: number;
  /** 卷/章名超 100 字被截断的数量（后端硬限） */
  overLongTitle: number;
  /**
   * 被判成卷 / 章、但**结构上放不进去**因而不会创建的节点数。
   * 目前只有一种：卷挂在卷下面（卷不能嵌套卷）。
   * 必须单独计数并在预览里说出来 —— 否则用户看到「3 卷」而实际建出 2 卷。
   * 可选：老调用方不填按 0 处理。
   */
  dropped?: number;
}

/** 转换结果页的数据（§6.3） */
export interface ConvertReport {
  created: ConvertCounts;
  /** 同名已存在而跳过的条目（可展开查看） */
  skipped: { characters: string[]; settings: string[] };
  /** 失败位置（例如「写纲」），空数组 = 全部成功 */
  failures: { at: string; reason: string }[];
  /**
   * 结构已建好、但纲内容没写进去时的待重试载荷。
   * 存在它 = 结果页显示「纲内容未写入」+「重试写入纲」按钮。
   * 不回滚结构（D-3）：结构本身是有效产物。
   */
  outlinePending?: Planning;
  /**
   * ⭐ **这份结果实际写进了哪个作品**。
   *
   * 平时等于调用 `execute()` 时传的 projectId，但 `dest = "new"` 时会是一个**新建作品的 id**。
   * 有它才能正确重试写纲：拿原作品 id 去 `saveConversion` 会把这份纲写进**另一个作品**
   * （用户在结果页看到「重试成功」，内容却落在别处，属于最难发现的一类错误）。
   *
   * 可选：老调用方（测试里手搓的 report）不填时，结果页回落到 props 的 projectId。
   */
  targetProjectId?: string;
}

export interface Planning {
  characters?: Character[];
  /** 角色分类（分类色 + 提及高亮开关） */
  characterCategories?: CharacterCategory[];
  /** 角色表格模式的列（默认 背景 / 性格 / 外貌 / 其他，可加自定义列） */
  characterColumns?: string[];
  settings?: Setting[];
  /** 设定分类 */
  settingCategories?: SettingCategory[];
  outline?: OutlineData;
  inspiration?: InspirationItem[];
  /** 脑图（多份，作品级） */
  mindmaps?: MindMapItem[];
  /** 作品级排版参数（文档 06 第 4.3 节：字号 / 行高 / 行宽 / 段间空行 / 首行缩进 / 文字颜色 / 加粗 / 字体） */
  typography?: import("./theme").Typography;
}

// ===== AI =====
export type AiCategory = "extract" | "refine" | "generate" | "qa" | "assist";

export interface AiProviderConfig {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  thinkingModel?: string;
  pricePerToken?: number;
  balance?: number;
}

// AI 配置状态（后端返回，隐藏真实 Key，只给 hasKey）
export interface AiUsage {
  prompt: number;
  completion: number;
  total: number;
}

/** 思考能力的调节方式（文档 01 第 5.2 节，按平台原生标准暴露） */
export type AiThinkingKind = "effort" | "budget" | "model" | "none";

export interface AiConfigStatus {
  provider: string;
  baseUrl: string;
  hasKey: boolean;
  model: string;
  thinkingModel?: string | null;
  /** OpenAI 系 reasoning_effort：low / medium / high */
  reasoningEffort?: string | null;
  /** Gemini 系 thinkingBudget（思考 token 预算） */
  thinkingBudget?: number | null;
  thinkingKind: AiThinkingKind;
  pricePerToken?: number | null;
  /**
   * 1.8.4：写前上下文包的字符预算。null / 缺省 = 还没设过，后端按默认值（8000）走。
   * 真正的装箱在 Rust 侧（`ai_context.rs`），这里只负责记住用户的选择。
   */
  contextBudget?: number | null;
  /** 没设过时后端用的默认预算，界面上要给用户看到「不填就是这么多」 */
  contextBudgetDefault?: number;
  balance?: number | null;
  /** 该平台是否提供官方余额查询接口（目前只有 DeepSeek） */
  balanceQuery: boolean;
  usage: AiUsage;
  /** 按单价折算的费用；没填单价时为 null */
  cost?: number | null;
}
