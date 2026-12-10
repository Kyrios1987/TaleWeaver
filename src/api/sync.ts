// 跨窗口数据同步（文档 02 第 7.9 节：任一窗口保存后发事件，其余窗口实时刷新）
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type ChangeScope =
  | "planning" // 角色 / 设定 / 大纲 / 灵感
  | "structure" // 卷 / 章增删改名、移动
  | "document" // 正文落盘（标记会跟着变）
  | "history" // 定稿 / 恢复版本
  | "projects"; // 书架列表（新建 / 删除 / 改信息）

export interface ChangeEvent {
  scope: ChangeScope;
  projectId: string;
  /** 发出方窗口标签：接收方据此忽略自己发的，避免回环刷新 */
  origin: string;
}

const TOPIC = "tw:data-changed";

export function notifyChange(scope: ChangeScope, projectId: string): void {
  void emit(TOPIC, { scope, projectId, origin: getCurrentWindow().label } satisfies ChangeEvent);
}

/** 订阅其它窗口的改动；返回取消订阅函数 */
export async function onDataChanged(handler: (e: ChangeEvent) => void): Promise<() => void> {
  const self = getCurrentWindow().label;
  return listen<ChangeEvent>(TOPIC, (ev) => {
    if (ev.payload.origin === self) return;
    handler(ev.payload);
  });
}

// ===== 码字统计（写作窗 → 码字悬浮窗）=====
// ===== 跳转（面板独立窗 → 写作窗：点「提及章节」回到那一章）=====

const JUMP_TOPIC = "tw:jump";

export interface JumpRequest {
  projectId: string;
  documentId: string;
}

export function requestJump(projectId: string, documentId: string): void {
  void emit(JUMP_TOPIC, { projectId, documentId } satisfies JumpRequest);
}

export async function onJump(handler: (r: JumpRequest) => void): Promise<() => void> {
  return listen<JumpRequest>(JUMP_TOPIC, (ev) => handler(ev.payload));
}

// ===== 独立面板 → 主窗：回到侧边栏 =====

const PANEL_TOPIC = "tw:panel-request";

export interface PanelRequest {
  projectId: string;
  tool: string;
}

export function requestPanel(projectId: string, tool: string): void {
  void emit(PANEL_TOPIC, { projectId, tool } satisfies PanelRequest);
}

export async function onPanelRequest(handler: (r: PanelRequest) => void): Promise<() => void> {
  return listen<PanelRequest>(PANEL_TOPIC, (ev) => handler(ev.payload));
}

// ===== 灵感落地（右栏 / 面板独立窗 → 写作窗执行，文档 02 §7.5）=====
// 落地要动编辑器或切章，只能在写作窗里做；面板可能开在另一个窗口，所以走跨窗口事件。

const LAND_TOPIC = "tw:land-inspiration";

export interface LandRequest {
  projectId: string;
  itemId: string;
  kind: string;
  /** 发出方窗口标签：写作窗据此忽略自己发出的（同窗右栏另有本地事件通道） */
  origin: string;
}

export function requestLand(req: Omit<LandRequest, "origin">): void {
  void emit(LAND_TOPIC, { ...req, origin: getCurrentWindow().label } satisfies LandRequest);
}

export async function onLandInspiration(handler: (r: LandRequest) => void): Promise<() => void> {
  const self = getCurrentWindow().label;
  return listen<LandRequest>(LAND_TOPIC, (ev) => {
    if (ev.payload.origin === self) return;
    handler(ev.payload);
  });
}

// ===== 正文 → AI 助手（1.8.5）=====
// 右键「发给 AI 助手」把选段投给面板。**不过滤 origin**：发送方和接收方可能同在
// 主窗（编辑器与右栏面板），过滤了同窗就收不到。AiPanel 自己按 projectId 判归属。

const ASK_TOPIC = "tw:ask-ai";

export interface AskAiRequest {
  projectId: string;
  /** 选中的原文；已由调用方 trim 并限长 */
  text: string;
  /** 出处标签（章节标题），面板拿来显示「来自《…》」 */
  source: string;
}

export function requestAskAi(req: AskAiRequest): void {
  void emit(ASK_TOPIC, req satisfies AskAiRequest);
}

export async function onAskAi(handler: (r: AskAiRequest) => void): Promise<() => void> {
  return listen<AskAiRequest>(ASK_TOPIC, (ev) => handler(ev.payload));
}
