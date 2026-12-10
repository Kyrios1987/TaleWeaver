// 大纲导图视图：复用独立脑图窗的 simple-mind-map 渲染（右侧展开 / 缩放 / 拖拽 / ＋按钮）
//
// 与独立脑图窗的区别：这里的数据源是 planning.outline.trees，根节点跟随章名且不可改，
// 不跨章；节点上的伏笔 / 批注 / 状态用库自带 tag 显示，标记原始内容存在 data.marks 里回写树。
import { useEffect, useRef, useState } from "react";
import MindMap from "simple-mind-map";
import Drag from "simple-mind-map/src/plugins/Drag.js";
import Select from "simple-mind-map/src/plugins/Select.js";
import KeyboardNavigation from "simple-mind-map/src/plugins/KeyboardNavigation.js";
import CreateBtn, { createBtnConfig } from "../../mindmap/createBtn";
import { themeByKey } from "../../mindmap/themes";
import { cssColor } from "../../theme";
import { OUTLINE_MAX_DEPTH } from "../../outline";
import type { OutlineMark, OutlineTreeNode } from "../../types";

MindMap.usePlugin(Drag).usePlugin(Select).usePlugin(KeyboardNavigation).usePlugin(CreateBtn);

interface MindNode {
  data: {
    text?: string;
    uid?: string;
    marks?: OutlineMark[];
    tag?: { text: string; style?: Record<string, unknown> }[];
    [key: string]: unknown;
  };
  children?: MindNode[];
}

interface Props {
  nodes: OutlineTreeNode[];
  rootTitle: string;
  attachedCount: number;
  onChange: (nodes: OutlineTreeNode[]) => void;
  onNodeMenu: (x: number, y: number, nodeId: string) => void;
  onToast?: (msg: string) => void;
}

const ROOT_UID = "__outline_root__";
const plain = (s: unknown) => String(s ?? "").replace(/<[^>]*>/g, "");
const newId = () => (globalThis.crypto?.randomUUID?.() ?? `n${Date.now()}${Math.random().toString(36).slice(2)}`);

// 1.6.0 #10：tag 色收编进 :root（--tag-*）。simple-mind-map 走 SVG 属性，
// 需要字面色值，用 cssColor 现读变量（fallback 与原硬编码一致，观感不变）。
function markTag(m: OutlineMark): { text: string; style: Record<string, unknown> } {
  if (m.type === "foreshadow") {
    return {
      text: m.resolved ? "已回收" : "伏",
      style: {
        fill: m.resolved ? cssColor("--tag-foreshadow-done", "#6fae88") : cssColor("--tag-foreshadow", "#2f9e7a"),
        height: 18,
        fontSize: 11,
        radius: 3,
      },
    };
  }
  if (m.type === "comment") {
    return { text: "批", style: { fill: cssColor("--tag-comment", "#d98b4a"), height: 18, fontSize: 11, radius: 3 } };
  }
  return { text: "状", style: { fill: cssColor("--tag-status", "#9b72b0"), height: 18, fontSize: 11, radius: 3 } };
}

function treeToMind(nodes: OutlineTreeNode[], rootTitle: string, attachedCount: number): MindNode {
  const conv = (n: OutlineTreeNode, depth: number): MindNode => {
    const marks = Array.isArray(n.marks) ? n.marks : [];
    return {
      data: {
        uid: n.id || newId(),
        text: n.text || "空",
        marks,
        tag: marks.map(markTag),
      },
      children: depth < OUTLINE_MAX_DEPTH ? (n.children ?? []).map((c) => conv(c, depth + 1)) : [],
    };
  };
  const tags: { text: string; style: Record<string, unknown> }[] = [];
  if (attachedCount > 0) {
    tags.push({ text: `挂靠 ${attachedCount}`, style: { fill: cssColor("--tag-attach", "#8aa3bf"), height: 18, fontSize: 11, radius: 3 } });
  }
  return {
    data: { uid: ROOT_UID, text: rootTitle, marks: [], tag: tags },
    children: nodes.map((n) => conv(n, 1)),
  };
}

function mindToTree(data: MindNode): OutlineTreeNode[] {
  const conv = (n: MindNode, depth: number): OutlineTreeNode => {
    const raw = plain(n.data?.text);
    const marks = Array.isArray(n.data?.marks)
      ? n.data.marks.filter((m) => m && ["foreshadow", "comment", "status"].includes(m.type))
      : [];
    return {
      id: typeof n.data?.uid === "string" && n.data.uid && n.data.uid !== ROOT_UID ? n.data.uid : newId(),
      text: raw === "空" ? "" : raw,
      marks,
      children: depth < OUTLINE_MAX_DEPTH ? (n.children ?? []).map((c) => conv(c, depth + 1)) : [],
    };
  };
  return (data.children ?? []).map((n) => conv(n, 1));
}

/**
 * 比较用签名：只取 id / text / marks / 子树结构，且把 undefined 与 [] 归一。
 * 直接用 JSON.stringify 比较会因「省略字段 vs 空数组」的序列化差异永远判不相等，
 * 导致 setData → data_change → setData 回环（独立窗导图闪烁的另一半根因）。
 */
function treeSignature(nodes: OutlineTreeNode[]): string {
  return JSON.stringify(
    nodes.map((n) => [
      n.id,
      n.text,
      (n.marks ?? []).map((m) => [m.type, m.text ?? "", m.resolved ?? false, m.recoveredText ?? "", m.recoveredAt ?? ""]),
      treeSignature(n.children ?? []),
    ]),
  );
}

export default function OutlineGraph({ nodes, rootTitle, attachedCount, onChange, onNodeMenu, onToast }: Props) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const mindRef = useRef<any>(null);
  const nodesRef = useRef(nodes);
  const titleRef = useRef(rootTitle);
  const attachedRef = useRef(attachedCount);
  const changeRef = useRef(onChange);
  const menuRef = useRef(onNodeMenu);
  const toastRef = useRef(onToast);
  const [scale, setScale] = useState(100);

  nodesRef.current = nodes;
  titleRef.current = rootTitle;
  attachedRef.current = attachedCount;
  changeRef.current = onChange;
  menuRef.current = onNodeMenu;
  toastRef.current = onToast;

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    createBtnConfig.maxDepth = OUTLINE_MAX_DEPTH + 1;
    createBtnConfig.onLimit = (msg) => toastRef.current?.(msg);
    const theme = themeByKey("default");
    const mind = new MindMap({
      el,
      data: treeToMind(nodesRef.current, titleRef.current, attachedRef.current),
      layout: "logicalStructure",
      theme: "default",
      themeConfig: { ...theme.config, backgroundColor: cssColor("--bg-editor", "#fbf9f4") },
      fit: true,
      isShowCreateChildBtnIcon: false,
      customCheckEnableShortcut: (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        if (!target) return false;
        if (target === document.body) return true;
        if (target.closest?.(".smm-richtext-node-edit-wrap, .smm-node-edit-wrap")) {
          return e.key === "Enter" || e.key === "Tab";
        }
        return false;
      },
      beforeShortcutRun: (key: string, activeList: any[]) => {
        const editing = mind.renderer?.textEdit?.getCurrentEditNode?.();
        const node = editing ?? activeList?.[0];
        if (!node) return false;
        if (key === "Tab" && node.layerIndex >= OUTLINE_MAX_DEPTH) {
          toastRef.current?.(`层级上限 ${OUTLINE_MAX_DEPTH + 1} 层，不能再插下级主题`);
          return true;
        }
        if (key === "Enter" && node.layerIndex === 0) return true;
        return false;
      },
    });
    mindRef.current = mind;

    const onDataChange = () => {
      const data = mind.getData() as MindNode;
      const next = mindToTree(data);
      if (treeSignature(next) !== treeSignature(nodesRef.current)) changeRef.current(next);
    };
    const onScale = (s: number) => setScale(Math.round(s * 100));
    const onContext = (e: MouseEvent, node: any) => {
      e.preventDefault();
      menuRef.current(e.clientX, e.clientY, node?.isRoot ? ROOT_UID : (node?.getData?.("uid") ?? ""));
    };
    const onDblClick = (node: any) => {
      if (node?.isRoot) mind.renderer?.textEdit?.hideEditTextBox?.();
    };
    mind.on("data_change", onDataChange);
    mind.on("scale", onScale);
    mind.on("node_contextmenu", onContext);
    mind.on("node_dblclick", onDblClick);

    // 独立窗随时可以拉大拉小，但 simple-mind-map 只在初始化时量一次容器：内部 svg 尺寸和
    // 拖拽/缩放的边界都按当时的盒子算。窗口拉大后画布仍停在原来那一小块，拖不过去
    // （用户 2026-12-11 反馈「只有左上区域可用，超出就被截断」）。
    // ResizeObserver 把新尺寸喂回去，再 fit 一次，把小窗时跑到视口外的节点拉回来。
    const ro = new ResizeObserver(() => {
      (mind as { resize?: () => void }).resize?.();
      mind.view?.fit();
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      mind.off("data_change", onDataChange);
      mind.off("scale", onScale);
      mind.off("node_contextmenu", onContext);
      mind.off("node_dblclick", onDblClick);
      mind.destroy();
      mindRef.current = null;
    };
  }, []);

  // 文本模式改字、左栏切章、右键标记等外部改动 → 刷新导图；内容相同则不动，避免回环。
  // 比较用 treeSignature（归一 undefined/[]），不能直接 JSON.stringify 整个对象（见其注释）。
  useEffect(() => {
    const mind = mindRef.current;
    if (!mind) return;
    const data = mind.getData() as MindNode;
    const next = treeToMind(nodes, rootTitle, attachedCount);
    if (treeSignature(mindToTree(data)) !== treeSignature(nodes)) mind.setData(next);
    else if (plain(data?.data?.text) !== rootTitle) mind.setData(next);
    else if (JSON.stringify(data?.data?.tag ?? []) !== JSON.stringify(next.data.tag ?? [])) mind.setData(next);
  }, [nodes, rootTitle, attachedCount]);

  return (
    <div className="os-mm-wrap">
      <div className="os-mm" ref={boxRef} />
      <div className="os-mm-tools">
        <button title="适应窗口" onClick={() => mindRef.current?.view?.fit()}>⤢</button>
        <button title="缩小" onClick={() => mindRef.current?.view?.narrow()}>－</button>
        <span>{scale}%</span>
        <button title="放大" onClick={() => mindRef.current?.view?.enlarge()}>＋</button>
      </div>
    </div>
  );
}
