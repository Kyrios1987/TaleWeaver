// 用户自带字体（全局，存 WebView2 用户数据目录的 IndexedDB，不随作品包走）
//
// 2026-12-07 用户拍板：去掉安装包内嵌字体，默认正文用系统宋体；
// 需要其它字体时由用户自己导入，导入后在所有作品里可用。
import { useEffect, useState } from "react";
import { setUserFontOptions, type FontOption } from "./theme";

const DB_NAME = "tw-user-fonts";
const STORE = "fonts";
const DB_VERSION = 1;
const MAX_SIZE = 60 * 1024 * 1024;
const EXTS = ["ttf", "otf", "woff", "woff2"];

export interface UserFontMeta {
  id: string;
  family: string;
  fileName: string;
  size: number;
  createdAt: number;
}

interface UserFontRecord extends UserFontMeta {
  blob: Blob;
}

let cache: UserFontMeta[] = [];
let loadPromise: Promise<UserFontMeta[]> | null = null;
const registered = new Map<string, FontFace>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("无法打开字体库"));
  });
}

function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error("字体库操作失败"));
        tx.oncomplete = () => db.close();
        tx.onerror = () => db.close();
      }),
  );
}

function metaOf(r: UserFontRecord): UserFontMeta {
  return { id: r.id, family: r.family, fileName: r.fileName, size: r.size, createdAt: r.createdAt };
}

function quoteFamily(family: string): string {
  return `"${family.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function toOption(meta: UserFontMeta): FontOption {
  return {
    id: meta.id,
    label: meta.family,
    family: `${quoteFamily(meta.family)}, "SimSun", "宋体", serif`,
    embedded: false,
  };
}

function syncOptions(): void {
  setUserFontOptions(cache.map(toOption));
  notify();
}

async function register(record: UserFontRecord): Promise<void> {
  if (registered.has(record.id)) return;
  const url = URL.createObjectURL(record.blob);
  const face = new FontFace(record.family, `url(${url})`);
  document.fonts.add(face);
  try {
    await face.load();
    registered.set(record.id, face);
  } catch (error) {
    document.fonts.delete(face);
    throw error;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 启动时把已保存的字体全部注册进当前窗口；多次调用只跑一次。 */
export function loadUserFonts(): Promise<UserFontMeta[]> {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const records = await run<UserFontRecord[]>("readonly", (s) => s.getAll());
      cache = records
        .map(metaOf)
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const record of records) {
        try {
          await register(record);
        } catch {
          // 单个字体损坏 / 不受支持时跳过，不影响其它字体和启动流程
        }
      }
      syncOptions();
      return cache;
    } catch {
      cache = [];
      syncOptions();
      return cache;
    }
  })();
  return loadPromise;
}

/** 导入一个字体文件；成功后自动设为可用并选中。 */
export async function importUserFont(file: File): Promise<UserFontMeta> {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (!EXTS.includes(ext)) throw new Error("只支持 ttf / otf / woff / woff2 字体文件");
  if (file.size > MAX_SIZE) throw new Error("字体文件不能超过 60MB");

  const family =
    file.name
      .replace(/\.(ttf|otf|woff|woff2)$/i, "")
      .replace(/[\\/:*?"<>|]/g, "")
      .trim()
      .slice(0, 40) || "我的字体";
  const meta: UserFontMeta = {
    id: `user:${crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`}`,
    family,
    fileName: file.name,
    size: file.size,
    createdAt: Date.now(),
  };
  const record: UserFontRecord = { ...meta, blob: file };
  await run("readwrite", (s) => s.put(record));
  await register(record);
  cache = [...cache.filter((f) => f.id !== meta.id), meta].sort((a, b) => a.createdAt - b.createdAt);
  syncOptions();
  return meta;
}

/** 删除一个用户字体；不影响作品数据，正在用它的小说会回退到系统宋体。 */
export async function removeUserFont(id: string): Promise<void> {
  await run("readwrite", (s) => s.delete(id));
  const face = registered.get(id);
  if (face) {
    document.fonts.delete(face);
    registered.delete(id);
  }
  cache = cache.filter((f) => f.id !== id);
  syncOptions();
}

/** 面板里用的轻量订阅：字体列表变化后重新渲染。 */
export function useUserFonts(): UserFontMeta[] {
  const [fonts, setFonts] = useState<UserFontMeta[]>(cache);
  useEffect(() => {
    const update = () => setFonts([...cache]);
    listeners.add(update);
    void loadUserFonts();
    return () => {
      listeners.delete(update);
    };
  }, []);
  return fonts;
}
