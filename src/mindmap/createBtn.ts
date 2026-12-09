// 脑图「＋」按钮插件（照蓝本 activeCreateBtn / hoverCreateBtn，2026-12-07 用户定）
//
// 蓝本行为（读蓝本源码确认）：
//   · 右侧按钮 = 插入下级主题；下方按钮 = 插入同级主题（根节点没有同级，下方也变成下级）
//   · 「时间轴 / 鱼骨」布局的第一层节点：右侧 = 同级、下方 = 下级；节点朝上时下方按钮改到上方
//   · 「时间轴」布局的第一层节点额外有左侧按钮 = 在另一侧插入同级
//   · 悬停节点或选中（单选）节点时出现；点完立刻进入编辑态
//   · 层级到上限时不再插入并提示
// 与蓝本的两处有意差异：
//   1. 按钮带原生提示（<title>），直接写明「同级 / 下级」——用户明确要求
//   2. 蓝本根节点用 INSERT_CHILD_NODE_FIRST（插到最前），本库没有该命令，统一插到末尾

/** 可变配置：组件挂载时填，插件在运行时读取（避免插件注册早于组件） */
export const createBtnConfig: {
  /** 层级上限（含根），与脑图窗一致 */
  maxDepth: number;
  /** 触到上限时的提示 */
  onLimit?: (msg: string) => void;
} = { maxDepth: 6 };

const TIMELINE = "timeline";
const FISHBONE = "fishbone";
const VERTICAL_TIMELINE = "verticalTimeline";

const SVG_NS = "http://www.w3.org/2000/svg";

/** 圆底加号；颜色走项目色变量 */
function icon(color: string): string {
  return (
    `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="${SVG_NS}">` +
    `<circle cx="10" cy="10" r="9.5" fill="var(--card, #ffffff)" stroke="var(--line, #e5e0d8)"/>` +
    `<rect x="9.25" y="5.5" width="1.5" height="9" rx="0.75" fill="${color}"/>` +
    `<rect x="5.5" y="9.25" width="9" height="1.5" rx="0.75" fill="${color}"/>` +
    `</svg>`
  );
}

const ICON_NORMAL = icon("var(--text-dim, #6b6560)");
const ICON_HOVER = icon("var(--accent, #e0567c)");

type BtnKey = "child" | "next" | "left";

interface Btn {
  group: any;
  iconNode: any;
  rect: any;
}

export default class CreateBtn {
  static instanceName = "twCreateBtn";

  private mindMap: any;
  private node: any = null;
  private shown = false;
  private btns: Partial<Record<BtnKey, Btn>> = {};
  private placeholders: any[] = [];

  constructor({ mindMap }: { mindMap: any }) {
    this.mindMap = mindMap;
    this.bindEvent();
  }

  // ---------- 事件 ----------
  private bindEvent() {
    this.handleNodeActive = this.handleNodeActive.bind(this);
    this.handleMouseEnter = this.handleMouseEnter.bind(this);
    this.handleMouseLeave = this.handleMouseLeave.bind(this);
    this.handleExpandBtnClick = this.handleExpandBtnClick.bind(this);
    this.sync = this.sync.bind(this);
    const m = this.mindMap;
    m.on("node_active", this.handleNodeActive);
    m.on("node_mouseenter", this.handleMouseEnter);
    m.on("node_mouseleave", this.handleMouseLeave);
    m.on("expand_btn_click", this.handleExpandBtnClick);
    m.on("node_tree_render_end", this.sync);
    m.on("data_change", this.sync);
  }

  private unbindEvent() {
    const m = this.mindMap;
    m.off("node_active", this.handleNodeActive);
    m.off("node_mouseenter", this.handleMouseEnter);
    m.off("node_mouseleave", this.handleMouseLeave);
    m.off("expand_btn_click", this.handleExpandBtnClick);
    m.off("node_tree_render_end", this.sync);
    m.off("data_change", this.sync);
  }

  beforePluginRemove() {
    this.remove();
    this.unbindEvent();
  }

  beforePluginDestroy() {
    this.remove();
    this.unbindEvent();
  }

  private handleNodeActive(_node: any, list: any[]) {
    this.remove();
    // 蓝本：只有单选时才出按钮
    if (list?.length === 1) this.show(list[0]);
  }

  private handleMouseEnter(node: any) {
    if (!node?.getData?.("isActive")) this.show(node);
  }

  private handleMouseLeave(node: any) {
    // 选中态的节点不因为鼠标移开而收起按钮
    if (node?.getData?.("isActive")) return;
    if (this.node === node) this.hide();
  }

  private handleExpandBtnClick() {
    // 蓝本：点折叠按钮（⊖）时清掉选中
    this.mindMap.renderer?.clearActiveNodeList?.();
  }

  // ---------- 显示 / 隐藏 ----------
  private show(node: any) {
    if (!node) return;
    if (this.node && this.node !== node) this.remove();
    this.node = node;
    window.setTimeout(() => this.render(node), node.group ? 0 : 20);
  }

  private hide() {
    this.node = null;
    window.setTimeout(() => {
      if (this.node) return; // 期间又悬停 / 选中了别的节点
      this.remove();
    }, 0);
  }

  private remove() {
    if (!this.shown) return;
    for (const key of Object.keys(this.btns) as BtnKey[]) {
      try {
        this.btns[key]?.group.remove();
      } catch {
        /* 节点已被重绘移除 */
      }
    }
    for (const r of this.placeholders) {
      try {
        r.remove();
      } catch {
        /* 同上 */
      }
    }
    this.btns = {};
    this.placeholders = [];
    this.shown = false;
  }

  // ---------- 蓝本的出现规则 ----------
  private get maxLayer() {
    return Math.max(1, createBtnConfig.maxDepth - 1);
  }

  private shouldShowChild(node: any): boolean {
    const layout = this.mindMap.opt.layout;
    if (layout === TIMELINE && (node.layerIndex === 0 || node.layerIndex === 1)) return true;
    if (node.layerIndex === 1 && layout === FISHBONE) return true;
    return !node.nodeData?.children?.length && node.layerIndex < this.maxLayer;
  }

  private shouldShowNext(node: any): boolean {
    const layout = this.mindMap.opt.layout;
    if (layout === TIMELINE && node.layerIndex === 1) return !node.nodeData?.children?.length;
    if (node.layerIndex === 1 && layout === FISHBONE) {
      return !!node.getData?.("expand") && !node.nodeData?.children?.length;
    }
    return node.layerIndex > 0 || layout === VERTICAL_TIMELINE;
  }

  private shouldShowLeft(node: any): boolean {
    return this.mindMap.opt.layout === TIMELINE && node.layerIndex === 1;
  }

  /** 下方按钮的图标偏移：朝上的节点改到上方 */
  private nextIconPos(node: any, size: number): { x: number; y: number } {
    const layout = this.mindMap.opt.layout;
    const x =
      node.layerIndex === 0 && layout === VERTICAL_TIMELINE ? 33 - node.width : -node.width / 2 - size / 2;
    let above = node.layerIndex === 1 && (layout === TIMELINE || layout === FISHBONE) && node.dir === "top";
    if (layout === FISHBONE && node.layerIndex === 2 && node.parent?.dir === "top") above = true;
    return { x, y: above ? -node.height - size - 6 : 0 };
  }

  // ---------- 绘制 ----------
  private render(node: any) {
    if (!node?.group) return;
    if (this.node !== node) return; // 期间目标已换
    if (this.shown) {
      this.updatePos(node);
      return;
    }
    const { SVG, G, Rect } = this.mindMap.getSvgObjects();
    const size = this.mindMap.opt.expandBtnSize || 20;
    const want: Record<BtnKey, boolean> = {
      child: this.shouldShowChild(node),
      next: this.shouldShowNext(node),
      left: this.shouldShowLeft(node),
    };
    if (!want.child && !want.next && !want.left) return;

    // 透明占位：盖住按钮所在区域，避免鼠标移到缝隙时触发画布点击。
    // 必须先加（后加会盖在按钮上面把点击吃掉）。
    const cover = (w: number, h: number, x: number, y: number) => {
      const r = new Rect().size(w, h).x(x).y(y).fill({ color: "transparent" }).stroke("none");
      node.group.add(r);
      this.placeholders.push(r);
    };
    if (want.child) cover(size, node.height, node.width, 0);
    if (want.next) {
      if (node.dir === "top" && node.layerIndex === 1) cover(node.width, size, 0, -size);
      else cover(node.width, size, 0, node.height);
    }
    if (want.left) cover(size, node.height, -size, 0);

    const make = (key: BtnKey, tip: string, onClick: () => void) => {
      const group = new G();
      const rect = new Rect().size(size).x(0).y(-size / 2).fill({ color: "transparent" }).stroke("none");
      const iconNode = SVG(ICON_NORMAL).size(size, size);
      iconNode.x(0).y(-size / 2);
      group.add(rect).add(iconNode);
      group.css({ cursor: "pointer" });
      group.addClass("tw-mm-create-btn");
      group.attr("data-btn", key);
      group.on("mouseenter", (e: Event) => {
        e.stopPropagation();
        group.css({ cursor: "pointer" });
        iconNode.node.innerHTML = ICON_HOVER;
      });
      group.on("mouseleave", (e: Event) => {
        e.stopPropagation();
        iconNode.node.innerHTML = ICON_NORMAL;
      });
      group.on("click", (e: Event) => {
        e.stopPropagation();
        onClick();
      });
      group.on("dblclick", (e: Event) => e.stopPropagation());
      // 原生提示：直接写明是同级还是下级
      const title = document.createElementNS(SVG_NS, "title");
      title.textContent = tip;
      group.node.appendChild(title);
      node.group.add(group);
      this.btns[key] = { group, iconNode, rect };
    };

    if (want.child) make("child", "插入下级主题（Tab）", () => this.insertChild(node));
    if (want.next) make("next", "插入同级主题（Enter）", () => this.insertNext(node));
    if (want.left) make("left", "在另一侧插入同级主题", () => this.insertLeft(node));

    this.shown = true;
    this.updatePos(node);
  }

  private updatePos(node: any) {
    if (!this.shown || !node?.group) return;
    const size = this.mindMap.opt.expandBtnSize || 20;
    const place = (key: BtnKey, gx: number, gy: number, ix: number, iy: number) => {
      const b = this.btns[key];
      if (!b) return;
      // 库重绘后按钮可能被摘掉，补挂一次
      if (b.group.node.parentNode !== node.group.node) node.group.add(b.group);
      b.group.attr("transform", `translate(${gx}, ${gy})`);
      b.iconNode.x(ix).y(iy);
      b.rect.x(ix).y(iy);
    };
    place("child", node.width + 4, node.height / 2, 0, -size / 2);
    const np = this.nextIconPos(node, size);
    place("next", node.width, node.height + 4, np.x, np.y);
    place("left", -4, node.height / 2, -size, -size / 2);
  }

  /** 库重绘 / 数据变化后：补挂并重新定位 */
  private sync() {
    if (!this.shown || !this.node) return;
    if (!this.node.group) {
      this.remove();
      return;
    }
    this.updatePos(this.node);
  }

  // ---------- 插入（照蓝本语义）----------
  private exec(cmd: "INSERT_CHILD_NODE" | "INSERT_NODE", node: any) {
    if (!node) return;
    if (cmd === "INSERT_CHILD_NODE" && node.layerIndex >= this.maxLayer) {
      createBtnConfig.onLimit?.(`层级上限 ${createBtnConfig.maxDepth} 层，不能再插下级主题`);
      return;
    }
    if (cmd === "INSERT_NODE" && node.layerIndex === 0) return; // 根节点没有同级
    this.mindMap.execCommand(cmd, true, [node], { text: "" });
  }

  private insertChild(node: any) {
    const layout = this.mindMap.opt.layout;
    if (layout === TIMELINE) {
      if (node.layerIndex === 0) return this.exec("INSERT_CHILD_NODE", node);
      if (node.layerIndex === 1) return this.exec("INSERT_NODE", node);
    }
    if (layout === FISHBONE && node.layerIndex === 1) return this.exec("INSERT_NODE", node);
    return this.exec("INSERT_CHILD_NODE", node);
  }

  private insertNext(node: any) {
    const layout = this.mindMap.opt.layout;
    if ((layout === TIMELINE || layout === FISHBONE) && node.layerIndex === 1) {
      return this.exec("INSERT_CHILD_NODE", node);
    }
    if (node.layerIndex === 0) return this.exec("INSERT_CHILD_NODE", node);
    return this.exec("INSERT_NODE", node);
  }

  private insertLeft(node: any) {
    if (this.mindMap.opt.layout !== TIMELINE || node.layerIndex !== 1) return;
    const parent = node.parent;
    if (!parent?.children) return;
    const idx = parent.children.findIndex((c: any) => c.uid === node.uid);
    if (idx < 0) return;
    if (idx === 0) return this.exec("INSERT_CHILD_NODE", parent);
    return this.exec("INSERT_NODE", parent.children[idx - 1]);
  }
}
