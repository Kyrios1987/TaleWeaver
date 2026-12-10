// AI 接入：OpenAI 兼容 API（默认 DeepSeek 的接口地址），唯一联网功能
// 配置持久化到 数据目录/ai.json；API Key 由用户自己填，出厂为空（开发机上可由环境变量注入，仅 debug）
use std::collections::HashSet;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Serialize, Deserialize)]
pub struct AiConfig {
    pub provider: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    #[serde(default)]
    pub thinking_model: Option<String>,
    /// OpenAI 系思考强度：low / medium / high（文档 01 第 5.2 节，按平台原生标准暴露）
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    /// Gemini 系思考 token 预算（thinkingBudget）
    #[serde(default)]
    pub thinking_budget: Option<i64>,
    #[serde(default)]
    pub price_per_token: Option<f64>,
    #[serde(default)]
    pub balance: Option<f64>,
    /// 本地累计的 token 消耗（文档 01 第 5.3 节）
    #[serde(default)]
    pub tokens_prompt: i64,
    #[serde(default)]
    pub tokens_completion: i64,
    /// 1.8.4：写前上下文包的字符预算。`None` = 用 `ai_context::Options::default()` 的 8000。
    /// 落在这里而不是别处，是因为它随「AI 接入」一起走 ai.json，换机器时跟着配置一起搬。
    #[serde(default)]
    pub context_budget: Option<i64>,
}

impl Default for AiConfig {
    fn default() -> Self {
        // 1.6.0 #2：出厂**全空配置**——新装软件不预置任何「已配置好」的模型，
        // 用户在「设置 → AI 接入」从 0 添加。旧用户已有 ai.json 照常读取，不受影响。
        // 出厂也不带任何 API Key（2026-12-08 用户要求）；开发机上可由环境变量注入（仅 debug 构建）。
        Self {
            provider: String::new(),
            base_url: String::new(),
            api_key: String::new(),
            model: String::new(),
            thinking_model: None,
            reasoning_effort: None,
            thinking_budget: None,
            price_per_token: None,
            balance: None,
            tokens_prompt: 0,
            tokens_completion: 0,
            context_budget: None,
        }
    }
}

/// 思考能力的调节方式（文档 01 第 5.2 节）：按各家平台原生标准暴露，不支持的模型不显示该项。
///
/// - `effort`：OpenAI 系 `reasoning_effort`（low / medium / high）
/// - `budget`：Gemini 系 `thinkingBudget`（思考 token 预算）
/// - `model`：DeepSeek / Kimi 靠「推理模型 / 快速模型」切换
/// - `none`：该平台没有统一标准，不显示
pub fn thinking_kind(base_url: &str, model: &str) -> &'static str {
    // 1.6.0 #2：空接口地址（出厂全空配置）直接判为无思考标准
    if base_url.trim().is_empty() {
        return "none";
    }
    let host = base_url.to_ascii_lowercase();
    let name = model.to_ascii_lowercase();
    if host.contains("generativelanguage") || host.contains("googleapis") || name.contains("gemini") {
        "budget"
    } else if host.contains("deepseek") || name.contains("deepseek") {
        "model"
    } else if host.contains("moonshot") || name.contains("kimi") || name.starts_with("k2") {
        "model"
    } else if host.contains("openai")
        || name.starts_with("gpt-")
        || name.starts_with("o1")
        || name.starts_with("o3")
        || name.starts_with("o4")
    {
        "effort"
    } else {
        "none"
    }
}

/// 只有 DeepSeek 提供官方余额查询接口（`GET /user/balance`）；其余平台手动维护余额。
fn supports_balance_query(base_url: &str) -> bool {
    base_url.to_ascii_lowercase().contains("deepseek")
}

/// 读响应体，并把「看不出原因」的解码错误翻译成人能照着做的提示。
///
/// reqwest 在两种情况下都会抛 `error decoding response body`：
/// ① 上游按 chunked 推流后连接被中途掐断（长回答 + 代理/服务端超时，最常见）；
/// ② 响应体被压缩或不是 UTF-8，而客户端没编解码能力。
/// 直接把它甩给用户，界面上就只剩一句英文——所以这里补一句「怎么办」。
fn read_body(resp: reqwest::blocking::Response) -> Result<String, String> {
    resp.text().map_err(|e| {
        format!(
            "读取响应失败：{e}（多半是回答过长、连接被中途关闭；缩短送检范围或提高超时后重试）"
        )
    })
}

/// 流式对话往外推的一帧。`main.rs` 只负责把它转成 Tauri 事件。
pub enum StreamEvent {
    Delta { id: String, text: String },
    Done { id: String, finish_reason: String, usage: Value, cancelled: bool },
    Failed { id: String, message: String },
}

impl StreamEvent {
    pub fn payload(self) -> Value {
        match self {
            StreamEvent::Delta { id, text } => json!({ "id": id, "kind": "delta", "text": text }),
            StreamEvent::Done { id, finish_reason, usage, cancelled } => json!({
                "id": id,
                "kind": "done",
                "finishReason": finish_reason,
                "usage": usage,
                "cancelled": cancelled,
            }),
            StreamEvent::Failed { id, message } => {
                json!({ "id": id, "kind": "failed", "message": message })
            }
        }
    }
}

/// 流式请求的中断登记表：id 一旦登记，读取循环下一行就收尾返回。
///
/// 用全局静态而不是 Service 字段：`ai_chat_cancel` 命令和跑流的那个线程
/// 分属两边，把状态藏在 Service 里反而要绕着传一圈。id 由前端每次请求现生成
/// （`crypto.randomUUID()`），登记表本身不会无限长——流结束时 `clear_cancel` 会摘掉。
static STREAM_CANCELS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn cancels() -> &'static Mutex<HashSet<String>> {
    STREAM_CANCELS.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn cancel_stream(id: &str) {
    cancels().lock().unwrap().insert(id.to_owned());
}

pub fn clear_cancel(id: &str) {
    cancels().lock().unwrap().remove(id);
}

fn is_cancelled(id: &str) -> bool {
    cancels().lock().unwrap().contains(id)
}

pub struct AiService {
    path: PathBuf,
    config: std::sync::RwLock<AiConfig>,
    client: reqwest::blocking::Client,
}

/// 写 ai.json 的唯一原语：先建目录，再整份覆盖。
///
/// 抽出来是为了让「启动时按环境变量注入 Key」和「设置页保存配置」走同一条写盘路径。
/// 以前这两处各写了一遍，`persist()` 改成返回 Result 之后，启动那条还在用 `let _ =` 吞错（2.0.1 修）。
fn write_config(path: &Path, cfg: &AiConfig) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let body = serde_json::to_string_pretty(cfg).unwrap_or_default();
    std::fs::write(path, body)
}

impl AiService {
    pub fn new(data_dir: &Path, env_key: Option<String>) -> Self {
        // 配置目录可能还不存在（首次运行，或用户清过作品库）。**必须在这里建**：
        // 之前只有「环境变量注入 Key」那一条分支建目录，正常启动不建，
        // 于是首次保存配置时 persist() 写盘失败、错误又被 `let _ =` 吞掉，
        // 对外表现就是「设置里点了保存、重启后 AI 全部变回未配置」。
        let _ = std::fs::create_dir_all(data_dir);
        let path = data_dir.join("ai.json");
        // 27. 读配置：**文件在但读不懂时，绝不能静默当成「未配置」**。
        //
        // 老写法是 `.ok().and_then(from_str().ok()).unwrap_or_default()` —— 解析失败一律
        // 退回默认值，等于把用户的接口地址 / 模型 / Key 全部丢掉，而界面只说「未接入 API」，
        // 用户没有任何线索。两个真实触发路径：
        //  · 用记事本编辑过 ai.json：Windows 记事本会写 UTF-8 BOM，serde_json 不认 BOM；
        //  · 旧版本留下半截文件（那时写盘是裸 fs::write，断电/崩溃即可截断）。
        // 现在：先吃掉 BOM；真读不懂就把原文另存 ai.json.broken 再按默认启动，至少可恢复。
        let mut config: AiConfig = match std::fs::read_to_string(&path) {
            Err(_) => AiConfig::default(),
            Ok(text) => {
                let text = text.trim_start_matches('\u{feff}').trim_start().to_owned();
                match serde_json::from_str::<AiConfig>(&text) {
                    Ok(cfg) => cfg,
                    Err(e) => {
                        let broken = path.with_extension("json.broken");
                        let saved = std::fs::write(&broken, &text).is_ok();
                        eprintln!(
                            "[ai] ai.json 解析失败（{e}）；本次按「未配置」启动，原文{}",
                            if saved { format!("已另存为 {}", broken.display()) } else { "另存也失败了".into() }
                        );
                        AiConfig::default()
                    }
                }
            }
        };
        if let Some(key) = env_key {
            let key = key.trim().to_owned();
            if !key.is_empty() && config.api_key.is_empty() {
                config.api_key = key;
                // 2.0.1：这里以前是**和 persist() 重复的**一份 `let _ = fs::write(...)`，
                // 写盘失败被吞掉——正是下面 persist() 注释里批评的那个「假保存」。
                // 改成复用同一个写盘原语。启动阶段没有人能接收错误（new 返回 Self），
                // 所以最低限度落到 stderr，别让「这次能用、重启就丢」彻底无声。
                if let Err(e) = write_config(&path, &config) {
                    eprintln!("[ai] 环境变量注入的 API Key 写盘失败：{e}（本次运行可用，重启后会丢）");
                }
            }
        }
        Self { path, config: std::sync::RwLock::new(config), client: reqwest::blocking::Client::new() }
    }

    /// 写盘，并**把失败交回调用方**。
    ///
    /// 之前这里是 `let _ = std::fs::write(...)`：目录不存在 / 磁盘只读 / 权限不足时
    /// 全部静默成功，UI 照常显示「已保存」，磁盘上却什么都没变，重启即丢。
    /// 这种「假保存」比报错难查一个数量级，所以改成返回 Result，由 set_config 转成用户能看见的错误。
    fn persist(&self, cfg: &AiConfig) -> std::io::Result<()> {
        write_config(&self.path, cfg)
    }

    pub fn get_config(&self) -> Value {
        let cfg = self.config.read().unwrap();
        let total = cfg.tokens_prompt + cfg.tokens_completion;
        json!({
            "provider": cfg.provider,
            "baseUrl": cfg.base_url,
            "hasKey": !cfg.api_key.is_empty(),
            "model": cfg.model,
            "thinkingModel": cfg.thinking_model,
            "reasoningEffort": cfg.reasoning_effort,
            "thinkingBudget": cfg.thinking_budget,
            "thinkingKind": thinking_kind(&cfg.base_url, &cfg.model),
            "pricePerToken": cfg.price_per_token,
            "balance": cfg.balance,
            "balanceQuery": supports_balance_query(&cfg.base_url),
            "usage": { "prompt": cfg.tokens_prompt, "completion": cfg.tokens_completion, "total": total },
            // 费用按用户填写的单价本地折算；没填单价就只给 token 量
            "cost": cfg.price_per_token.map(|price| price * total as f64),
            // 1.8.4：上下文包预算。null = 还没设过，前端显示默认值
            "contextBudget": cfg.context_budget,
            "contextBudgetDefault": crate::ai_context::Options::default().budget_chars,
        })
    }

    /// 写前上下文包该用多大预算（1.8.4）。设置页那次 PUT 走 `set_config`，这里只读。
    pub fn context_options(&self) -> crate::ai_context::Options {
        crate::ai_context::Options::from_budget(self.config.read().unwrap().context_budget)
    }

    pub fn set_config(&self, body: &Value) -> Result<Value, String> {
        let mut cfg = self.config.write().unwrap();
        if let Some(v) = body["provider"].as_str() { cfg.provider = v.to_owned(); }
        if let Some(v) = body["baseUrl"].as_str() {
            // 1.6.0 #2：允许写空串——删光模型后要把后端配置一并清空
            cfg.base_url = v.trim().to_owned();
        }
        if let Some(v) = body["apiKey"].as_str() { cfg.api_key = v.to_owned(); }
        if let Some(v) = body["model"].as_str() { cfg.model = v.to_owned(); }
        // 以下几项允许显式传 null 清空（用户不填就不显示）
        if let Some(v) = body.get("thinkingModel") { cfg.thinking_model = v.as_str().map(str::to_owned); }
        if let Some(v) = body.get("reasoningEffort") { cfg.reasoning_effort = v.as_str().map(str::to_owned); }
        if let Some(v) = body.get("thinkingBudget") { cfg.thinking_budget = v.as_i64(); }
        if let Some(v) = body.get("pricePerToken") { cfg.price_per_token = v.as_f64(); }
        if let Some(v) = body.get("balance") { cfg.balance = v.as_f64(); }
        // 1.8.4：上下文预算。接受 null 表示「回到默认」，数字则夹到 [2000, 120000]
        if let Some(v) = body.get("contextBudget") {
            cfg.context_budget = v.as_i64().map(|chars| chars.clamp(2000, 120_000));
        }
        if body["resetUsage"].as_bool() == Some(true) {
            cfg.tokens_prompt = 0;
            cfg.tokens_completion = 0;
        }
        let written = self.persist(&cfg);
        drop(cfg);
        written.map_err(|e| format!("AI 配置保存失败：{e}"))?;
        Ok(self.get_config())
    }

    /// 拉取当前接口下可用的模型列表（OpenAI 兼容 `GET /models`），供用户手动选择。
    pub fn models(&self) -> Result<Value, String> {
        let (api_key, base_url) = {
            let cfg = self.config.read().unwrap();
            (cfg.api_key.clone(), cfg.base_url.clone())
        };
        if api_key.is_empty() {
            return Err("尚未接入 API，请先填写 API Key".into());
        }
        if base_url.trim().is_empty() {
            return Err("尚未配置模型，请到 设置 → AI 接入 添加模型".into());
        }
        let url = format!("{}/models", base_url.trim_end_matches('/'));
        let resp = self.client.get(&url).bearer_auth(&api_key).send().map_err(|e| format!("请求失败：{e}"))?;
        let status = resp.status();
        let text = read_body(resp)?;
        if !status.is_success() {
            return Err(format!("接口返回错误（{status}）：{}", truncate(&text, 300)));
        }
        let parsed: Value = serde_json::from_str(&text).map_err(|e| format!("响应解析失败：{e}"))?;
        let mut models: Vec<String> = parsed["data"]
            .as_array()
            .map(|rows| rows.iter().filter_map(|row| row["id"].as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        models.sort();
        models.dedup();
        Ok(json!({ "models": models }))
    }

    /// 查询余额：仅在平台提供官方余额接口时可用（目前只有 DeepSeek）。
    pub fn balance(&self) -> Result<Value, String> {
        let (api_key, base_url) = {
            let cfg = self.config.read().unwrap();
            (cfg.api_key.clone(), cfg.base_url.clone())
        };
        if api_key.is_empty() {
            return Err("尚未接入 API，请先填写 API Key".into());
        }
        if !supports_balance_query(&base_url) {
            return Err("当前接口没有官方余额查询，请在下方手动填写余额".into());
        }
        let url = format!("{}/user/balance", base_url.trim_end_matches('/'));
        let resp = self.client.get(&url).bearer_auth(&api_key).send().map_err(|e| format!("请求失败：{e}"))?;
        let status = resp.status();
        let text = read_body(resp)?;
        if !status.is_success() {
            return Err(format!("接口返回错误（{status}）：{}", truncate(&text, 300)));
        }
        let parsed: Value = serde_json::from_str(&text).map_err(|e| format!("响应解析失败：{e}"))?;
        let info = &parsed["balance_infos"][0];
        // DeepSeek 的金额是字符串（"110.00"）
        let amount = info["total_balance"]
            .as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .or_else(|| info["total_balance"].as_f64())
            .ok_or_else(|| "接口没有返回余额数字".to_string())?;
        let currency = info["currency"].as_str().unwrap_or("").to_owned();
        {
            let mut cfg = self.config.write().unwrap();
            cfg.balance = Some(amount);
            // 余额只是缓存：写不进盘不该让「查询余额」失败，数字已经拿到了。
            let _ = self.persist(&cfg);
        }
        Ok(json!({ "balance": amount, "currency": currency }))
    }

    /// 1.6.0 #3：测试连接——对传入的 baseUrl/model 发一次最小 chat 请求（max_tokens=1）。
    /// apiKey 为空时用后端已保存的 Key（一级列表对已存条目直接测）。
    /// 只做连通性探测，不写盘、不累计 token 消耗。
    pub fn test_connection(&self, body: &Value) -> Result<Value, String> {
        let stored_key = self.config.read().unwrap().api_key.clone();
        let base_url = body["baseUrl"].as_str().unwrap_or("").trim().to_owned();
        let model = body["model"].as_str().unwrap_or("").trim().to_owned();
        let key = body["apiKey"]
            .as_str()
            .map(str::trim)
            .filter(|k| !k.is_empty())
            .map(str::to_owned)
            .unwrap_or(stored_key);
        if base_url.is_empty() {
            return Err("请先填写接口地址".into());
        }
        if model.is_empty() {
            return Err("请先填写模型名".into());
        }
        if key.is_empty() {
            return Err("请先填写 API Key".into());
        }
        let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
        let payload = json!({
            "model": model,
            "messages": [{ "role": "user", "content": "ping" }],
            "max_tokens": 1,
        });
        let resp = self
            .client
            .post(&url)
            .bearer_auth(&key)
            .json(&payload)
            .timeout(std::time::Duration::from_secs(20))
            .send()
            .map_err(|e| format!("请求失败：{e}"))?;
        let status = resp.status();
        let text = read_body(resp)?;
        if !status.is_success() {
            return Err(format!("API 返回错误（{status}）：{}", truncate(&text, 300)));
        }
        // 有的中转站返回 200 但内容是错误 JSON；只要不是合法 chat 响应也算失败
        let parsed: Value = serde_json::from_str(&text).map_err(|e| format!("响应解析失败：{e}"))?;
        if parsed["choices"].as_array().is_none() {
            let msg = parsed["error"]["message"].as_str().unwrap_or("");
            return Err(if msg.is_empty() {
                "接口返回了非对话响应，请检查接口地址与模型名".to_string()
            } else {
                format!("接口返回错误：{}", truncate(msg, 300))
            });
        }
        Ok(json!({ "ok": true }))
    }

    pub fn chat(&self, body: &Value) -> Result<Value, String> {
        let (api_key, base_url, model, effort, budget) = {
            let cfg = self.config.read().unwrap();
            (
                cfg.api_key.clone(),
                cfg.base_url.clone(),
                cfg.model.clone(),
                cfg.reasoning_effort.clone(),
                cfg.thinking_budget,
            )
        };
        // 1.6.0 #2：出厂全空配置——先分辨「没配模型」和「没填 Key」
        if base_url.trim().is_empty() || model.trim().is_empty() {
            return Err("尚未配置模型，请到 设置 → AI 接入 添加模型".into());
        }
        if api_key.is_empty() {
            return Err("尚未接入 API，请在设置里填写 API Key".into());
        }
        let messages = body["messages"].clone();
        if messages.is_null() || messages.as_array().is_none_or(Vec::is_empty) {
            return Err("缺少对话内容".into());
        }
        let model = body["model"].as_str().unwrap_or(&model).to_owned();
        let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
        let mut payload = json!({
            "model": model,
            "messages": messages,
            "temperature": body["temperature"].as_f64().unwrap_or(0.7),
        });
        // 思考能力：只在用户显式设置过时才附带，避免给不支持的接口塞未知字段
        match thinking_kind(&base_url, &model) {
            "effort" => {
                if let Some(value) = effort.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                    payload["reasoning_effort"] = json!(value);
                }
            }
            "budget" => {
                if let Some(value) = budget {
                    // Gemini 的 OpenAI 兼容接口：思考配置走 google.thinking_config
                    payload["google"] = json!({ "thinking_config": { "thinking_budget": value } });
                }
            }
            _ => {}
        }
        // 1.8.0：可选超时。只在本分支显式传 timeoutMs 时生效，缺省 = 不设超时，
        // 保证既有入口（提取章纲 / 校对 / 生成正文，可能确实需要 >120s）行为 100% 不变。
        // 脑图转换每次分支调用传 45000，让「用户点了中断」最迟 45s 内不再有写入
        // —— Tauri invoke 没有 AbortSignal，在途 HTTP 只能靠这一侧超时释放线程。
        let timeout = body["timeoutMs"]
            .as_u64()
            .map(|ms| ms.clamp(5_000, 180_000));
        let mut req = self.client.post(&url).bearer_auth(&api_key).json(&payload);
        if let Some(ms) = timeout {
            req = req.timeout(std::time::Duration::from_millis(ms));
        }
        let resp = req.send().map_err(|e| {
            // 超时单独给一句可读文案：reqwest 原生的 "operation timed out" 用户看不懂，
            // 而且转换页要把「这个分支超时了」和其它失败区分开
            if e.is_timeout() {
                format!(
                    "请求超时（{} 秒），该分支已跳过",
                    timeout.unwrap_or(0) / 1000
                )
            } else {
                format!("请求失败：{e}")
            }
        })?;
        let status = resp.status();
        let text = read_body(resp)?;
        if !status.is_success() {
            return Err(format!("API 返回错误（{status}）：{}", truncate(&text, 300)));
        }
        let parsed: Value = serde_json::from_str(&text).map_err(|e| format!("响应解析失败：{e}"))?;
        let content = parsed["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        // 本地累计 token 消耗（文档 01 第 5.3 节）
        let usage = parsed["usage"].clone();
        let prompt_tokens = usage["prompt_tokens"].as_i64().unwrap_or(0);
        let completion_tokens = usage["completion_tokens"].as_i64().unwrap_or(0);
        if prompt_tokens > 0 || completion_tokens > 0 {
            let mut cfg = self.config.write().unwrap();
            cfg.tokens_prompt += prompt_tokens;
            cfg.tokens_completion += completion_tokens;
            // 同理：token 计数是统计缓存，落不了盘也不能把已经拿到的正文丢掉。
            let _ = self.persist(&cfg);
        }
        // 1.8.1：把 finish_reason 一并透给前端。推理模型的「思考」与「回答」共享同一份
        // 输出预算（不设 max_tokens 时由服务端给默认值），分支节点一多就会在行中间被截断。
        // 被截断的答案不该和「模型答非所问」共用一个错误文案——那会让用户以为模型不行，
        // 实际是输出上限不够。这里只负责如实上报，怎么解释由 ai.ts 决定。
        let finish_reason = parsed["choices"][0]["finish_reason"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        Ok(json!({ "content": content, "usage": usage, "finishReason": finish_reason }))
    }

    /// 1.8.4：流式对话（SSE 增量）。
    ///
    /// 为什么不给 reqwest 加 `stream` feature：`Cargo.toml` 里 reqwest 声明的是
    /// `default-features = false, features = ["json","rustls-tls","blocking"]`，
    /// 加 feature 就是动依赖面，而本项目对「不升级依赖」有明确约定（feature 也算）。
    /// 好在 blocking 的 `Response` 本身实现 `io::Read`，SSE 又只是「一行一条 data:」的
    /// 纯文本协议，于是这里单线程阻塞读 + 手解析：每凑出一段增量就回调一次，
    /// 由 `main.rs` 转成 Tauri 事件推给前端。
    ///
    /// 配置装配刻意跟 `chat()` 写成两份而不是抽公共函数：`chat()` 是脑图转换、
    /// 章纲提取、校对面板共用的老链路，1.8.4 不动它的任何一行。
    pub fn chat_stream<F>(&self, id: &str, body: &Value, mut emit: F) -> Result<(), String>
    where
        F: FnMut(StreamEvent),
    {
        let (api_key, base_url, model, effort, budget) = {
            let cfg = self.config.read().unwrap();
            (
                cfg.api_key.clone(),
                cfg.base_url.clone(),
                cfg.model.clone(),
                cfg.reasoning_effort.clone(),
                cfg.thinking_budget,
            )
        };
        if base_url.trim().is_empty() || model.trim().is_empty() {
            return Err("尚未配置模型，请到 设置 → AI 接入 添加模型".into());
        }
        if api_key.is_empty() {
            return Err("尚未接入 API，请在设置里填写 API Key".into());
        }
        let messages = body["messages"].clone();
        if messages.is_null() || messages.as_array().is_none_or(Vec::is_empty) {
            return Err("缺少对话内容".into());
        }
        let model = body["model"].as_str().unwrap_or(&model).to_owned();
        let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
        let mut payload = json!({
            "model": model,
            "messages": messages,
            "temperature": body["temperature"].as_f64().unwrap_or(0.7),
            "stream": true,
            // 要 usage 就必须显式索要：OpenAI 兼容实现里流式默认不返回用量
            "stream_options": { "include_usage": true },
        });
        match thinking_kind(&base_url, &model) {
            "effort" => {
                if let Some(value) = effort.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                    payload["reasoning_effort"] = json!(value);
                }
            }
            "budget" => {
                if let Some(value) = budget {
                    payload["google"] = json!({ "thinking_config": { "thinking_budget": value } });
                }
            }
            _ => {}
        }
        let timeout = body["timeoutMs"]
            .as_u64()
            .map(|ms| ms.clamp(5_000, 180_000));
        let mut req = self.client.post(&url).bearer_auth(&api_key).json(&payload);
        if let Some(ms) = timeout {
            req = req.timeout(std::time::Duration::from_millis(ms));
        }
        let resp = req.send().map_err(|e| {
            if e.is_timeout() {
                format!("请求超时（{} 秒）", timeout.unwrap_or(0) / 1000)
            } else {
                format!("请求失败：{e}")
            }
        })?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().unwrap_or_default();
            return Err(format!("API 返回错误（{status}）：{}", truncate(&text, 300)));
        }

        let mut reader = BufReader::new(resp);
        let mut line = String::new();
        let mut content = String::new();
        let mut finish_reason = String::new();
        let mut usage = Value::Null;
        let mut cancelled = false;
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) => {
                    // 读到一半断了：已经推给用户的字收不回来，按「已收到的内容」收尾，
                    // 只有一个字都没收到才当成失败上报。
                    if content.is_empty() {
                        return Err(format!("读取流失败：{e}"));
                    }
                    break;
                }
            }
            // 中断检查放在每一行前面：blocking 读没有 AbortSignal，
            // 这是唯一能在流中途停下的位置（也是「停止」按钮的实际生效粒度）。
            if is_cancelled(id) {
                cancelled = true;
                break;
            }
            let Some(rest) = line.trim_end().strip_prefix("data:") else { continue };
            let data = rest.trim();
            if data.is_empty() {
                continue;
            }
            if data == "[DONE]" {
                break;
            }
            let Ok(chunk) = serde_json::from_str::<Value>(data) else { continue };
            if let Some(msg) = chunk["error"]["message"].as_str() {
                return Err(format!("接口返回错误：{}", truncate(msg, 300)));
            }
            if let Some(delta) = chunk["choices"][0]["delta"]["content"].as_str() {
                if !delta.is_empty() {
                    content.push_str(delta);
                    emit(StreamEvent::Delta { id: id.to_owned(), text: delta.to_owned() });
                }
            }
            if let Some(fr) = chunk["choices"][0]["finish_reason"].as_str() {
                if !fr.is_empty() {
                    finish_reason = fr.to_owned();
                }
            }
            if !chunk["usage"].is_null() {
                usage = chunk["usage"].clone();
            }
        }
        clear_cancel(id);

        // token 统计与 chat() 同一口径：统计落不了盘也不能影响已经推出去的内容
        let prompt_tokens = usage["prompt_tokens"].as_i64().unwrap_or(0);
        let completion_tokens = usage["completion_tokens"].as_i64().unwrap_or(0);
        if prompt_tokens > 0 || completion_tokens > 0 {
            let mut cfg = self.config.write().unwrap();
            cfg.tokens_prompt += prompt_tokens;
            cfg.tokens_completion += completion_tokens;
            let _ = self.persist(&cfg);
        }
        emit(StreamEvent::Done { id: id.to_owned(), finish_reason, usage, cancelled });
        Ok(())
    }
}

fn truncate(s: &str, n: usize) -> String {
    let mut c: String = s.chars().take(n).collect();
    if s.chars().count() > n {
        c.push('…');
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thinking_kind_follows_platform() {
        assert_eq!(thinking_kind("https://api.deepseek.com", "deepseek-chat"), "model");
        assert_eq!(thinking_kind("https://api.openai.com/v1", "gpt-5"), "effort");
        assert_eq!(thinking_kind("https://api.openai.com/v1", "o3-mini"), "effort");
        assert_eq!(
            thinking_kind("https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash"),
            "budget"
        );
        assert_eq!(thinking_kind("https://api.moonshot.cn/v1", "kimi-latest"), "model");
        // 没有统一标准的平台不显示该项
        assert_eq!(thinking_kind("https://open.bigmodel.cn/api/paas/v4", "glm-4-plus"), "none");
        assert_eq!(thinking_kind("https://api.x.ai/v1", "grok-4"), "none");
    }

    #[test]
    fn only_deepseek_offers_balance_query() {
        assert!(supports_balance_query("https://api.deepseek.com"));
        assert!(!supports_balance_query("https://api.openai.com/v1"));
    }

    /// 1.6.0 #2：出厂配置全空，新装用户不看到任何预置模型
    #[test]
    fn default_config_is_blank() {
        let cfg = AiConfig::default();
        assert!(cfg.provider.is_empty());
        assert!(cfg.base_url.is_empty());
        assert!(cfg.api_key.is_empty());
        assert!(cfg.model.is_empty());
        assert!(cfg.thinking_model.is_none());
        // 空接口地址容错：思考标准判 none
        assert_eq!(thinking_kind("", ""), "none");
        assert_eq!(thinking_kind("   ", "deepseek-chat"), "none");
    }

    /// 1.6.0 #3：测试连接的入参校验（不发网络请求的分支）
    #[test]
    fn test_connection_validates_inputs() {
        let dir = std::env::temp_dir().join(format!("tw-ai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let service = AiService::new(&dir, None);
        assert!(service.test_connection(&json!({})).unwrap_err().contains("接口地址"));
        assert!(service.test_connection(&json!({ "baseUrl": "https://api.deepseek.com" })).unwrap_err().contains("模型名"));
        assert!(service
            .test_connection(&json!({ "baseUrl": "https://api.deepseek.com", "model": "deepseek-chat" }))
            .unwrap_err()
            .contains("API Key"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_roundtrips_and_clears_optional_fields() {
        let dir = std::env::temp_dir().join(format!("tw-ai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let service = AiService::new(&dir, None);

        let saved = service
            .set_config(&json!({
                "baseUrl": "https://api.deepseek.com",
                "model": "deepseek-reasoner",
                "pricePerToken": 0.000002,
                "balance": 12.5,
                "reasoningEffort": "high",
                "thinkingBudget": 2048,
            }))
            .unwrap();
        assert_eq!(saved["model"], "deepseek-reasoner");
        assert_eq!(saved["usage"]["total"], 0);
        assert_eq!(saved["cost"], 0.0);
        assert_eq!(saved["thinkingKind"], "model");

        // 显式传 null 清空
        let cleared = service
            .set_config(&json!({ "pricePerToken": null, "balance": null, "reasoningEffort": null, "thinkingBudget": null }))
            .unwrap();
        assert!(cleared["pricePerToken"].is_null());
        assert!(cleared["balance"].is_null());
        assert!(cleared["cost"].is_null());
        assert!(cleared["reasoningEffort"].is_null());
        assert!(cleared["thinkingBudget"].is_null());

        // 重新读盘，字段还在
        let reopened = AiService::new(&dir, None);
        assert_eq!(reopened.get_config()["model"], "deepseek-reasoner");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 回归（P0-1）：配置目录不存在时必须能建出来、把配置真的写进去。
    ///
    /// 以前 `new()` 只在「环境变量注入 Key」那条分支建目录，正常启动不建，
    /// `persist()` 里又是 `let _ = fs::write(...)`，写盘失败被吞掉。
    /// 合起来就是「设置里保存成功 → 重启后 AI 全变未配置」。
    /// 这条测试先断言目录不存在，再断言写完 `ai.json` 真的在盘上、能被新实例读回。
    #[test]
    fn set_config_creates_missing_data_dir_and_persists() {
        let base = std::env::temp_dir().join(format!("tw-ai-mk-{}", uuid::Uuid::new_v4()));
        let dir = base.join("nested/library"); // 故意不预建，模拟首次运行
        assert!(!dir.exists(), "前置条件：目录不该存在");

        let service = AiService::new(&dir, None);
        service
            .set_config(&json!({ "baseUrl": "https://api.deepseek.com", "model": "deepseek-chat" }))
            .unwrap();

        assert!(dir.join("ai.json").is_file(), "配置目录应当被建出来并写入 ai.json");
        // 新实例重新读盘，确认不是只改了内存
        let reopened = AiService::new(&dir, None);
        assert_eq!(reopened.get_config()["model"], "deepseek-chat");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 回归（P0-1）：写盘失败必须**报错**，不能假装保存成功。
    ///
    /// 造一个「父路径是普通文件」的数据目录，`create_dir_all` 必然失败。
    /// 断言点是「返回 Err 且文案是用户能看懂的保存失败」，而不是静默返回 Ok。
    #[test]
    fn set_config_reports_write_failure_instead_of_swallowing_it() {
        let base = std::env::temp_dir().join(format!("tw-ai-fail-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let blocker = base.join("blocked");
        std::fs::write(&blocker, b"i am a file, not a dir").unwrap();
        let dir = blocker.join("library"); // 父级是文件 → 建目录必定失败

        let service = AiService::new(&dir, None);
        let err = service
            .set_config(&json!({ "model": "x" }))
            .expect_err("写盘失败时不该返回成功");
        assert!(err.contains("保存失败"), "错误文案要能定位到是哪一步，实得：{err}");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 回归（2.0.1）：启动时按环境变量注入的 Key 必须真的落到 ai.json。
    ///
    /// 以前这一支是和 persist() 重复的一份 `let _ = fs::write(...)`：目录会建（`let _ =` 掩盖失败），
    /// 写盘失败却无声——用户看到「已接入 API」，重启后 Key 又没了。这条把该分支钉进测试。
    #[test]
    fn env_key_is_persisted_and_read_back() {
        let base = std::env::temp_dir().join(format!("tw-ai-env-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let dir = base.join("library"); // 同样不预建：注入路径也该把目录建出来

        let _ = AiService::new(&dir, Some("  sk-from-env  ".into()));

        assert!(dir.join("ai.json").is_file(), "注入的 Key 应当落盘");
        let reopened = AiService::new(&dir, None);
        assert_eq!(reopened.get_config()["hasKey"], true, "重启后 Key 不该消失");
        let raw = std::fs::read_to_string(dir.join("ai.json")).unwrap();
        assert!(raw.contains("\"sk-from-env\""), "落盘内容要包含注入的 Key（顺带验证 trim 生效），实得：{raw}");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 回归（2.0.1）：用记事本编辑过的 ai.json 带 UTF-8 BOM，仍然要能读出来。
    ///
    /// 旧实现直接 `serde_json::from_str`，BOM 让整份配置解析失败 → `unwrap_or_default()`：
    /// 接口地址 / 模型 / Key 全没了，界面只说「未接入 API」，用户完全不知道自己只是存了一次文件。
    #[test]
    fn bom_prefixed_config_is_still_read() {
        let base = std::env::temp_dir().join(format!("tw-ai-bom-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let mut cfg = AiConfig::default();
        cfg.base_url = "https://api.deepseek.com".into();
        cfg.model = "deepseek-chat".into();
        cfg.api_key = "sk-bom".into();
        let body = serde_json::to_string_pretty(&cfg).unwrap();
        std::fs::write(base.join("ai.json"), format!("\u{feff}{body}")).unwrap();

        let service = AiService::new(&base, None);
        assert_eq!(service.get_config()["hasKey"], true, "BOM 不该让 Key 消失");
        assert_eq!(service.get_config()["model"], "deepseek-chat", "BOM 不该让模型名回到默认值");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 回归（2.0.1）：ai.json 读不懂时必须留下原文，而不是静默清空配置。
    ///
    /// 断言两点：本次按默认值启动（不崩、不误用半截内容），且原文被另存成 ai.json.broken
    /// ——用户至少还能把自己的 Key 抄回来。
    #[test]
    fn corrupt_config_is_backed_up_instead_of_silently_dropped() {
        let base = std::env::temp_dir().join(format!("tw-ai-broken-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("ai.json"), "{ 这不是一半截 JSON").unwrap();

        let service = AiService::new(&base, None);
        assert_eq!(service.get_config()["hasKey"], false, "读不懂就按未配置启动");
        let broken = base.join("ai.json.broken");
        assert!(broken.is_file(), "原文必须另存，不能静默丢掉");
        assert!(std::fs::read_to_string(&broken).unwrap().contains("半截 JSON"), "另存的应是原始内容");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn usage_accumulates_and_cost_is_derived() {
        let dir = std::env::temp_dir().join(format!("tw-ai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let service = AiService::new(&dir, None);
        service.set_config(&json!({ "pricePerToken": 0.001 })).unwrap();
        {
            let mut cfg = service.config.write().unwrap();
            cfg.tokens_prompt = 1000;
            cfg.tokens_completion = 500;
            service.persist(&cfg).unwrap();
        }
        let config = service.get_config();
        assert_eq!(config["usage"]["total"], 1500);
        assert_eq!(config["cost"], 1.5);
        let reset = service.set_config(&json!({ "resetUsage": true })).unwrap();
        assert_eq!(reset["usage"]["total"], 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 起一个只睡不答的本地 HTTP 服务，专门用来证伪「timeoutMs 生效」这条防御。
    ///
    /// **为什么必须真起一个慢服务**（《1.8.0-架构设计》§7 T03 评审重点第一条）：
    /// 「设了 timeout 就等于超时生效」是最典型的假绿 —— 测试看起来在验超时，
    /// 实际上请求一直是快的，`.timeout()` 有没有被调用完全看不出来。
    /// 只有让对端**真的不答**，才能区分「代码没写」和「写了但没接上」。
    ///
    /// 返回 (监听地址, 关停句柄)。端口交给系统分配（`127.0.0.1:0`），避免并行测试抢端口。
    fn slow_server(delay: std::time::Duration) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
        let addr = format!("http://{}", listener.local_addr().unwrap());
        listener
            .set_nonblocking(true)
            .expect("设置非阻塞失败");
        let handle = std::thread::spawn(move || {
            let start = std::time::Instant::now();
            // 存活窗口 = delay + 5s，避免测试失败时线程永不退出
            let window = delay + std::time::Duration::from_secs(5);
            while start.elapsed() < window {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        // 必须把请求读完再睡，否则客户端会看到 RST 而不是超时
                        let mut buf = [0u8; 4096];
                        stream.set_nonblocking(false).ok();
                        let _ = stream.read(&mut buf);
                        std::thread::sleep(delay);
                        // 睡醒后若客户端已经走了，写会失败，忽略即可
                        let _ = stream.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}",
                        );
                        let _ = stream.flush();
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        (addr, handle)
    }

    /// 前提：`timeoutMs` 是**可选**的，不传必须完全不设超时（既有 AI 入口不能受影响）。
    /// 这条测的是「不传 → 慢服务也能等到」，与下面那条配对，两条一起才能证明这个参数是
    /// 真的按需生效，而不是「永远有个默认超时」或「永远没超时」。
    #[test]
    fn chat_without_timeout_ms_waits_for_slow_server() {
        let (addr, handle) = slow_server(std::time::Duration::from_millis(900));
        let dir = std::env::temp_dir().join(format!("tw-ai-t-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let service = AiService::new(&dir, None);
        service.set_config(&json!({ "baseUrl": addr, "model": "m", "apiKey": "k" })).unwrap();

        let started = std::time::Instant::now();
        let result = service.chat(&json!({ "messages": [{ "role": "user", "content": "hi" }] }));
        let elapsed = started.elapsed();

        assert!(result.is_ok(), "不传 timeoutMs 时不该失败：{result:?}");
        assert!(
            elapsed >= std::time::Duration::from_millis(800),
            "没等到慢服务应答就返回了（{elapsed:?}），说明悄悄设了默认超时"
        );
        let _ = handle.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 证伪「timeoutMs 生效」：对端拖 8 秒，传 5000ms 超时，必须**在 8 秒之前**以超时文案失败。
    /// 若把 `.timeout()` 那行删掉，这条会等满 8 秒并成功，断言立刻变红 —— 这正是我们要的
    /// 「能证明防御存在的测试」。
    ///
    /// **为什么两端留 3 秒余量**（第一版踩到）：对端睡 5s、超时也 5000ms 时，两者在 5.009s
    /// 撞在一起，断言 `elapsed < 5s` 被时序抖动打成失败 —— 看起来像「超时没生效」，
    /// 实际是测试参数选得太紧，证不出任何东西。超时类测试**对端必须比超时明显更慢**，
    /// 让「失败得早」这个结论有余量，否则测的是调度精度不是被测代码。
    #[test]
    fn chat_with_timeout_ms_fails_fast_on_slow_server() {
        let (addr, handle) = slow_server(std::time::Duration::from_secs(8));
        let dir = std::env::temp_dir().join(format!("tw-ai-t-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let service = AiService::new(&dir, None);
        service.set_config(&json!({ "baseUrl": addr, "model": "m", "apiKey": "k" })).unwrap();

        let started = std::time::Instant::now();
        // 5000 是 clamp 下限，等于「允许的最短超时」
        let result = service.chat(&json!({
            "messages": [{ "role": "user", "content": "hi" }],
            "timeoutMs": 5000,
        }));
        let elapsed = started.elapsed();

        let err = result.expect_err("超时应当失败，但请求成功了");
        assert!(
            err.contains("超时"),
            "错误文案应说明是超时（用户能看懂），实得：{err}"
        );
        // 对端 8s，超时 5s：只要在 7s 内返回就说明超时确实抢先了，留 2s 抖动余量
        assert!(
            elapsed < std::time::Duration::from_secs(7),
            "必须在 7 秒内失败（超时 5s / 对端 8s），实际用了 {elapsed:?}"
        );
        let _ = handle.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 假 SSE 服务端：收下请求后按 `frames` 逐条吐 `data:` 行，最后补 `[DONE]`。
    ///
    /// 用 `Transfer-Encoding: chunked` 的真实写法（不自带 Content-Length），
    /// 这样 `read_line` 走的是「边到边读」的路径，跟线上一致。
    fn sse_server(frames: Vec<String>) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
        let addr = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
                );
                let mut write_chunk = |body: &str| {
                    let bytes = body.as_bytes();
                    let _ = write!(&mut stream, "{:x}\r\n", bytes.len());
                    let _ = stream.write_all(bytes);
                    let _ = stream.write_all(b"\r\n");
                };
                for frame in frames {
                    write_chunk(&frame);
                }
                write_chunk("data: [DONE]\n\n");
                let _ = stream.write_all(b"0\r\n\r\n");
                let _ = stream.flush();
            }
        });
        (addr, handle)
    }

    /// 证伪「流式真的在解析 SSE」：三帧增量 + 一帧带 finish_reason，
    /// 断言拼出来的正文、增量条数、finish_reason 全都对得上。
    /// 若把读循环换成 `resp.text()` 一次性读完，这条会拿到 0 段增量并失败。
    #[test]
    fn chat_stream_parses_sse_deltas() {
        let (addr, handle) = sse_server(vec![
            "data: {\"choices\":[{\"delta\":{\"content\":\"雾\"}}]}\n\n".into(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"从三点钟\"}}]}\n\n".into(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"开始压过来。\"},\"finish_reason\":\"stop\"}]}\n\n".into(),
        ]);
        let dir = std::env::temp_dir().join(format!("tw-ai-sse-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let service = AiService::new(&dir, None);
        service.set_config(&json!({ "baseUrl": addr, "model": "m", "apiKey": "k" })).unwrap();

        let mut deltas: Vec<String> = Vec::new();
        let mut done = None;
        service
            .chat_stream("t1", &json!({ "messages": [{ "role": "user", "content": "hi" }] }), |ev| {
                match ev {
                    StreamEvent::Delta { text, .. } => deltas.push(text),
                    other => done = Some(other),
                }
            })
            .expect("流式请求不该失败");

        assert_eq!(deltas, vec!["雾", "从三点钟", "开始压过来。"]);
        match done.expect("必须收到 done 帧") {
            StreamEvent::Done { finish_reason, cancelled, .. } => {
                assert_eq!(finish_reason, "stop");
                assert!(!cancelled);
            }
            _ => panic!("最后一帧应当是 Done"),
        }
        let _ = handle.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 证伪「停止只是个前端开关」：先登记取消再发请求，读循环必须在第一行就收尾，
    /// 且把 cancelled 如实报上去（前端据此显示「已停止」而不是「无返回内容」）。
    #[test]
    fn chat_stream_honours_cancel_before_first_delta() {
        let (addr, handle) = sse_server(vec![
            "data: {\"choices\":[{\"delta\":{\"content\":\"不该出现\"}}]}\n\n".into(),
        ]);
        let dir = std::env::temp_dir().join(format!("tw-ai-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let service = AiService::new(&dir, None);
        service.set_config(&json!({ "baseUrl": addr, "model": "m", "apiKey": "k" })).unwrap();

        let id = format!("cancel-{}", uuid::Uuid::new_v4());
        super::cancel_stream(&id);

        let mut deltas = 0;
        let mut cancelled = false;
        service
            .chat_stream(&id, &json!({ "messages": [{ "role": "user", "content": "hi" }] }), |ev| {
                match ev {
                    StreamEvent::Delta { .. } => deltas += 1,
                    StreamEvent::Done { cancelled: c, .. } => cancelled = c,
                    _ => {}
                }
            })
            .expect("被取消也应当是 Ok（半截内容有效）");

        assert_eq!(deltas, 0, "取消后不该再往外推内容");
        assert!(cancelled, "done 帧必须标记 cancelled");
        // 登记表要被自己清干净，否则同一个 id 复用时永远收不到内容
        assert!(!super::is_cancelled(&id));
        let _ = handle.join();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
