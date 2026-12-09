// 测试专用：顶掉 `src/api/client`，让「脑图 → 层级」判定链路能在 Node 里跑，
// 且**一次真实网络请求都不发**。
//
// 为什么要顶而不是 mock fetch：判定链路唯一的外部依赖就是 `api.aiChat`，
// 连它一起换掉，测试就与 Tauri invoke、请求序列化、后端超时夹取全部解耦——
// 这条测试要守住的是「判定链路的调用次数与回填语义」，不是 HTTP 细节。
// HTTP 细节由 cargo 侧的 `ai::tests` 守。

export interface StubCall {
  messages: { role: string; content: string }[];
  model?: string;
  temperature?: number;
  timeoutMs?: number;
}

type Reply = (call: StubCall) => { content: string; finishReason?: string };

export const stub = {
  /** 真实发生的「模型调用」记录；判定链路的调用次数契约就靠数它 */
  calls: [] as StubCall[],
  /** 每个测试自己换 */
  reply: (() => ({ content: "" })) as Reply,
  /** 非 null 时 `aiChat` 抛这个错误（模拟 401 / 超时 / 上游 500） */
  error: null as string | null,
  reset(): void {
    this.calls.length = 0;
    this.reply = () => ({ content: "" });
    this.error = null;
  },
};

export const api = {
  aiChat: async (
    messages: StubCall["messages"],
    model?: string,
    temperature?: number,
    timeoutMs?: number,
  ): Promise<{
    content: string;
    usage: { prompt_tokens?: number; completion_tokens?: number };
    finishReason?: string;
  }> => {
    const call: StubCall = { messages, model, temperature, timeoutMs };
    stub.calls.push(call);
    if (stub.error) throw new Error(stub.error);
    const reply = stub.reply(call);
    return { content: reply.content, usage: {}, finishReason: reply.finishReason ?? "stop" };
  },
};
