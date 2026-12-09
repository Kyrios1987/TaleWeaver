// 统一错误信息格式化
//
// 后端 ServiceError 是结构化对象 { code, message }，直接 String(e) 会得到 "[object Object]"。
// 这里统一提取可读文本，供所有 setError / toast / catch 分支使用。

interface ServiceError {
  code?: string;
  message?: string;
}

export function errText(e: unknown): string {
  if (e == null) return "未知错误";
  if (typeof e === "string") return e;
  if (typeof e === "object") {
    const s = e as ServiceError;
    if (typeof s.message === "string" && s.message) {
      // 带上错误码，便于定位（如 storage / not_found / conflict）
      return s.code ? `${s.message}（${s.code}）` : s.message;
    }
    try {
      return JSON.stringify(e);
    } catch {
      return String(e);
    }
  }
  return String(e);
}
