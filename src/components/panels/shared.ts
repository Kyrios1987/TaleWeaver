// 面板共用：读正文拼 AI 上下文、小工具
import { api } from "../../api/client";
import { docNodes, normalizeRuns } from "../../document";
import type { Character, InspirationItem, Marker, Planning, Setting } from "../../types";

export function uid() {
  return crypto.randomUUID();
}

/**
 * 右键菜单「新建角色 / 新建设定 / 存入灵感箱」写 planning 的三件事（大纲 / 设定内容区共用）。
 * 1.4.0（设计 §2.4）：编辑区 / 富文本右键新建一律进「未分类」（categoryId 空值），名字截到 30 字。
 * id 可由调用方预生成传入（右键先建条目拿 id 再打 mark，供 refId 一步到位）。
 */
export function withNewCharacter(planning: Planning, name: string, id?: string): Planning {
  const c: Character = {
    id: id ?? uid(),
    name: name.slice(0, 30),
    categoryId: undefined,
    aliases: [],
  };
  return { ...planning, characters: [...(planning.characters ?? []), c] };
}

export function withNewSetting(planning: Planning, name: string, id?: string): Planning {
  const s: Setting = {
    id: id ?? uid(),
    name: name.slice(0, 30),
    categoryId: undefined,
    children: [],
  };
  return { ...planning, settings: [...(planning.settings ?? []), s] };
}

export function withInspiration(planning: Planning, text: string, anchorDocId?: string | null): Planning {
  const item: InspirationItem = {
    id: uid(),
    text,
    tags: [],
    anchor: anchorDocId ? { document_id: anchorDocId } : null,
    created_at: new Date().toISOString(),
  };
  return { ...planning, inspiration: [item, ...(planning.inspiration ?? [])] };
}

/**
 * 后端文档 → 纯文本。
 * 1.5.0 P0：走 normalizeRuns / docNodes 兜底，畸形稿（content 是字符串等）
 * 不再抛 TypeError 把整棵 React 树打挂。
 */
export function jsonToText(value: unknown): string {
  const lines: string[] = [];
  for (const block of docNodes(value)) {
    lines.push(normalizeRuns(block?.content).map((r) => r.text ?? "").join(""));
  }
  return lines.filter((l) => l.trim()).join("\n");
}

/** 读若干章正文并拼成 AI 上下文（提取类要读全书 / 某卷 / 某章，文档 01 第 5.4 节） */
export async function joinedText(projectId: string, docIds: string[], limit = 12000): Promise<string> {
  const parts: string[] = [];
  let total = 0;
  for (const id of docIds) {
    if (total >= limit) break;
    const text = await api
      .loadWork(projectId, id)
      .then((w) => jsonToText(w.document))
      .catch(() => "");
    if (!text.trim()) continue;
    const slice = text.slice(0, limit - total);
    parts.push(slice);
    total += slice.length;
  }
  return parts.join("\n\n");
}

/** AI 输出里的列表符号 / 编号前缀去掉 */
export const cleanNode = (t: string) => t.replace(/^[-•·*▪◦\d.、\s]+/, "").trim();

/** 面板通用属性 */
/**
 * 侧栏互换时的宽度记忆：两种布局各存一份（key 加 `:swap` 后缀），
 * 避免在一种布局下调好的宽度把另一种布局的也冲掉。
 */
export function widthKey(base: string, swap?: boolean): string {
  return swap ? `${base}:swap` : base;
}

export interface PanelCommonProps {
  planning: Planning;
  update: (next: Planning) => void;
  /** 全书标记索引（提及章节 / 章纲子节点用） */
  markers: Marker[];
  /** 独立窗形态：可切换表格模式、右上角不显示「独立窗」入口 */
  independent?: boolean;
  /** 右栏形态的「独立窗」文字按钮（title：在独立窗口中打开此面板） */
  onOpenWindow?: () => void;
  /** 提及章节 / 标记子节点点击跳转 */
  onJump?: (documentId: string) => void;
  /** 左右侧栏互换（右栏在左侧）：目录区在最外侧，拖宽方向要反过来 */
  swap?: boolean;
  /** 打开智能提取面板（右栏面板用；独立窗没有） */
  onExtract?: () => void;
}
