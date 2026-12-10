use std::{fs, path::{Path, PathBuf}, sync::{Arc, RwLock}};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ai::AiService;
use crate::library;
use crate::store::{self, Error, Project, ProjectType, Result};

#[derive(Debug, Serialize)]
pub struct ServiceError {
    code: &'static str,
    message: String,
}

impl ServiceError {
    pub fn unavailable() -> Self {
        Self { code: "storage", message: "本机保存服务未完成，请保留当前编辑并重试".into() }
    }
}

impl From<Error> for ServiceError {
    fn from(error: Error) -> Self {
        let code = match &error {
            Error::Invalid(_) => "invalid",
            Error::Missing(_) => "not_found",
            Error::Unsupported => "unsupported_format",
            Error::Stale | Error::OperationConflict => "conflict",
            Error::Corrupt | Error::Json(_) => "corrupt",
            Error::Io(_) | Error::Database(_) => "storage",
            Error::Ai(_) => "ai",
            Error::Library(_) => "library",
        };
        Self { code, message: error.to_string() }
    }
}

#[derive(Clone)]
pub struct Service {
    /// 作品库当前位置。库位置可在设置里改，故用 RwLock 而非固定值。
    projects: Arc<RwLock<PathBuf>>,
    /// 应用配置目录（存 settings.json 指针），与作品库物理分离
    config_dir: PathBuf,
    ai: std::sync::Arc<AiService>,
}

#[derive(Deserialize)]
struct Change {
    #[serde(rename = "operationId")]
    operation: String,
    generation: i64,
}

impl Change {
    fn parse(body: &Value) -> Result<Self> {
        let change: Self = serde_json::from_value(body.clone()).map_err(|_| Error::Invalid("缺少操作编号或工作稿代次"))?;
        if !store::valid_id(&change.operation) || !(0..9_007_199_254_740_991).contains(&change.generation) {
            return Err(Error::Invalid("操作编号或工作稿代次无效"));
        }
        Ok(change)
    }
}

impl Service {
    pub fn new(projects: PathBuf, config_dir: PathBuf) -> std::io::Result<Self> {
        fs::create_dir_all(&projects)?;
        // 只有 debug 构建才读环境变量（开发机 .env）；release 包绝不从环境拿 Key，
        // 避免发布出去后"所有人共用同一个账号额度"
        let api_key = if cfg!(debug_assertions) {
            std::env::var("DEEPSEEK_API_KEY").ok()
        } else {
            None
        };
        let ai = std::sync::Arc::new(AiService::new(&projects, api_key));
        Ok(Self { projects: Arc::new(RwLock::new(projects)), config_dir, ai })
    }

    /// 当前作品库路径（供 UI 显示）
    /// 1.8.4：供流式对话命令取用。返回 `Arc` 而不是 `&AiService`，
    /// 是因为流跑在单独线程里，`State<Service>` 的借用活不到那么久。
    pub fn ai_handle(&self) -> Arc<AiService> {
        self.ai.clone()
    }

    pub fn library_path(&self) -> PathBuf {
        self.projects.read().unwrap().clone()
    }

    pub fn request(&self, method: &str, path: &str, body: &Value) -> std::result::Result<Value, ServiceError> {
        self.dispatch(method, path, body).map_err(ServiceError::from)
    }

    fn dispatch(&self, method: &str, path: &str, body: &Value) -> Result<Value> {
        if path == "/ai/config" {
            return match method {
                "GET" => Ok(self.ai.get_config()),
                // set_config 现在会因写盘失败返回 Err（以前静默成功），这里原样透出给前端
                "PUT" => self.ai.set_config(body).map_err(Error::Ai),
                _ => Err(Error::Missing("该操作")),
            };
        }
        // 作品库位置：查看 / 迁移 / 仅改指针
        if path == "/library/location" {
            return match method {
                "GET" => Ok(json!({
                    "path": self.library_path().to_string_lossy(),
                    "writable": library::is_writable(&self.library_path()),
                })),
                "PUT" => {
                    let target = body["path"].as_str().map(str::trim).filter(|s| !s.is_empty())
                        .map(PathBuf::from).ok_or(Error::Invalid("请选择新的作品库位置"))?;
                    let current = self.library_path();
                    // 当前库已经写不进去（路径失效 / 权限被收）：原库读不出来，迁移必然失败，
                    // 此时只允许把指针指向另一个可写位置（用户 2026-12-07 定）。
                    if !library::is_writable(&current) {
                        library::point_to(&self.config_dir, &target)
                            .map_err(|e| Error::Library(e.to_string()))?;
                    } else {
                        let empty = fs::read_dir(&current).map(|mut rd| rd.next().is_none()).unwrap_or(false);
                        if empty {
                            // 当前库是空的（没有任何作品）：直接换位置，不搬数据
                            library::point_to(&self.config_dir, &target)
                                .map_err(|e| Error::Library(e.to_string()))?;
                        } else {
                            library::migrate(&self.config_dir, &current, &target)
                                .map_err(|e| Error::Library(e.to_string()))?;
                        }
                    }
                    fs::create_dir_all(&target).map_err(Error::Io)?;
                    *self.projects.write().unwrap() = target.clone();
                    Ok(json!({ "path": target.to_string_lossy() }))
                }
                _ => Err(Error::Missing("该操作")),
            };
        }
        if path == "/ai/chat" && method == "POST" {
            return self.ai.chat(body).map_err(Error::Ai);
        }
        // 1.6.0 #3：测试连接（最小 chat 探测，不写盘不计费）
        if path == "/ai/test" && method == "POST" {
            return self.ai.test_connection(body).map_err(Error::Ai);
        }
        if path == "/ai/models" && method == "GET" {
            return self.ai.models().map_err(Error::Ai);
        }
        if path == "/ai/balance" && method == "GET" {
            return self.ai.balance().map_err(Error::Ai);
        }
        // 1.8.0：外部脑图（.xmind / .mm / .opml）解析成纯文字节点树，不落盘
        if path == "/mindmap/parse" && method == "POST" {
            let source = file_path(body)?;
            let parsed = crate::mindmap::parse_file(source)?;
            return Ok(json!({
                "format": parsed.format,
                "root": serde_json::to_value(&parsed.root)?,
                "stats": {
                    "nodes": parsed.nodes,
                    "maxDepth": parsed.max_depth,
                    "truncatedDepth": parsed.truncated_depth,
                    "textsOver20": crate::mindmap::count_long_texts(&parsed.root, 20),
                    "multiCanvas": parsed.multi_canvas,
                },
                "layoutHint": parsed.layout_hint,
                // 文件里有未转义的 &，已按原样读取；前端可据此提示用户我们没改他的文件
                "lenientXml": parsed.lenient_xml,
            }));
        }
        // 读插件安装包（.twplugin，本质是一份 JSON 清单）
        if path == "/plugin-manifest" && method == "POST" {
            let source = body["path"].as_str().map(str::trim).filter(|s| !s.is_empty())
                .map(Path::new).ok_or(Error::Invalid("请选择插件安装包"))?;
            let meta = fs::metadata(source).map_err(Error::Io)?;
            if meta.len() > 6 * 1024 * 1024 {
                return Err(Error::Invalid("插件安装包最多 6 MB"));
            }
            let raw = fs::read_to_string(source).map_err(Error::Io)?;
            return serde_json::from_str(&raw).map_err(|_| Error::Invalid("插件安装包不是有效的 JSON"));
        }
        // 插件启用 / 停用（文档 01 第 4 节：部件可选安装，可不装）
        if path == "/plugins/state" {
            return match method {
                "GET" => Ok(json!({ "plugins": library::plugin_states(&self.config_dir) })),
                "PUT" => {
                    let id = body["id"].as_str().ok_or(Error::Invalid("缺少插件标识"))?;
                    if !library::PLUGIN_IDS.contains(&id) {
                        return Err(Error::Invalid("未知的插件"));
                    }
                    let enabled = body["enabled"].as_bool().ok_or(Error::Invalid("缺少启用状态"))?;
                    let states = library::set_plugin_state(&self.config_dir, id, enabled)
                        .map_err(|e| Error::Library(e.to_string()))?;
                    Ok(json!({ "plugins": states }))
                }
                _ => Err(Error::Missing("该操作")),
            };
        }
        // 选图后先预览（新建作品时用：作品目录还没建，无法先导入）
        if path == "/image-preview" && method == "POST" {
            let source = body["path"].as_str().map(str::trim).filter(|s| !s.is_empty())
                .map(Path::new).ok_or(Error::Invalid("请选择要预览的图片"))?;
            return Ok(json!({ "dataUrl": store::preview_image(source)? }));
        }
        // 作品库当前位置（每次请求取一次，迁移后立即生效）
        let projects = self.library_path();
        let projects = projects.as_path();
        if path == "/plugins" && method == "GET" { return store::installed_plugins(projects); }
        if path == "/plugins/reference-library" && method == "PUT" {
            let plugin = body.get("plugin").ok_or(Error::Invalid("缺少插件安装或卸载内容"))?;
            return store::change_reference_plugin(projects, body["expected"].as_i64(), plugin);
        }
        if path == "/library" {
            return match method {
                "GET" => store::library_state(projects, None),
                "PUT" => store::library_state(projects, Some(body)),
                _ => Err(Error::Missing("该操作")),
            };
        }
        if path == "/library/packs" && method == "GET" { return store::library_packs(projects); }
        if let Some(id) = path.strip_prefix("/library/packs/") {
            if method == "PUT" {
                return store::change_pack(projects, id, body["expected"].as_i64(), body.get("pack").filter(|pack| !pack.is_null()));
            }
        }
        let path = path.strip_prefix("/projects").ok_or(Error::Missing("该操作"))?;
        if path.is_empty() {
            return match method {
                "GET" => Ok(serde_json::to_value(store::list(projects)?)?),
                "POST" => {
                    let kind: ProjectType = serde_json::from_value(body["type"].clone())
                        .map_err(|_| Error::Invalid("请选择作品类型"))?;
                    let summary = store::create_with(projects, kind, title(&body["title"], None)?, body)?;
                    Ok(serde_json::to_value(summary)?)
                }
                _ => Err(Error::Missing("该操作")),
            };
        }
        let parts: Vec<_> = path.strip_prefix('/').ok_or(Error::Missing("该操作"))?.split('/').collect();
        match (method, parts.as_slice()) {
            ("GET", [id, "planning"]) => Project::open(projects, id)?.planning(),
            ("PUT", [id, "planning"]) => Project::open(projects, id)?.update_planning(body),
            ("GET", [id, "writing-days"]) => Project::open(projects, id)?.writing_days(),
            ("POST", [id, "assets"]) => {
                let source = body["path"].as_str().map(str::trim).filter(|s| !s.is_empty())
                    .map(Path::new).ok_or(Error::Invalid("请选择要导入的图片"))?;
                Ok(json!({ "asset": store::import_asset(projects, id, source)? }))
            }
            ("GET", [id, "assets", name]) => Ok(json!({ "dataUrl": store::read_asset(projects, id, name)? })),
            ("GET", [id, "markers"]) => Project::open(projects, id)?.markers(),
            // AI 会话（1.8.4）：跟书绑定，落库而不是 localStorage
            ("GET", [id, "ai-chats"]) => store::ai_chats(projects, id),
            ("PUT", [id, "ai-chats", chat]) => store::save_ai_chat(projects, id, chat, body),
            // 1.8.5：改会话标题。用 PATCH 而不是 PUT —— PUT 那条是「整条覆盖消息体」，别混用
        ("PATCH", [id, "ai-chats", chat]) => store::rename_ai_chat(projects, id, chat, body),
        ("DELETE", [id, "ai-chats", chat]) => store::delete_ai_chat(projects, id, chat),
            // 写前上下文包（1.8.3）：章节正文 / 上一章结尾 / 章纲 / 总纲 / 命中角色 / 命中设定，
            // 由 Rust 组装；前端只把「编辑器里还没落盘的最新稿」放进 body.text
            ("POST", [id, "documents", doc, "ai-context"]) => {
                let project = Project::open(projects, id)?;
                let live = body["text"].as_str();
                // 1.8.4：预算从设置页来（ai.json 的 context_budget），没设过用默认 8000
                let packet = crate::ai_context::for_document(
                    &project, doc, live, &self.ai_handle().context_options(),
                )?;
                Ok(json!({
                    "text": packet.render(),
                    "stats": packet.stats,
                    "blocks": packet.blocks.iter()
                        .map(|block| json!({ "id": block.id, "title": block.title, "chars": block.chars(), "items": block.items }))
                        .collect::<Vec<_>>(),
                }))
            }
            ("POST", [id, "documents", doc, "ai-chat"]) => {
                let project = Project::open(projects, id)?;
                let live = body["text"].as_str();
                let payload = contextual_chat_payload(
                    &project, doc, live, body, self.ai_handle().context_options(),
                )?;
                self.ai.chat(&payload).map_err(Error::Ai)
            }
            ("POST", [id, "preview"]) => {
                let project = Project::open(projects, id)?;
                let granularity = body["granularity"].as_str().unwrap_or("chapter");
                let target = body["target"].as_str();
                Ok(project.preview(granularity, target)?)
            }
            ("POST", ["backup", "inspect"]) => Ok(serde_json::to_value(store::inspect_backup(backup_path(body)?)?)?),
            ("POST", ["backup", "restore"]) => Ok(serde_json::to_value(store::restore_backup(projects, backup_path(body)?)?)?),
            // 整本作品单文件包（*.twbook）：导出 / 校验 / 导入；导入也认文件夹形态的备份
            ("POST", ["package", "inspect"]) => Ok(serde_json::to_value(store::inspect_package(file_path(body)?)?)?),
            ("POST", ["package", "restore"]) => Ok(serde_json::to_value(store::restore_package(projects, file_path(body)?)?)?),
            // 外部文稿导入：新建作品
            ("POST", ["import"]) => {
                let kind: ProjectType = match body.get("type") {
                    None | Some(Value::Null) => ProjectType::Novel,
                    Some(value) => serde_json::from_value(value.clone())
                        .map_err(|_| Error::Invalid("作品类型无效"))?,
                };
                let title = body["title"].as_str().map(str::trim).filter(|t| !t.is_empty());
                crate::import::import_as_project(projects, file_path(body)?, kind, title)
            }
            ("POST", [id, "import"]) => {
                let group = group_id(body)?;
                crate::import::import_into_project(projects, id, file_path(body)?, group)
            }
            ("POST", [id, "export"]) => {
                let project = Project::open(projects, id)?;
                let granularity = body["granularity"].as_str().ok_or(Error::Invalid("缺少导出范围"))?;
                let format = body["format"].as_str().ok_or(Error::Invalid("缺少导出格式"))?;
                let target = body["target"].as_str();
                let dir = body["dir"].as_str().map(str::trim).filter(|s| !s.is_empty())
                    .map(Path::new).ok_or(Error::Invalid("请输入导出目录"))?;
                let cover = body["cover"].as_bool().unwrap_or(false);
                let toc = body["toc"].as_bool().unwrap_or(false);
                // 沿用正文排版：只有前端选了「沿用正文排版」才带 typography；
                // 不传 / null 即标准版式（输出与改动前逐字节一致）
                let typography: Option<crate::docx::Typography> = match body.get("typography") {
                    None | Some(Value::Null) => None,
                    Some(value) => Some(
                        serde_json::from_value(value.clone())
                            .map_err(|_| Error::Invalid("排版参数无效"))?,
                    ),
                };
                let path = project.export(granularity, target, format, dir, cover, toc, typography.as_ref())?;
                Ok(json!({"path": path.to_string_lossy()}))
            }
            // 导出后打开所在文件夹（Windows 资源管理器定位到文件）
            ("POST", [_id, "reveal"]) => {
                let path = body["path"].as_str().map(str::trim).filter(|s| !s.is_empty())
                    .map(Path::new).ok_or(Error::Invalid("缺少路径"))?;
                reveal_in_folder(path).map_err(|_| Error::Invalid("打不开这个位置"))?;
                Ok(json!({"ok": true}))
            }
            // 整本「每章一个文件打包」：只需格式 + 目录（封面 / 目录对单章文件无意义）
            ("POST", [id, "export", "packed"]) => {
                let project = Project::open(projects, id)?;
                let format = body["format"].as_str().ok_or(Error::Invalid("缺少导出格式"))?;
                let dir = body["dir"].as_str().map(str::trim).filter(|s| !s.is_empty())
                    .map(Path::new).ok_or(Error::Invalid("请输入导出目录"))?;
                let typography: Option<crate::docx::Typography> = match body.get("typography") {
                    None | Some(Value::Null) => None,
                    Some(value) => Some(
                        serde_json::from_value(value.clone())
                            .map_err(|_| Error::Invalid("排版参数无效"))?,
                    ),
                };
                let path = project.export_packed(format, dir, typography.as_ref())?;
                Ok(json!({"path": path.to_string_lossy()}))
            }
            ("POST", [id, "backup"]) => {
                let project = Project::open(projects, id)?;
                Ok(serde_json::to_value(project.export_backup(backup_path(body)?)?)?)
            }
            ("POST", [id, "package"]) => {
                let project = Project::open(projects, id)?;
                Ok(serde_json::to_value(project.export_package(file_path(body)?)?)?)
            }
            ("GET", [id, "snapshots"]) => Ok(serde_json::to_value(Project::open(projects, id)?.snapshots()?)?),
            ("POST", [id, "snapshots"]) => {
                let label = title(&body["label"], None)?;
                Ok(serde_json::to_value(Project::open(projects, id)?.take_snapshot(&label)?)?)
            }
            ("GET", [id]) => Project::open(projects, id)?.details(),
            ("DELETE", [id]) => {
                store::delete_project(projects, id)?;
                Ok(json!({ "deleted": true }))
            }
            ("PATCH", [id]) => {
                let mut project = Project::open(projects, id)?;
                // 只把界面真正传了的键交给存储层（title / author / status / coverColor / icon / iconColor / coverImage）
                let mut patch = serde_json::Map::new();
                for key in ["title", "author", "status", "coverColor", "icon", "iconColor", "coverImage"] {
                    if let Some(value) = body.get(key) { patch.insert(key.into(), value.clone()); }
                }
                project.update_project_info(&Value::Object(patch))?;
                project.details()
            }
            ("POST", [id, "edit-time"]) => {
                let day = body["day"].as_str().ok_or(Error::Invalid("缺少日期"))?;
                let minutes = body["minutes"].as_i64().ok_or(Error::Invalid("缺少编辑时长"))?;
                Ok(json!({ "editMinutes": Project::open(projects, id)?.add_edit_minutes(day, minutes)? }))
            }
            ("POST", [id, "groups"]) => {
                let group = Project::open(projects, id)?.add_group(title(&body["title"], None)?)?;
                Ok(serde_json::to_value(group)?)
            }
            // 批量写入卷章结构（清空重建 / 转大纲的唯一写入口）。
            // 1 次开库 + 1 个事务，结构层获得 DB 级原子性 —— 不会出现「卷建好了章没建完」。
            ("POST", [id, "structure", "apply"]) => {
                let request: store::StructureRequest = serde_json::from_value(body.clone())
                    .map_err(|_| Error::Invalid("结构写入内容无效"))?;
                Project::open(projects, id)?.apply_structure(request)
            }
            ("PATCH", [id, "groups", group]) => {
                let project = Project::open(projects, id)?;
                project.rename_group(group, &title(&body["title"], None)?)?;
                project.details()
            }
            // 删除卷：body.mode = "delete" 连同卷内章节一起删；"release" 只删卷、章节变未归属
            ("DELETE", [id, "groups", group]) => {
                let mut project = Project::open(projects, id)?;
                let delete_documents = match body["mode"].as_str() {
                    Some("delete") => true,
                    Some("release") => false,
                    _ => return Err(Error::Invalid("删除方式无效")),
                };
                project.delete_group(group, delete_documents)?;
                project.details()
            }
            ("PUT", [id, "documents", document, "position"]) => {
                let before = match &body["before"] {
                    Value::Null => None,
                    Value::String(id) if store::valid_id(id) => Some(id.as_str()),
                    _ => return Err(Error::Invalid("目标文稿编号无效")),
                };
                let mut project = Project::open(projects, id)?;
                project.move_document(document, group_id(body)?, before)?;
                project.details()
            }
            ("POST", [id, "documents"]) => {
                let document = Project::open(projects, id)?.add_document(title(&body["title"], None)?, group_id(body)?)?;
                Ok(serde_json::to_value(document)?)
            }
            ("PATCH", [id, "documents", document]) => {
                let mut project = Project::open(projects, id)?;
                project.update_document(document, &title(&body["title"], None)?, group_id(body)?)?;
                project.details()
            }
            ("DELETE", [id, "documents", document]) => {
                let mut project = Project::open(projects, id)?;
                project.delete_document(document)?;
                project.details()
            }
            // 删除一条手动定稿版本（不需要 generation / operation，文档 06 §5.3）
            ("DELETE", [id, "documents", document, "revisions"]) => {
                let mut project = Project::open(projects, id)?;
                let revision = body["revision"].as_str().ok_or(Error::Invalid("缺少版本 id"))?;
                project.delete_revision(document, revision)?;
                Ok(serde_json::to_value(project.history(document)?)?)
            }
            ("GET", [id, "documents", document, tail @ ..]) => {
                let project = Project::open(projects, id)?;
                project.has_document(document)?;
                match tail {
                    [] => Ok(serde_json::to_value(project.working(document)?)?),
                    ["revisions"] => Ok(serde_json::to_value(project.history(document)?)?),
                    ["revisions", revision] => project.revision(document, revision),
                    _ => Err(Error::Missing("该操作")),
                }
            }
            (method, [id, "documents", document, action]) => {
                let change = Change::parse(body)?;
                let mut project = Project::open(projects, id)?;
                project.has_document(document)?;
                match (method, *action) {
                    ("PUT", "work") => {
                        let saved = if let Some(day) = body["writingDay"].as_str() {
                            project.save_writing(document, change.generation, &change.operation, &body["document"], day)?
                        } else {
                            project.save(document, change.generation, &change.operation, &body["document"])?
                        };
                        Ok(json!(saved))
                    }
                    ("POST", "revisions") => {
                        let label = title(&body["label"], Some("正式版本"))?;
                        project.create_revision(document, change.generation, &change.operation, &label)?;
                        Ok(serde_json::to_value(project.history(document)?)?)
                    }
                    _ => Err(Error::Missing("该操作")),
                }
            }
            _ => Err(Error::Missing("该操作")),
        }
    }
}

/// 1.9.0：给「带上下文的 AI 请求」拼 payload。
///
/// 为什么不改 `ai.chat()` 的签名：那会牵动五个既有调用点（提取章纲 / 校对 / 起名 /
/// 一致性检查 / 正文），本质是契约变更。这里做成加法——组包后把资料塞进 messages，
/// 再走同一条 `chat()`。
///
/// 抽成纯函数是因为路由那一层会真发网络请求，没法单测；拼装可以。
pub fn contextual_chat_payload(
    project: &Project,
    doc: &str,
    live: Option<&str>,
    body: &Value,
    opts: crate::ai_context::Options,
) -> Result<Value> {
    let mut messages = body["messages"].as_array().cloned().unwrap_or_default();
    if messages.is_empty() {
        return Err(Error::Invalid("messages 不能为空"));
    }
    let packet = crate::ai_context::for_document(project, doc, live, &opts)?;
    let block = format!("【本作品资料（自动组装，回答时以此为准）】\n{}", packet.render());
    // 首条是 system 就接在它后面，否则新插一条：都不覆盖调用方自己写的指令
    match messages[0]["role"].as_str() {
        Some("system") => {
            let old = messages[0]["content"].as_str().unwrap_or_default().to_owned();
            messages[0]["content"] = json!(format!("{old}\n\n{block}"));
        }
        _ => messages.insert(0, json!({ "role": "system", "content": block })),
    }
    let mut payload = body.clone();
    if let Some(map) = payload.as_object_mut() {
        // text 只用于「编辑器里还没落盘的最新稿」，不是上游要的参数
        map.remove("text");
        map.insert("messages".into(), Value::Array(messages));
    }
    Ok(payload)
}
fn backup_path(body: &Value) -> Result<&Path> {    body["path"].as_str().map(str::trim).filter(|path| !path.is_empty())
        .map(Path::new).ok_or(Error::Invalid("请输入文件夹路径"))
}

fn file_path(body: &Value) -> Result<&Path> {
    body["path"].as_str().map(str::trim).filter(|path| !path.is_empty())
        .map(Path::new).ok_or(Error::Invalid("请选择文件"))
}

fn group_id(body: &Value) -> Result<Option<&str>> {
    match &body["groupId"] {
        Value::Null => Ok(None),
        Value::String(id) if store::valid_id(id) => Ok(Some(id)),
        _ => Err(Error::Invalid("卷或集的编号无效")),
    }
}

fn title(value: &Value, fallback: Option<&str>) -> Result<String> {
    let title = value.as_str().unwrap_or_default().trim();
    if title.chars().count() > 100 { return Err(Error::Invalid("名称最多 100 个字符")); }
    if title.is_empty() { return fallback.map(str::to_owned).ok_or(Error::Invalid("请输入名称")); }
    Ok(title.into())
}

/// explorer 的 `/select` 参数。**必须按原始命令行拼**（见 `reveal_in_folder` 里的 `raw_arg`）：
/// std 的 `.arg()` 会按 CRT 规则把整个参数再包一层引号、并把内部的 `"` 转义成 `\"`，
/// explorer 拿到的就成了 `"/select,\"C:\..."`——路径里带空格时（中文用户十有八九）
/// 定位会跑到别的地方，而且不报错。
#[cfg(target_os = "windows")]
fn select_arg(path: &Path) -> String {
    format!("/select,\"{}\"", path.display())
}

/// 在系统文件管理器里定位文件（本项目只做 Windows，用 explorer /select）
fn reveal_in_folder(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        if path.is_file() {
            // 与在运行框里手敲 `/select,"C:\...\x.docx"` 完全一致：逗号后不加空格，路径加引号
            Command::new("explorer").raw_arg(select_arg(path)).spawn()?;
        } else {
            let dir = if path.is_dir() { path } else { path.parent().unwrap_or(path) };
            Command::new("explorer").arg(dir.as_os_str()).spawn()?;
        }
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "仅支持 Windows"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    /// 一次性临时目录（作品库 + 配置目录都用它底下）。Drop 时清掉。
    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            // ⚠️ 必须用 UUID，不能用「进程号 + 纳秒」。
            // 踩过：纳秒在 cargo test 的多线程下会撞（同一纳秒开两个），
            // 撞了之后两个测试共用一个库，一个把另一个的作品删掉 ——
            // 表现是「单独跑绿、全量跑红」，最容易被误判成代码 bug。
            // 与 store::tests::Scratch 同口径（`new_id()` 就是 UUID v4）。
            let path = env::temp_dir().join(format!("taleweaver-service-{}", store::new_id()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn library(&self) -> PathBuf { self.0.join("library") }
        fn config(&self) -> PathBuf { self.0.join("config") }
    }

    impl Drop for Scratch {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn service(scratch: &Scratch) -> Service {
        fs::create_dir_all(scratch.config()).unwrap();
        Service::new(scratch.library(), scratch.config()).unwrap()
    }

    /// 建一本小说，返回作品 id。路由层测试要真作品，不能 mock ——
    /// 这组测试的目的就是「dispatch 能不能把错误分对类」，绕过路由等于没测。
    fn seed_project(service: &Service) -> String {
        let body = json!({ "type": "novel", "title": "路由层测试作品" });
        let created = service.request("POST", "/projects", &body).expect("建作品失败");
        created["id"].as_str().expect("作品摘要里没有 id").to_string()
    }

    #[test]
    fn structure_apply_rejects_malformed_body_as_invalid_not_storage() {
        let scratch = Scratch::new();
        let service = service(&scratch);
        let id = seed_project(&service);

        // groups 传字符串而不是数组：serde 反序列化必然失败。
        // 这一步要验的是「失败被归类成什么」，不是「失败本身」——
        // 若 dispatch 里那句 map_err 被删掉，serde 的错误会经 Error::Json 落到
        // Error::from 的 "corrupt" 分支，前端拿到 corrupt 就会提示「稿件损坏」，
        // 而真实情况只是请求体格式不对。所以必须钉死成 invalid。
        let body = json!({ "mode": "append", "groups": "not-an-array" });
        let path = format!("/projects/{id}/structure/apply");
        let error = service.request("POST", &path, &body).expect_err("畸形请求体不该成功");

        assert_eq!(error.code, "invalid", "畸形请求体应归为 invalid，实得 {}", error.code);
        assert!(
            error.message.contains("结构写入内容无效"),
            "错误文案应说明是结构写入内容无效，实得：{}",
            error.message
        );
        // 反向约束：绝不能落到存储类错误。前端对 storage / corrupt 有特殊 UI
        // （「作品库写不进去」常驻横幅），一旦误报，用户会以为数据出了问题。
        assert_ne!(error.code, "storage", "畸形请求体不该被报成存储错误");
        assert_ne!(error.code, "corrupt", "畸形请求体不该被报成稿件损坏");
    }

    #[test]
    fn unknown_route_and_wrong_method_are_both_not_found() {        let scratch = Scratch::new();
        let service = service(&scratch);
        let id = seed_project(&service);
        let path = format!("/projects/{id}/structure/apply");

        // ① 完全对不上的路径：strip_prefix("/projects") 就失败。
        let error = service.request("GET", "/totally-unknown-route", &json!({}))
            .expect_err("不存在的路径不该成功");
        assert_eq!(error.code, "not_found", "未知路径应归为 not_found，实得 {}", error.code);

        // ② 路径真实存在但方法不匹配：落到 match 的 `_ =>` 兜底分支。
        // 这两条走的是不同代码位置，必须分别覆盖 —— 只测一个会漏掉另一个。
        let error = service.request("DELETE", "/projects", &json!({}))
            .expect_err("对 /projects 用 DELETE 不该成功");
        assert_eq!(error.code, "not_found", "方法不匹配应归为 not_found，实得 {}", error.code);

        // ③ 三段式路由里的方法不匹配（structure/apply 只收 POST）。
        let error = service.request("GET", &path, &json!({}))
            .expect_err("structure/apply 用 GET 不该成功");
        assert_eq!(error.code, "not_found", "structure 路由方法不匹配应归为 not_found，实得 {}", error.code);
    }

    #[test]
    fn structure_apply_error_code_stays_invalid_after_route_layer() {
        let scratch = Scratch::new();
        let service = service(&scratch);
        let id = seed_project(&service);

        // 标题全是空格：结构本身能反序列化成功（走得到 store 层），
        // 是业务校验拒绝它。这条与上一条的区别在于「错误来自 store 而非 serde」，
        // 用来证明 From<Error> 的 code 映射在穿过路由层之后没有被污染。
        let body = json!({
            "mode": "append",
            "groups": [{ "title": "   ", "documents": [] }]
        });
        let path = format!("/projects/{id}/structure/apply");
        let error = service.request("POST", &path, &body).expect_err("空标题不该成功");

        assert_eq!(error.code, "invalid", "空标题应归为 invalid，实得 {} / 文案：{}", error.code, error.message);
        // 关键断言：不能是磁盘 / IO 类文案。
        // 一旦 store 层把校验错误包装成 Io，用户会看到「保存到磁盘失败」这种
        // 指向完全相反方向的提示，而实际问题只是没填标题。
        assert!(
            !error.message.contains("磁盘"),
            "空标题的错误文案不该提到磁盘，实得：{}",
            error.message
        );
        assert!(
            !error.message.contains("写入"),
            "空标题的错误文案不该提到写入，实得：{}",
            error.message
        );
    }

    /// 写前上下文包路由（1.8.3）：这条链路上「命中判定 / 上一章结尾 / 章纲 / 祖先链」
    /// 全在 Rust 侧完成，前端只递最新稿。用真作品跑一遍路由，才算验过接线。
    #[test]
    fn ai_context_route_assembles_hits_from_the_project() {
        fn chapter(document_id: &str, paragraphs: &[&str]) -> Value {
            let nodes: Vec<Value> = paragraphs
                .iter()
                .enumerate()
                .map(|(index, text)| {
                    json!({ "id": format!("p{index}"), "type": "paragraph", "content": [{ "text": text }] })
                })
                .collect();
            json!({ "schema_version": 1, "document_id": document_id, "nodes": nodes })
        }

        let scratch = Scratch::new();
        let service = service(&scratch);
        let id = seed_project(&service);
        let add = |title: &str| {
            service
                .request("POST", &format!("/projects/{id}/documents"), &json!({ "title": title }))
                .expect("加章节失败")["id"]
                .as_str()
                .expect("章节没有 id")
                .to_owned()
        };
        let first = add("第一章");
        let second = add("第二章");

        let mut project = Project::open(&scratch.library(), &id).expect("打开作品");
        let generation = project.working(&first).expect("章一").generation;
        project
            .save(
                &first,
                generation,
                &store::new_id(),
                &chapter(&first, &[
                    "雾从三点钟压过来。",
                    "他吹熄了灯。",
                    "脚步声往灯塔去了。",
                    "门缝里挤进雾。",
                    "他数着呼吸。",
                    "第十一下，脚步挪开了。",
                ]),
            )
            .expect("写章一正文");
        let mut chapters = serde_json::Map::new();
        chapters.insert(second.clone(), json!("<p>塔基遇见白鹭</p>"));
        project
            .update_planning(&json!({
                "generation": project.planning().expect("资料")["generation"],
                "content": {
                    "characters": [
                        { "id": "c1", "name": "沈砚", "bio": "", "aliases": [{ "text": "沈先生", "type": "alias" }],
                          "fields": { "背景": "旧船坞守夜人", "性格": "寡言" } },
                        { "id": "c2", "name": "顾雪", "bio": "无关的人", "aliases": [], "fields": {} }
                    ],
                    "settings": [
                        { "id": "s1", "name": "雾港", "content": "港区", "children": [
                            { "id": "s1a", "name": "灯塔区", "content": "雾最浓", "children": [
                                { "id": "s1a1", "name": "塔基水道", "content": "废弃水道，铁门一把旧锁", "children": [] }
                            ] }
                        ] }
                    ],
                    "outline": {
                        "total": "<p>守夜人找灯</p>",
                        "chapters": Value::Object(chapters)
                    }
                }
            }))
            .expect("写资料");

        // 章二正文里只出现「沈砚」和「塔基水道」，「顾雪」全程不露面
        let body = json!({ "text": "沈砚摸到塔基水道口，那道旧锁还挂着。" });
        let packet = service
            .request("POST", &format!("/projects/{id}/documents/{second}/ai-context"), &body)
            .expect("上下文包路由失败");
        let text = packet["text"].as_str().expect("没有 text");

        assert!(text.contains("背景：旧船坞守夜人"), "角色表格字段要进上下文：{text}");
        assert!(text.contains("塔基水道"), "命中的设定要带上：{text}");
        assert!(text.contains("雾港 › 灯塔区"), "设定要带祖先链路径：{text}");
        assert!(!text.contains("顾雪"), "本章没出场的角色不该进上下文：{text}");
        assert!(text.contains("他数着呼吸"), "上一章结尾要带上：{text}");
        assert!(text.contains("塔基遇见白鹭"), "本章章纲要带上：{text}");
        assert!(text.contains("守夜人找灯"), "总纲要带上：{text}");
        assert!(!text.contains("雾从三点钟"), "上一章只取结尾几段，不许整章带入：{text}");
        assert!(!text.contains("他吹熄了灯"), "上一章开头几段不该进来：{text}");
        assert_eq!(packet["stats"]["charactersHit"], 1);
        assert!(packet["stats"]["settingsHit"].as_u64().unwrap() >= 1);

        // 1.9.0：带上下文的 AI 请求（加法路由）—— 资料要真的进了 messages
        let opts = service.ai_handle().context_options();
        let payload = contextual_chat_payload(
            &project, &second, Some("沈砚摸到塔基水道口，那道旧锁还挂着。"),
            &json!({ "messages": [{ "role": "user", "content": "这一章谁出场？" }], "text": "x" }),
            opts.clone(),
        )
        .expect("组包失败");
        let head = payload["messages"][0]["content"].as_str().expect("首条要有内容");
        assert_eq!(payload["messages"][0]["role"], "system", "资料要作为 system 注入：{payload}");
        assert!(head.contains("背景：旧船坞守夜人"), "角色表格字段要进 messages：{head}");
        assert!(head.contains("塔基水道"), "命中设定要进 messages：{head}");
        assert!(!head.contains("顾雪"), "没出场的角色不该进 messages：{head}");
        assert!(payload.get("text").is_none(), "text 只给组包用，不该发给上游：{payload}");
        assert_eq!(payload["messages"][1]["content"], "这一章谁出场？", "调用方的原话不能被动");

        // 首条已是 system：接在它后面，不新插一条，也不覆盖调用方的指令
        let merged = contextual_chat_payload(
            &project, &second, None,
            &json!({ "messages": [
                { "role": "system", "content": "你是校对助手。" },
                { "role": "user", "content": "查错" }
            ] }),
            opts.clone(),
        )
        .expect("组包失败");
        assert_eq!(merged["messages"].as_array().unwrap().len(), 2, "不该多塞一条 system");
        let sys = merged["messages"][0]["content"].as_str().unwrap();
        assert!(sys.starts_with("你是校对助手。"), "原有 system 要保留在最前：{sys}");
        assert!(sys.contains("【本作品资料"), "资料要接在原有 system 之后：{sys}");

        // 空 messages 直接拒，别发出一个没有问题的请求
        assert!(contextual_chat_payload(&project, &second, None, &json!({ "messages": [] }), opts).is_err());
    }

    /// 「导出后在资源管理器里定位」这句只差一个参数，但错法很隐蔽：
    /// 用 `.arg("/select,\"路径\"")` 时 std 会再包一层引号并转义内部的 `"`，
    /// explorer 收不到它要的形状——带空格的路径（中文用户几乎必然）会定位失败，
    /// 而且 spawn 照样返回 Ok，界面上一点提示都没有。
    #[cfg(target_os = "windows")]
    #[test]
    fn reveal_argument_keeps_explorer_shape_for_paths_with_spaces() {
        let arg = select_arg(Path::new(r"C:\Users\1\我的 小说\第一章.docx"));
        assert_eq!(arg, r#"/select,"C:\Users\1\我的 小说\第一章.docx""#);
        assert!(!arg.contains("/select, "), "逗号后不能有空格，explorer 不认");
        assert!(!arg.contains(r#"\""#), "不能出现 std 那层 \\\" 转义");
    }
}
