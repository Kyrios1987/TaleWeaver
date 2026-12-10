use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};

use chrono::{SecondsFormat, Utc};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

mod backup;
pub use backup::{BackupSummary, inspect_backup, restore_backup};
mod package;
pub use package::{inspect_package, restore_package};
mod plugins;
pub use plugins::{change_reference_plugin, installed_plugins};

const MIGRATIONS: &[&str] = &[
    include_str!("../../storage/migrations/001_project.sql"),
    include_str!("../../storage/migrations/002_revision_names.sql"),
    include_str!("../../storage/migrations/003_manuscript_structure.sql"),
    include_str!("../../storage/migrations/004_automatic_history.sql"),
    include_str!("../../storage/migrations/005_writing_workspace.sql"),
    include_str!("../../storage/migrations/006_edit_time.sql"),
    include_str!("../../storage/migrations/007_chapter_goal.sql"),
];

/// 书架状态分组（用户 2026-12-06 定）：未归类 → 挖坑中 → 已完成 → 已弃坑
pub const STATUSES: [&str; 4] = ["未归类", "挖坑中", "已完成", "已弃坑"];

fn valid_status(status: &str) -> bool { STATUSES.contains(&status) }

fn valid_color(color: &str) -> bool {
    color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|c| c.is_ascii_hexdigit())
}

#[derive(Debug, Error)]
pub enum Error {
    #[error("输入无效：{0}")]
    Invalid(&'static str),
    #[error("找不到{0}")]
    Missing(&'static str),
    #[error("作品格式版本较新，当前桌面版无法打开")]
    Unsupported,
    #[error("工作稿已经更新，当前编辑仍在，请复制内容后重新打开")]
    Stale,
    #[error("同一操作编号对应了不同内容，当前编辑仍在")]
    OperationConflict,
    #[error("本地数据无法通过完整性检查")]
    Corrupt,
    #[error("{0}")]
    Ai(String),
    #[error("作品库位置无法切换：{0}")]
    Library(String),
    #[error("无法读取或写入本机文件，请检查磁盘空间与目录权限")]
    Io(#[from] io::Error),
    #[error("数据库暂时无法读写，请检查磁盘空间与作品目录")]
    Database(#[from] rusqlite::Error),
    #[error("作品文件格式无法读取")]
    Json(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectType {
    Novel,
    Film,
    Stage,
    Short,
    Animation,
}

impl ProjectType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Novel => "novel",
            Self::Film => "film",
            Self::Stage => "stage",
            Self::Short => "short",
            Self::Animation => "animation",
        }
    }

    pub fn document_kind(self) -> &'static str {
        match self {
            Self::Novel => "chapter",
            Self::Film => "scene",
            Self::Stage => "scene",
            Self::Short => "episode",
            Self::Animation => "cut",
        }
    }

    pub fn first_document_title(self) -> &'static str {
        // 用户 2026-12-06 定：默认标题带上级前缀（第一卷-第一章 / 第一集-第一场 / 第一集-第一分镜）
        match self {
            Self::Novel => "第一卷-第一章",
            Self::Film => "第一集-第一场",
            Self::Stage => "第一幕-第一场",
            Self::Short => "第一集",
            Self::Animation => "第一集-第一分镜",
        }
    }

    /// 上级分组单位（小说=卷、影视/动漫=集、舞台=幕）；短剧单层，无分组
    pub fn group_label(self) -> Option<&'static str> {
        match self {
            Self::Novel => Some("卷"),
            Self::Film => Some("集"),
            Self::Stage => Some("幕"),
            Self::Animation => Some("集"),
            Self::Short => None,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Manifest {
    project_id: String,
    project_type: ProjectType,
    format_version: i64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    author: Option<String>,
    /// 书架状态分组（未归类 / 挖坑中 / 已完成 / 已弃坑）
    #[serde(default)]
    status: Option<String>,
    /// 封面底色（#RRGGBB）
    #[serde(default, rename = "coverColor")]
    cover_color: Option<String>,
    /// 封面图标编号（见前端 covericons.ts）
    #[serde(default)]
    icon: Option<String>,
    /// 图标颜色（#RRGGBB）
    #[serde(default, rename = "iconColor")]
    icon_color: Option<String>,
    /// 封面图片：作品 assets/ 下的文件名
    #[serde(default, rename = "coverImage")]
    cover_image: Option<String>,
}

#[derive(Serialize)]
pub struct ProjectSummary {
    pub id: String,
    title: String,
    #[serde(rename = "type")]
    kind: Option<ProjectType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(rename = "coverColor", skip_serializing_if = "Option::is_none")]
    cover_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(rename = "iconColor", skip_serializing_if = "Option::is_none")]
    icon_color: Option<String>,
    #[serde(rename = "coverImage", skip_serializing_if = "Option::is_none")]
    cover_image: Option<String>,
    /// 全书当前字数（各章字数之和）
    #[serde(rename = "wordCount")]
    word_count: i64,
    /// 累计实际编辑分钟数
    #[serde(rename = "editMinutes")]
    edit_minutes: i64,
}

#[derive(Serialize)]
pub struct DocumentSummary {
    pub id: String,
    kind: String,
    title: String,
    group_id: Option<String>,
    word_count: Option<i64>,
    /// 已定稿状态：存在 source='manual' 的正式版本即为 true（文档 04/06「定稿 = 状态标记 + 版本动作」）
    finalized: bool,
}

#[derive(Serialize)]
pub struct ManuscriptGroup {
    id: String,
    title: String,
}

impl ManuscriptGroup {
    /// 分组 id。导入时要把章节挂到新建的卷下面，序列化字段在模块外拿不到。
    pub fn id(&self) -> &str {
        &self.id
    }
}

/// `apply_structure` 的请求体，字段名与 §4.3 契约逐字对应。
///
/// `rename_all = "camelCase"` 不是风格偏好。§4.3 的契约是 `looseDocuments` / `rebuild.text`，
/// 少了这行 serde 会按 snake_case 找 `loose_documents` / `rebuild_text`，实测后果：
/// `rebuild` 模式**永远**接不到 text，一律落到「请先选择正文如何处理」——
/// 编译过、测试挂，而且报错文案看起来像用户没选，排查会绕很远。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureRequest {
    /// "append" | "rebuild"
    pub mode: String,
    /// mode = "rebuild" 时必填。用整对象而不是 `Option<String>`：
    /// 契约传的是 `{"rebuild":{"text":"purge"}}`，`Option<String>` 反序列化会直接失败，
    /// 被 `map_err` 吞成「结构写入内容无效」，用户看到的是「内容无效」而不是「没选正文处理方式」。
    #[serde(default)]
    pub rebuild: Option<RebuildSpec>,
    #[serde(default)]
    pub groups: Vec<GroupSpec>,
    /// 短剧等无卷作品：直接挂未归属章
    #[serde(default)]
    pub loose_documents: Vec<DocSpec>,
}

#[derive(Deserialize)]
pub struct RebuildSpec {
    /// "keep" | "purge"
    pub text: String,
}

#[derive(Deserialize)]
pub struct GroupSpec {
    pub title: String,
    #[serde(default)]
    pub documents: Vec<DocSpec>,
}

#[derive(Deserialize)]
pub struct DocSpec {
    pub title: String,
}

#[derive(Serialize)]
pub struct RevisionSummary {
    id: String,
    label: String,
    created_at: String,
    source: String,
}

#[derive(Serialize)]
pub struct Work {
    pub generation: i64,
    pub document: Value,
    pub history: Vec<RevisionSummary>,
    pub recovery: bool,
}

#[derive(Serialize)]
pub struct SaveResult {
    pub generation: i64,
    hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    history_changed: Option<bool>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    history_warning: bool,
}

fn count_text(value: &Value) -> i64 {
    value["nodes"].as_array().into_iter().flatten()
        .flat_map(|block| block["content"].as_array().into_iter().flatten())
        .filter_map(|run| run["text"].as_str())
        .map(|text| text.chars().filter(|ch| !ch.is_whitespace() && *ch != '\u{feff}').count() as i64)
        .sum()
}

// 导出：提取正文段落（标记是 Mark，不进入 text，天然剔除）
// pub(crate)：写前上下文包（ai_context）也要按同一口径取正文，避免两套解析漂移
pub(crate) fn paragraphs(value: &Value) -> Vec<String> {
    value["nodes"].as_array().into_iter().flatten()
        .map(|block| block["content"].as_array().into_iter().flatten()
            .filter_map(|run| run["text"].as_str())
            .collect::<String>())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect()
}

// ===== 分镜元数据（动漫 Cut，1.3.0 T04：四格式导出共用解析层）=====
//
// 文档里出现 storyboard_picture / storyboard_duration 节点才算分镜章；
// 普通小说 / 剧本章返回 None，四路导出行为零变化（逐字节护栏）。

/// 分镜章的图与出入点（从文档节点 attrs 解析）
pub struct StoryboardMeta {
    pub asset: Option<String>,
    pub in_point: String,
    pub out_point: String,
}

/// 节点里有分镜图 / 时长节点才返回 Some
pub fn storyboard_meta(document: &Value) -> Option<StoryboardMeta> {
    let nodes = document["nodes"].as_array()?;
    let picture = nodes.iter().find(|n| n["type"].as_str() == Some("storyboard_picture"));
    let duration = nodes.iter().find(|n| n["type"].as_str() == Some("storyboard_duration"));
    if picture.is_none() && duration.is_none() {
        return None;
    }
    let asset = picture
        .and_then(|n| n["attrs"]["asset"].as_str())
        .map(str::to_owned)
        .filter(|s| !s.is_empty());
    let in_point = duration.and_then(|n| n["attrs"]["in"].as_str()).unwrap_or("").to_owned();
    let out_point = duration.and_then(|n| n["attrs"]["out"].as_str()).unwrap_or("").to_owned();
    Some(StoryboardMeta { asset, in_point, out_point })
}

/// 时长文案（四格式统一）：有任一出入点才输出，与版本对比摘要口径一致
pub fn duration_text(in_point: &str, out_point: &str) -> Option<String> {
    if in_point.is_empty() && out_point.is_empty() {
        return None;
    }
    let show = |s: &str| if s.is_empty() { "—".to_owned() } else { s.to_owned() };
    Some(format!("时长：入点 {} · 出点 {}", show(in_point), show(out_point)))
}

/// 分镜图文件是否真实可用（名字合法 + 文件存在）；缺失时导出退化占位不失败
fn asset_available(assets: &Path, name: &str) -> bool {
    valid_asset_name(name) && assets.join(name).is_file()
}

fn export_txt(sections: &[(String, Value)]) -> String {
    let mut out = String::new();
    for (title, doc) in sections {
        out.push_str(title);
        out.push_str("\n\n");
        let meta = storyboard_meta(doc);
        if meta.is_some() {
            // txt 无图可嵌：占位一行（图缺失 / 未设置同样占位）
            out.push_str("［分镜图］\n\n");
        }
        for p in paragraphs(doc) {
            out.push_str(&p);
            out.push_str("\n\n");
        }
        if let Some(meta) = meta {
            if let Some(line) = duration_text(&meta.in_point, &meta.out_point) {
                out.push_str(&line);
                out.push_str("\n\n");
            }
        }
    }
    out
}

/// md 导出。`assets` = (作品 assets 目录, 图片相对引用前缀)：
/// 单文件导出前缀是「{文件名}.assets」（Typora 约定），整本 zip 是「images」/「../images」。
/// 图文件缺失时退化为「［分镜图］」占位文本，导出不失败。
fn export_md(sections: &[(String, Value)], assets: Option<(&Path, &str)>) -> String {
    let mut out = String::new();
    for (title, doc) in sections {
        out.push_str("## ");
        out.push_str(title);
        out.push_str("\n\n");
        let meta = storyboard_meta(doc);
        if let Some(meta) = &meta {
            let linked = meta.asset.as_deref().and_then(|name| {
                let (dir, prefix) = assets?;
                asset_available(dir, name).then(|| format!("![分镜图]({prefix}/{name})"))
            });
            out.push_str(&linked.unwrap_or_else(|| "［分镜图］".to_owned()));
            out.push_str("\n\n");
        }
        for p in paragraphs(doc) {
            out.push_str(&p);
            out.push_str("\n\n");
        }
        if let Some(meta) = meta {
            if let Some(line) = duration_text(&meta.in_point, &meta.out_point) {
                out.push_str(&line);
                out.push_str("\n\n");
            }
        }
    }
    out
}

/// 收集若干文档里真实可用的分镜图文件名（去重、保持出现顺序），供 md 附图落盘 / zip images/ 用
fn collect_md_assets(assets: &Path, docs: impl Iterator<Item = Value>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for doc in docs {
        if let Some(meta) = storyboard_meta(&doc) {
            if let Some(name) = meta.asset {
                if asset_available(assets, &name) && seen.insert(name.clone()) {
                    out.push(name);
                }
            }
        }
    }
    out
}

/// zip 内部条目名：在文件名清洗基础上再挡掉 "." / ".."（防止解压时逃出目标目录）
fn safe_entry_name(s: &str) -> String {
    let cleaned = sanitize_filename(s);
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() { "未命名".to_string() } else { trimmed.to_string() }
}

fn sanitize_filename(s: &str) -> String {
    s.chars().map(|c| match c {
        '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
        _ => c,
    }).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    TemporaryWritten,
    ObjectPublished,
    WorkCommitted,
    RevisionPending,
}

struct Receipt {
    kind: String,
    document: String,
    generation: i64,
    hash: String,
    saved_generation: Option<i64>,
    revision: Option<String>,
}

pub struct Project {
    id: String,
    root: PathBuf,
    manifest: Manifest,
    template: Option<String>,
    db: Connection,
    branch: String,
}

pub fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id)
}

pub fn new_id() -> String { Uuid::new_v4().to_string() }

fn now() -> String { Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true) }

// 标题若以「所属分组名-」开头，去掉这截与分组标题重复的前缀（导出 / 预览 / 文件名统一用去掉后的标题）
// 用户 2026-12-06 定：默认标题带上级前缀（第一卷-第一章），但成稿里不再重复一遍
fn strip_group_prefix(group: Option<&str>, title: &str) -> String {
    match group {
        Some(name) => title.strip_prefix(&format!("{name}-")).unwrap_or(title).to_owned(),
        None => title.to_owned(),
    }
}

pub fn blank_document(id: &str) -> Value {
    json!({"schema_version": 1, "document_id": id, "nodes": []})
}

// ===== 作品附件（动漫分镜图等，文档 00 第 4 节 / 06 第 3.1 节）=====
//
// 图片复制进作品目录的 assets/ 下，跟着作品走；正文里只记文件名。

const ASSET_LIMIT: u64 = 20 * 1024 * 1024;

pub fn valid_asset_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name != "."
        && name != ".."
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

/// 把本地图片复制进作品库，返回库内文件名。
pub fn import_asset(projects: &Path, id: &str, source: &Path) -> Result<String> {
    let root = root(projects, id)?;
    if !root.join("project.json").try_exists()? { return Err(Error::Missing("该作品")); }
    let extension = source.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase)
        .filter(|e| matches!(e.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp"))
        .ok_or(Error::Invalid("只支持 png / jpg / jpeg / webp / gif / bmp 图片"))?;
    let size = fs::metadata(source).map_err(|_| Error::Missing("要导入的图片"))?.len();
    if size == 0 { return Err(Error::Invalid("图片是空文件")); }
    if size > ASSET_LIMIT { return Err(Error::Invalid("图片超过 20 MB 上限")); }
    let assets = root.join("assets");
    fs::create_dir_all(&assets)?;
    let name = format!("{}.{}", new_id(), extension);
    fs::copy(source, assets.join(&name)).map_err(|_| Error::Missing("要导入的图片"))?;
    Ok(name)
}

/// 标准 base64 编码（附件读出用，避免为一个小功能引入额外依赖）。
fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

/// 读出作品库里的图片，返回 data URL（前端直接用于 <img>）。
pub fn read_asset(projects: &Path, id: &str, name: &str) -> Result<String> {
    if !valid_asset_name(name) { return Err(Error::Invalid("图片名无效")); }
    let path = root(projects, id)?.join("assets").join(name);
    let bytes = fs::read(&path).map_err(|_| Error::Missing("该图片"))?;
    if bytes.len() as u64 > ASSET_LIMIT { return Err(Error::Invalid("图片超过 20 MB 上限")); }
    let mime = match name.rsplit('.').next().unwrap_or_default() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => return Err(Error::Invalid("只支持 png / jpg / jpeg / webp / gif / bmp 图片")),
    };
    Ok(format!("data:{};base64,{}", mime, base64(&bytes)))
}

/// 读出任意本地图片为 data URL（新建作品时预览封面用：此时作品目录还不存在，无法先导入）。
pub fn preview_image(source: &Path) -> Result<String> {
    let extension = source.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase)
        .filter(|e| matches!(e.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp"))
        .ok_or(Error::Invalid("只支持 png / jpg / jpeg / webp / gif / bmp 图片"))?;
    let size = fs::metadata(source).map_err(|_| Error::Missing("要预览的图片"))?.len();
    if size == 0 { return Err(Error::Invalid("图片是空文件")); }
    if size > ASSET_LIMIT { return Err(Error::Invalid("图片超过 20 MB 上限")); }
    let bytes = fs::read(source).map_err(|_| Error::Missing("要预览的图片"))?;
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/bmp",
    };
    Ok(format!("data:{};base64,{}", mime, base64(&bytes)))
}

fn root(projects: &Path, id: &str) -> Result<PathBuf> {
    if !valid_id(id) { return Err(Error::Missing("该作品")); }
    Ok(projects.join(id))
}

fn summarize(id: String, manifest: Manifest, totals: (i64, i64)) -> ProjectSummary {
    ProjectSummary {
        id,
        title: if manifest.title.is_empty() { "未命名作品".into() } else { manifest.title },
        kind: Some(manifest.project_type),
        author: manifest.author,
        status: manifest.status,
        cover_color: manifest.cover_color,
        icon: manifest.icon,
        icon_color: manifest.icon_color,
        cover_image: manifest.cover_image,
        word_count: totals.0,
        edit_minutes: totals.1,
    }
}

/// 书架列表用的汇总：全书字数 + 累计编辑分钟数。只读打开，失败一律按 0 处理。
fn project_totals(root: &Path) -> (i64, i64) {
    let Ok(db) = open_database(&root.join("database/project.db"), OpenFlags::SQLITE_OPEN_READ_ONLY) else { return (0, 0) };
    let words = db.query_row("SELECT coalesce(sum(count), 0) FROM manuscript_counts", [], |row| row.get::<_, i64>(0)).unwrap_or(0);
    let minutes = db.query_row("SELECT coalesce(sum(minutes), 0) FROM edit_time", [], |row| row.get::<_, i64>(0)).unwrap_or(0);
    (words, minutes)
}

pub fn list(projects: &Path) -> Result<Vec<ProjectSummary>> {
    let mut results = Vec::new();
    for entry in fs::read_dir(projects)? {
        let entry = entry?;
        let id = entry.file_name().to_string_lossy().into_owned();
        if !valid_id(&id) || !entry.file_type()?.is_dir() { continue; }
        match read_manifest(&entry.path()) {
            Ok(manifest) => results.push(summarize(id, manifest, project_totals(&entry.path()))),
            Err(Error::Io(error)) if error.kind() == io::ErrorKind::NotFound => {},
            Err(_) => results.push(ProjectSummary {
                id, title: "需要检查的作品".into(), kind: None, author: None, status: None,
                cover_color: None, icon: None, icon_color: None, cover_image: None, word_count: 0, edit_minutes: 0,
            }),
        }
    }
    results.sort_by(|a, b| a.title.cmp(&b.title).then(a.id.cmp(&b.id)));
    Ok(results)
}

fn read_manifest(path: &Path) -> Result<Manifest> {
    Ok(serde_json::from_slice(&fs::read(path.join("project.json"))?)?)
}

/// 删除作品：二次确认后物理删除整部作品目录（用户 2026-12-07 定：无回收站设计）。
/// 先确认是有效作品（存在 project.json），避免误删非作品目录。
pub fn delete_project(projects: &Path, id: &str) -> Result<()> {
    let source = root(projects, id)?;
    read_manifest(&source)?;
    fs::remove_dir_all(&source)?;
    Ok(())
}

fn open_database(path: &Path, flags: OpenFlags) -> Result<Connection> {
    #[cfg(windows)]
    let db = {
        let parent = path.parent().ok_or(Error::Corrupt)?;
        let filename = path.file_name().ok_or(Error::Corrupt)?;
        let path = fs::canonicalize(parent)?.join(filename);
        Connection::open_with_flags_and_vfs(path, flags, "win32-longpath")?
    };
    #[cfg(not(windows))]
    let db = Connection::open_with_flags(path, flags)?;
    Ok(db)
}

fn connect(root: &Path, create: bool) -> Result<Connection> {
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
    if create { flags |= OpenFlags::SQLITE_OPEN_CREATE; }
    let mut db = open_database(&root.join("database/project.db"), flags)?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;")?;
    migrate(&mut db)?;
    Ok(db)
}

fn migrate(db: &mut Connection) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: usize = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > MIGRATIONS.len() { return Err(Error::Unsupported); }
    for (index, sql) in MIGRATIONS.iter().enumerate().skip(version) {
        let version = index + 1;
        tx.execute_batch(sql)?;
        tx.execute("INSERT INTO migration_history VALUES (?1, ?2)", params![version, now()])?;
        tx.pragma_update(None, "user_version", version)?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
pub fn create(projects: &Path, kind: ProjectType, title: String) -> Result<ProjectSummary> {
    create_with(projects, kind, title, &Value::Null)
}

/// 新建作品，并写入书架元数据（作者 / 状态 / 封面底色 / 图标 / 图标色）。
/// 封面图片不在这里处理：作品目录建好后才能把图片复制进 assets/，由前端随后 PATCH。
pub fn create_with(projects: &Path, kind: ProjectType, title: String, meta: &Value) -> Result<ProjectSummary> {
    create_named(projects, &new_id(), kind, title, meta)
}

/// 建作品的实际实现（id 由调用方给，测试才能钉住「失败后不留半成品」）。
///
/// 半成品目录的风险不在它自己：`.{id}.creating` 是点开头，`list()` 看不见，
/// 用户也删不到（不在书架里）——建作品失败几次就在作品库根下攒几个看不见的残骸，
/// 每个都带着一个 200 KB 的 project.db。所以**任何一步失败都要把它删掉**。
fn create_named(projects: &Path, id: &str, kind: ProjectType, title: String, meta: &Value) -> Result<ProjectSummary> {
    let staging = projects.join(format!(".{id}.creating"));
    let mut manifest = Manifest {
        project_id: id.to_owned(), project_type: kind, format_version: 1, title, author: None,
        status: None, cover_color: None, icon: None, icon_color: None, cover_image: None,
    };
    apply_meta(&mut manifest, meta)?;
    fs::create_dir(&staging)?;
    let initialize = || -> Result<()> {
        fs::create_dir(staging.join("database"))?;
        fs::create_dir_all(staging.join("history/objects"))?;
        let mut db = connect(&staging, true)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO project_info VALUES (1, ?1, ?2, 1, NULL)", params![id, kind.as_str()])?;
        tx.execute("INSERT INTO branches VALUES (?1, 'main', 1)", [new_id()])?;
        // 新建作品自动带上级分组（第一卷 / 第一集 / 第一幕），首篇归入其中；短剧单层不建分组
        let first_group = kind.group_label().map(|label| {
            let group_id = new_id();
            tx.execute("INSERT INTO manuscript_groups (id, title, sort_order) VALUES (?1, ?2, 0)",
                params![group_id, format!("第一{label}")]).map(|_| group_id)
        }).transpose()?;
        tx.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES (?1, NULL, ?2, ?3, 0, ?4)",
            params![new_id(), kind.document_kind(), kind.first_document_title(), first_group])?;
        tx.commit()?;
        drop(db);
        let mut file = OpenOptions::new().create_new(true).write(true).open(staging.join("project.json"))?;
        file.write_all(&serde_json::to_vec(&manifest)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&staging, projects.join(id))?;
        Ok(())
    };
    if let Err(error) = initialize() {
        // 删不掉也不能盖掉真正的错误：用户要看到的是「建不出来」的原因
        let _ = fs::remove_dir_all(&staging);
        return Err(error);
    }
    Ok(summarize(id.to_owned(), manifest, (0, 0)))
}

/// 把界面传来的作品元数据写进 manifest（只认出现过的键；null / 空串 = 清空）。
fn apply_meta(manifest: &mut Manifest, meta: &Value) -> Result<()> {
    let text = |key: &str| meta.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    if meta.get("author").is_some() {
        manifest.author = text("author").filter(|a| a.chars().count() <= 50).map(str::to_owned);
    }
    if meta.get("status").is_some() {
        manifest.status = match text("status") {
            None => None,
            Some(status) if valid_status(status) => Some(status.to_owned()),
            Some(_) => return Err(Error::Invalid("作品状态不在可选范围内")),
        };
    }
    if meta.get("coverColor").is_some() {
        manifest.cover_color = match text("coverColor") {
            None => None,
            Some(color) if valid_color(color) => Some(color.to_owned()),
            Some(_) => return Err(Error::Invalid("封面底色需为 #RRGGBB 格式")),
        };
    }
    if meta.get("iconColor").is_some() {
        manifest.icon_color = match text("iconColor") {
            None => None,
            Some(color) if valid_color(color) => Some(color.to_owned()),
            Some(_) => return Err(Error::Invalid("图标颜色需为 #RRGGBB 格式")),
        };
    }
    if meta.get("icon").is_some() {
        manifest.icon = match text("icon") {
            None => None,
            Some(icon) if icon.len() <= 40 && icon.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') => Some(icon.to_owned()),
            Some(_) => return Err(Error::Invalid("封面图标编号无效")),
        };
    }
    if meta.get("coverImage").is_some() {
        manifest.cover_image = match text("coverImage") {
            None => None,
            Some(name) if valid_asset_name(name) => Some(name.to_owned()),
            Some(_) => return Err(Error::Invalid("封面图片文件名无效")),
        };
    }
    Ok(())
}

impl Project {
    pub fn open(projects: &Path, id: &str) -> Result<Self> {
        let root = root(projects, id)?;
        let manifest = read_manifest(&root).map_err(|error| match error {
            Error::Io(ref e) if e.kind() == io::ErrorKind::NotFound => Error::Missing("该作品"),
            other => other,
        })?;
        if manifest.format_version != 1 { return Err(Error::Unsupported); }
        let db = connect(&root, false)?;
        let (project_id, kind, format, template): (String, String, i64, Option<String>) = db.query_row(
            "SELECT id, project_type, format_version, script_template FROM project_info WHERE singleton = 1", [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
        if project_id != manifest.project_id || kind != manifest.project_type.as_str() || format != manifest.format_version {
            return Err(Error::Corrupt);
        }
        let branch = db.query_row("SELECT id FROM branches WHERE is_main = 1", [], |row| row.get(0))?;
        Ok(Self { id: id.into(), root, manifest, template, db, branch })
    }

    pub fn details(&self) -> Result<Value> {
        // goal_words 列（迁移 007）自 1.2.0 起闲置：单章目标覆盖已取消，一律按前端全局目标算
        //
        // 1.8.4：排序必须带卷序。原来只有 `ORDER BY d.sort_order, d.id`，
        // 而 `sort_order` 是**卷内**计数、不同卷可以撞号（第一卷第一章和某个未分卷章节都是 0）。
        // 撞号之后由 `d.id` 兜底，而 id 是随机串——于是同一份库两次读出来的顺序可以不同。
        // 表现：① 章节目录偶尔换个顺序；② AI 上下文包把「上一章」认成了另一卷的章节。
        // 现在按 UI 真实的渲染顺序排：卷序（未分卷排最后）→ 卷内序 → id。
        let mut select = self.db.prepare("SELECT d.id, d.kind, d.title, d.group_id, c.count,
            a.object_hash,
            EXISTS(SELECT 1 FROM revisions r WHERE r.branch_id = ?1 AND r.document_id = d.id AND r.source = 'manual') AS finalized
            FROM documents d
            LEFT JOIN manuscript_groups g ON g.id = d.group_id
            LEFT JOIN manuscript_counts c ON c.document_id = d.id AND c.branch_id = ?1
            LEFT JOIN autosave_state a ON a.document_id = d.id AND a.branch_id = ?1
            ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id")?;
        let rows = select.query_map([&self.branch], |row| Ok((DocumentSummary {
            id: row.get(0)?, kind: row.get(1)?, title: row.get(2)?, group_id: row.get(3)?, word_count: row.get(4)?,
            finalized: row.get::<_, i64>(6)? != 0,
        }, row.get::<_, Option<String>>(5)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut documents = Vec::with_capacity(rows.len());
        for (mut document, hash) in rows {
            if document.word_count.is_none() {
                document.word_count = match hash {
                    None => Some(0),
                    Some(hash) => read_content(&self.root, &hash).ok()
                        .and_then(|bytes| serde_json::from_slice(&bytes).ok()).map(|value| count_text(&value)),
                };
                if let Some(count) = document.word_count {
                    self.db.execute("INSERT OR IGNORE INTO manuscript_counts VALUES (?1, ?2, ?3)",
                        params![self.branch, document.id, count])?;
                }
            }
            documents.push(document);
        }
        let mut groups = self.db.prepare("SELECT id, title FROM manuscript_groups ORDER BY sort_order, id")?;
        let groups = groups.query_map([], |row| Ok(ManuscriptGroup { id: row.get(0)?, title: row.get(1)? }))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({"id": self.id, "title": self.manifest.title, "author": self.manifest.author, "type": self.manifest.project_type,
            "status": self.manifest.status, "coverColor": self.manifest.cover_color, "icon": self.manifest.icon,
            "iconColor": self.manifest.icon_color, "coverImage": self.manifest.cover_image,
            "template": self.template, "documents": documents, "groups": groups}))
    }

    // 更新作品信息：只改 patch 里出现过的键（书名 / 作者 / 状态 / 封面底色 / 图标 / 图标色 / 封面图片）
    pub fn update_project_info(&mut self, patch: &Value) -> Result<()> {
        if let Some(title) = patch.get("title").and_then(Value::as_str) {
            let title = title.trim();
            if title.is_empty() { return Err(Error::Invalid("请输入名称")); }
            if title.chars().count() > 100 { return Err(Error::Invalid("名称最多 100 个字符")); }
            self.manifest.title = title.to_owned();
        }
        apply_meta(&mut self.manifest, patch)?;
        let path = self.root.join("project.json");
        let mut file = OpenOptions::new().write(true).truncate(true).open(&path)?;
        file.write_all(&serde_json::to_vec(&self.manifest)?)?;
        file.sync_all()?;
        Ok(())
    }

    /// 累计实际编辑时长（分钟）。前端每满 1 分钟活跃时间上报一次。
    pub fn add_edit_minutes(&self, day: &str, minutes: i64) -> Result<i64> {
        let valid_day = day.len() == 10 && day.chars().enumerate().all(|(i, c)| match i {
            4 | 7 => c == '-',
            _ => c.is_ascii_digit(),
        }) && matches!(day[5..7].parse::<u32>(), Ok(m) if (1..=12).contains(&m))
            && matches!(day[8..10].parse::<u32>(), Ok(d) if (1..=31).contains(&d));
        if !valid_day { return Err(Error::Invalid("日期格式应为 YYYY-MM-DD")); }
        if !(1..=60).contains(&minutes) { return Err(Error::Invalid("单次上报的编辑时长需在 1~60 分钟之间")); }
        self.db.execute(
            "INSERT INTO edit_time (day, minutes) VALUES (?1, ?2) ON CONFLICT(day) DO UPDATE SET minutes = minutes + excluded.minutes",
            params![day, minutes])?;
        self.edit_minutes()
    }

    pub fn edit_minutes(&self) -> Result<i64> {
        Ok(self.db.query_row("SELECT coalesce(sum(minutes), 0) FROM edit_time", [], |row| row.get(0))?)
    }

    pub fn add_group(&mut self, title: String) -> Result<ManuscriptGroup> {
        let id = new_id();
        self.db.execute("INSERT INTO manuscript_groups SELECT ?1, ?2, coalesce(max(sort_order), -1) + 1 FROM manuscript_groups",
            params![id, title])?;
        Ok(ManuscriptGroup { id, title })
    }

    pub fn add_document(&mut self, title: String, group_id: Option<&str>) -> Result<DocumentSummary> {
        let id = new_id();
        let kind = self.manifest.project_type.document_kind();
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_group(&tx, group_id)?;
        tx.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id)
            SELECT ?1, NULL, ?2, ?3, coalesce(max(sort_order), -1) + 1, ?4 FROM documents WHERE group_id IS ?4",
            params![id, kind, title, group_id])?;
        tx.commit()?;
        Ok(DocumentSummary { id, kind: kind.into(), title, group_id: group_id.map(str::to_owned), word_count: Some(0), finalized: false })
    }

    /// 批量写入卷章结构（D-1 清空重建 / P0-15 转大纲的唯一写入口）。
    ///
    /// 为什么是批量：现有逐章路径 = N 次 `Project::open` + N 个独立事务（`service.rs` 每次
    /// 请求重开库）。200 章 = 200 次开库。本函数 = 1 次开库 + 1 个事务，且结构层获得
    /// DB 级原子性（D-3 担心的「卷建好了章没建完」在事务层不可能发生）。
    /// 实测（release，200 章 / 20 卷 / 1000 revision / 200 对象 / 每个 20 KB）：
    /// purge + 重建 200 章 = **595 ms**（含 200 个文件删除），`foreign_key_check` 无违规。
    ///
    /// 只碰 `manuscript_groups` / `documents` 及其 6 张从表 + `content_objects`。
    /// **绝不碰** `project_info` / `migration_history` / `branches` / `edit_time` /
    /// `writing_days` / `planning_state`（后者的 outline 子树由前端 `saveConversion` 负责，见 §11.3）。
    /// `mindmaps` 也不碰 —— 它只归脑图窗，这里连读都不读。
    pub fn apply_structure(&mut self, req: StructureRequest) -> Result<Value> {
        // ---- 入参校验：宁可整批拒绝，也不要写一半 ----
        let purge = match req.mode.as_str() {
            "append" => false,
            "rebuild" => match req.rebuild.as_ref().map(|spec| spec.text.as_str()) {
                // D-1：不允许隐含默认值，必须由用户在弹框里当场选
                Some("purge") => true,
                Some("keep") => false,
                _ => return Err(Error::Invalid("请先选择正文如何处理")),
            },
            _ => return Err(Error::Invalid("玩法无效")),
        };
        let rebuild = req.mode == "rebuild";
        // check_title 必须在第一条 INSERT 之前（§11.4.4 第 7 条）：两个 title 列都有
        // CHECK (length(trim(title)) > 0)，校验挪到 INSERT 之后会被 SQLite 拦成
        // Error::Database →「数据库暂时无法读写，请检查磁盘空间与作品目录」，
        // 把「某个卷名是空的」误导成「磁盘满了」。
        for group in &req.groups {
            check_title(&group.title)?;
            for doc in &group.documents {
                check_title(&doc.title)?;
            }
        }
        for doc in &req.loose_documents {
            check_title(&doc.title)?;
        }

        let kind = self.manifest.project_type.document_kind();

        // ---- 事务开始 ----
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let mut removed_groups: i64 = 0;
        let mut removed_documents: i64 = 0;
        let mut released_documents: i64 = 0;

        if rebuild {
            removed_groups =
                tx.query_row("SELECT count(*) FROM manuscript_groups", [], |row| row.get(0))?;

            if purge {
                removed_documents = tx.query_row("SELECT count(*) FROM documents", [], |row| row.get(0))?;

                // ============================================================
                // ⚠️ 顺序是硬约束，7 条语句不可调换。
                //    实测（真实 migration DDL，PRAGMA foreign_keys = ON，
                //    脚本 tests/verify-fk-accident-model-180.py）：
                //      · Project::open 的连接初始化显式开了外键，别指望「默认关闭」
                //      · 7 张外键表全无 ON DELETE CASCADE（grep -ci CASCADE storage/migrations/*.sql = 0）
                //      · 顺序错 → IntegrityError → 整批回滚 → apply_structure 全失败
                //
                //    反向拓扑（按入边逐个拆）：
                //      operation_receipts → revisions：回执有复合外键
                //        (branch_id, document_id, revision_id) 指向 revisions 三元组
                //        （001_project.sql 的 operation_receipts 建表语句）。
                //        **回执不先清，删 revisions 就会失败** —— 这是 revisions 的两条入边之一。
                //      branch_heads → revisions：同样是 (branch_id, document_id, revision_id)
                //        三元组引用。这是 revisions 的第二条入边。
                //      revisions / history_baselines / manuscript_counts / autosave_state
                //        → documents：四张表都引用 documents(id)，必须都在 documents 之前删。
                //    → 所以 revisions 有**两条**入边（回执 + 分支头），不是一条。
                //
                //    为什么是「整表 DELETE」而不是「逐章循环」，三个理由：
                //    ① purge 的语义就是删光全部章节，整表删与逐章删结果**实测完全等价**
                //       （3 卷 12 章：逐章 84 条语句 vs 整表 7 条，两版 docs/rev/heads/auto/
                //        rec/base/counts 全部为 0，fk_check 均无违规）
                //    ② documents.parent_id 自引用 documents(id)：逐条按 id 删时父先于子删
                //       → FOREIGN KEY constraint failed（实测 父→子→孙 失败 / 孙→子→父 成功）。
                //       整表单条 DELETE 由 SQLite 内部一次处理完，与层级深度无关
                //       （实测 3 层父子嵌套 + 24 条成链 revision，不清 parent_id 也成功）。
                //       这就是不必写 `UPDATE documents SET parent_id = NULL` 的原因。
                //       ⚠️ revisions.parent_id 也是自引用，而且**真实库里就已成链**：
                //       演示库的「第一卷-第二章」有 6 代 revision 链。所以「逐条按 created_at
                //       升序删」在当前真实库上就当场失败，不是「将来有父子结构才会失败」。
                //    ③ 200 章时语句数从「约 1400 条」（按每章 7 条外推，未逐条实测）降到 7 条。
                //
                //    不要加 `branch_id = ?1` 过滤（delete_group 有，这里不能抄）：
                //    delete_group 删「某分支下的某卷」，带 branch 对；这里删的是**整章**。
                //    实测双分支库：带过滤 ❌ FOREIGN KEY constraint failed / 不带 ✅ 成功。
                //
                //    ⚠️ 这背后还藏着一个 delete_group 现存的隐患，是本函数坚持整表删的
                //    **第三个理由**（前两个：自引用层级、语句数）：
                //      delete_group 里先
                //        `DELETE FROM revisions WHERE branch_id = ?1 AND document_id = ?2`
                //      再
                //        `DELETE FROM documents WHERE id = ?1`      ← 没有 branch 列可带
                //      documents 表物理上没有 branch 列，所以「删整章」这个动作**做不到**
                //      按分支过滤 —— 一旦真的存在第二分支，删章后别的分支的 revision 就成孤儿。
                //      真实库只有 1 个分支，这个隐患从未暴露。
                //      本函数用整表 `DELETE FROM revisions` 绕开了整个问题；将来谁想把它
                //      「优化」成逐章删，就会把这个隐患引进来。
                // ============================================================
                tx.execute("DELETE FROM operation_receipts", [])?;
                tx.execute("DELETE FROM branch_heads", [])?;
                tx.execute("DELETE FROM revisions", [])?;
                tx.execute("DELETE FROM history_baselines", [])?;
                tx.execute("DELETE FROM manuscript_counts", [])?;
                tx.execute("DELETE FROM autosave_state", [])?;
                tx.execute("DELETE FROM documents", [])?;
            } else {
                // keep：正文一条不删，只把**卷内**章节释放到「未归属」末尾。
                //
                // ⚠️ 三个条件缺一不可，全部实测（脚本 tests/verify-fk-accident-model-180.py）：
                //   `WHERE d.group_id IS NOT NULL`：只取卷内章。少了它，**已有的未归属章
                //     会被一起重排** —— 实测原有未归属章 sort 0/1 被推到 2/3，
                //     用户左栏顺序被无端改动，且与本次操作毫无关系。
                //   `ORDER BY g.sort_order, d.sort_order`：排序必须带卷序。只用 d.sort_order
                //     会把「各卷的第 1 章」聚到一起 —— 实测 2 卷各 2 章出
                //     A-1,B-1,A-2,B-2 交错，卷内顺序丢失。
                //     ⚠️ 反例（最容易被后人踩，因为**看起来完全合理**）：QA 复核时建议过
                //     `WHERE d.group_id IS NOT NULL ORDER BY d.sort_order, id`（去掉 JOIN 排序）。
                //     这条 SQL 少了一个 join 条件、读起来更简单，但实测输出
                //     `['a1','b1','dirty','a2','b2']` —— 卷内被别的卷的章和脏数据割开。
                //     卷内顺序是用户左栏看到的东西，乱了不报错，只是「怎么跟我想的不一样」。
                //   `LEFT JOIN` + `coalesce(g.sort_order, 2147483647)`：不能用 JOIN。
                //     若 group_id 非空但卷不存在（历史脏数据，外键曾被关掉就能产生），
                //     JOIN 会把这条章丢掉，释放后它仍指着已删的卷 → group_id 悬空。
                //     实测：JOIN 漏 1 条且 group_id 悬空；LEFT JOIN + coalesce(大数) 兜住，排最后。
                let grouped: Vec<String> = {
                    let mut stmt = tx.prepare(
                        "SELECT d.id FROM documents AS d
                         LEFT JOIN manuscript_groups AS g ON g.id = d.group_id
                         WHERE d.group_id IS NOT NULL
                         ORDER BY coalesce(g.sort_order, 2147483647), d.sort_order, d.id",
                    )?;
                    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                };
                // 接到现有「未归属」章节之后，保持卷内原有顺序
                // （与 delete_group 的 else 释放分支同口径：先取 max(sort_order)+1 当基准，再逐条接到后面）
                let base: i64 = tx.query_row(
                    "SELECT coalesce(max(sort_order), -1) + 1 FROM documents WHERE group_id IS NULL",
                    [],
                    |row| row.get(0),
                )?;
                for (index, doc) in grouped.iter().enumerate() {
                    tx.execute(
                        "UPDATE documents SET group_id = NULL, sort_order = ?2 WHERE id = ?1",
                        params![doc, base + index as i64],
                    )?;
                }
                released_documents = grouped.len() as i64;
            }
            // 卷全删（purge / keep 都要删：keep 的语义就是「卷没了，章变未归属」）
            tx.execute("DELETE FROM manuscript_groups", [])?;
        }

        // ---- 建新卷 / 新章（purge / keep / append 共用）----
        let mut out_groups: Vec<Value> = Vec::with_capacity(req.groups.len());
        for group in &req.groups {
            let group_id = new_id();
            // sort_order 由表内 max+1 递增，与 add_group 一致
            tx.execute(
                "INSERT INTO manuscript_groups SELECT ?1, ?2, coalesce(max(sort_order), -1) + 1 FROM manuscript_groups",
                params![group_id, group.title.trim()],
            )?;
            let mut out_docs: Vec<Value> = Vec::with_capacity(group.documents.len());
            for doc in &group.documents {
                let doc_id = new_id();
                // 每卷独立计 sort_order；与 add_document 完全同一条 SQL
                tx.execute(
                    "INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id)
                     SELECT ?1, NULL, ?2, ?3, coalesce(max(sort_order), -1) + 1, ?4
                     FROM documents WHERE group_id IS ?4",
                    params![doc_id, kind, doc.title.trim(), group_id],
                )?;
                out_docs.push(json!({ "id": doc_id, "title": doc.title.trim() }));
            }
            out_groups.push(json!({ "id": group_id, "title": group.title.trim(), "documents": out_docs }));
        }

        let mut out_loose: Vec<Value> = Vec::with_capacity(req.loose_documents.len());
        for doc in &req.loose_documents {
            let doc_id = new_id();
            tx.execute(
                "INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id)
                 SELECT ?1, NULL, ?2, ?3, coalesce(max(sort_order), -1) + 1, NULL
                 FROM documents WHERE group_id IS NULL",
                params![doc_id, kind, doc.title.trim()],
            )?;
            out_loose.push(json!({ "id": doc_id, "title": doc.title.trim() }));
        }

        // ---- 内容对象回收（只在 purge 时做）----
        // ⚠️ 必须在同一事务内、且必须在删完 documents 之后。keep 模式一个对象都不该变孤儿，
        //    所以完全不进这段。
        let garbage: Vec<String> = if purge {
            let hashes = collect_garbage(&tx)?;
            for hash in &hashes {
                tx.execute("DELETE FROM content_objects WHERE hash = ?1", [hash])?;
            }
            hashes
        } else {
            Vec::new()
        };

        tx.commit()?; // ← 到此结构层原子性达成

        // ---- 对象实体文件删除：必须在 commit 之后 ----
        //
        // ⚠️ 这一处**故意**与 store.rs 里那个单对象 GC 块的写法不同。不是疏忽，是实测结论：
        //
        //   store.rs 的做法是「事务内先把字节读住 → 删表行 → 删文件 → commit 失败则用预读
        //   字节复原」。对单对象（一次删 1 个）没问题。**批量场景下它是错的**：
        //
        //   实测（1000 个对象 × 20 KB，模拟长篇）：
        //     · 事务内预读+删文件 = 8135 ms，峰值额外内存 20 MB（全部对象字节驻留）
        //     · 先 commit 再删文件 = 595 ms，峰值额外内存 ≈ 0
        //     差 13.7 倍。而且 commit 失败时：
        //       事务内删 → 回滚后表行 10 条都在，文件却已删光 → 表与文件不一致（数据损坏）
        //       先 commit 后删 → 文件一个都没动 → 天然一致，不需要任何复原逻辑
        //
        //   结论：**批量删除必须放到 commit 之后**。commit 失败时文件原封不动，
        //   回滚后表与文件自然对得上；commit 成功后删失败只留无害孤儿
        //   （表行已删，备份按 content_objects 清单复制，见 store/backup.rs 的 object_hashes），
        //   忽略错误即可。
        let objects_dir = self.root.join("history/objects");
        for hash in &garbage {
            let _ = fs::remove_file(objects_dir.join(format!("{hash}.json")));
        }

        Ok(json!({
            "removed": {
                "groups": removed_groups,
                "documents": removed_documents,
                // keep 时章节没删只是被释放，前端结果页要用这个数区分「删除」和「移到未归属」
                "releasedDocuments": released_documents,
            },
            "groups": out_groups,
            "looseDocuments": out_loose,
        }))
    }

    pub fn update_document(&mut self, document: &str, title: &str, group_id: Option<&str>) -> Result<()> {
        self.has_document(document)?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_group(&tx, group_id)?;
        tx.execute("UPDATE documents SET title = ?2,
            sort_order = CASE WHEN group_id IS ?3 THEN sort_order ELSE
                (SELECT coalesce(max(sort_order), -1) + 1 FROM documents WHERE group_id IS ?3) END,
            group_id = ?3 WHERE id = ?1", params![document, title, group_id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn move_document(&mut self, document: &str, group: Option<&str>, before: Option<&str>) -> Result<()> {
        self.has_document(document)?;
        if before == Some(document) { return Ok(()); }
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_group(&tx, group)?;
        let mut ids = {
            let mut stmt = tx.prepare("SELECT id FROM documents WHERE group_id IS ?1 AND id <> ?2 ORDER BY sort_order, id")?;
            stmt.query_map(params![group, document], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let at = match before {
            Some(id) => ids.iter().position(|candidate| candidate == id).ok_or(Error::Missing("目标文稿"))?,
            None => ids.len(),
        };
        ids.insert(at, document.to_owned());
        for (position, id) in ids.iter().enumerate() {
            tx.execute("UPDATE documents SET group_id = ?2, sort_order = ?3 WHERE id = ?1", params![id, group, position])?;
        }
        tx.commit()?;
        Ok(())
    }

    // 删除章节：清理其版本/快照/计数等关联记录（内容对象保留，符合「对象永不删」）
    pub fn delete_document(&mut self, document: &str) -> Result<()> {
        self.has_document(document)?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM operation_receipts WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
        tx.execute("DELETE FROM branch_heads WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
        tx.execute("DELETE FROM revisions WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
        tx.execute("DELETE FROM history_baselines WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
        tx.execute("DELETE FROM manuscript_counts WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
        tx.execute("DELETE FROM autosave_state WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
        tx.execute("DELETE FROM documents WHERE id = ?1", [document])?;
        tx.commit()?;
        Ok(())
    }

    pub fn rename_group(&self, id: &str, title: &str) -> Result<()> {
        if self.db.execute("UPDATE manuscript_groups SET title = ?2 WHERE id = ?1", params![id, title])? == 0 {
            return Err(Error::Missing("该卷或集"));
        }
        Ok(())
    }

    /// 删除卷（用户 2026-12-07 定）：
    /// · delete_documents = true  → 连同卷内章节一起删（与删章节一样是硬删，不可恢复）
    /// · delete_documents = false → 只删卷，卷内章节变成「未归属」，留在左栏底部
    pub fn delete_group(&mut self, id: &str, delete_documents: bool) -> Result<()> {
        if !valid_id(id) { return Err(Error::Missing("该卷或集")); }
        let exists = self.db.query_row("SELECT 1 FROM manuscript_groups WHERE id = ?1", [id], |_| Ok(())).optional()?;
        if exists.is_none() { return Err(Error::Missing("该卷或集")); }
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let documents = {
            let mut stmt = tx.prepare("SELECT id FROM documents WHERE group_id = ?1 ORDER BY sort_order, id")?;
            let rows = stmt.query_map([id], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if delete_documents {
            for document in &documents {
                tx.execute("DELETE FROM operation_receipts WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
                tx.execute("DELETE FROM branch_heads WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
                tx.execute("DELETE FROM revisions WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
                tx.execute("DELETE FROM history_baselines WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
                tx.execute("DELETE FROM manuscript_counts WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
                tx.execute("DELETE FROM autosave_state WHERE branch_id = ?1 AND document_id = ?2", params![self.branch, document])?;
                tx.execute("DELETE FROM documents WHERE id = ?1", [document])?;
            }
        } else {
            // 释放：接到现有「未归属」章节之后，保持卷内原有顺序
            let base: i64 = tx.query_row(
                "SELECT coalesce(max(sort_order), -1) + 1 FROM documents WHERE group_id IS NULL", [], |row| row.get(0))?;
            for (index, document) in documents.iter().enumerate() {
                tx.execute("UPDATE documents SET group_id = NULL, sort_order = ?2 WHERE id = ?1",
                    params![document, base + index as i64])?;
            }
        }
        tx.execute("DELETE FROM manuscript_groups WHERE id = ?1", [id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn has_document(&self, document: &str) -> Result<()> {
        if !valid_id(document) { return Err(Error::Missing("该文稿")); }
        let exists = self.db.query_row("SELECT 1 FROM documents WHERE id = ?1", [document], |_| Ok(())).optional()?;
        exists.ok_or(Error::Missing("该文稿"))
    }

    pub fn working(&self, document: &str) -> Result<Work> {
        let state = work_row(&self.db, &self.branch, document)?;
        let history = self.history(document)?;
        let Some((generation, object_hash)) = state else {
            return Ok(Work { generation: 0, document: blank_document(document), history, recovery: false });
        };
        match read_content(&self.root, &object_hash).and_then(|bytes| Ok(serde_json::from_slice(&bytes)?)) {
            Ok(document) => Ok(Work { generation, document, history, recovery: false }),
            Err(Error::Corrupt | Error::Json(_)) => Ok(Work { generation, document: blank_document(document), history, recovery: true }),
            Err(Error::Io(error)) if error.kind() == io::ErrorKind::NotFound => {
                Ok(Work { generation, document: blank_document(document), history, recovery: true })
            }
            Err(error) => Err(error),
        }
    }

    pub fn history(&self, document: &str) -> Result<Vec<RevisionSummary>> {
        let mut stmt = self.db.prepare("SELECT id, label, created_at, source FROM revisions
            WHERE branch_id = ?1 AND document_id = ?2 ORDER BY rowid DESC")?;
        Ok(stmt.query_map(params![self.branch, document], |row| Ok(RevisionSummary {
            id: row.get(0)?, label: row.get(1)?, created_at: row.get(2)?, source: row.get(3)?,
        }))?.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn revision(&self, document: &str, revision: &str) -> Result<Value> {
        let hash: String = self.db.query_row("SELECT object_hash FROM revisions
            WHERE branch_id = ?1 AND document_id = ?2 AND id = ?3", params![self.branch, document, revision],
            |row| row.get(0)).optional()?.ok_or(Error::Missing("该历史版本"))?;
        Ok(serde_json::from_slice(&read_content(&self.root, &hash)?)?)
    }

    pub fn save(&mut self, document: &str, generation: i64, operation: &str, value: &Value) -> Result<SaveResult> {
        self.save_with(document, generation, operation, value, |_| {})
    }

    fn save_with(&mut self, document: &str, generation: i64, operation: &str, value: &Value, stage: impl Fn(Stage)) -> Result<SaveResult> {
        self.commit_work(document, generation, operation, value, None, stage)
    }

    pub fn save_writing(&mut self, document: &str, generation: i64, operation: &str, value: &Value, day: &str) -> Result<SaveResult> {
        if day.len() != 10 || chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_err() {
            return Err(Error::Invalid("写作日期无效"));
        }
        self.commit_work(document, generation, operation, value, Some(day), |_| {})
    }

    fn commit_work(&mut self, document: &str, generation: i64, operation: &str, value: &Value, day: Option<&str>, stage: impl Fn(Stage)) -> Result<SaveResult> {
        validate_document(document, value)?;
        let bytes = serde_json::to_vec(value)?;
        if bytes.len() > 8 * 1024 * 1024 { return Err(Error::Invalid("文稿超过 8 MB 保存上限")); }
        let hash = digest(&bytes);
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(row) = receipt(&tx, &self.branch, operation)? {
            if row.kind != "save_working_state" || row.document != document || row.generation != generation || row.hash != hash {
                return Err(Error::OperationConflict);
            }
            return Ok(SaveResult { generation: row.saved_generation.ok_or(Error::Corrupt)?, hash, history_changed: Some(true), history_warning: false });
        }
        let previous = work_row(&tx, &self.branch, document)?;
        if previous.as_ref().map_or(0, |row| row.0) != generation { return Err(Error::Stale); }
        let result = generation.checked_add(1).ok_or(Error::Stale)?;
        publish(&self.root, &hash, &bytes, &stage)?;
        tx.execute("INSERT OR IGNORE INTO content_objects VALUES (?1)", [&hash])?;
        tx.execute("INSERT INTO autosave_state VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(branch_id, document_id) DO UPDATE SET generation = excluded.generation,
            object_hash = excluded.object_hash, saved_at = excluded.saved_at",
            params![self.branch, document, result, hash, now()])?;
        tx.execute("INSERT INTO operation_receipts VALUES (?1, 'save_working_state', ?2, ?3, ?4, ?5, ?6, NULL)",
            params![operation, self.branch, document, generation, hash, result])?;
        tx.execute("INSERT OR IGNORE INTO history_baselines VALUES (?1, ?2, ?3)",
            params![self.branch, document, now()])?;
        let count = count_text(value);
        if let Some(day) = day {
            let old: Option<i64> = tx.query_row("SELECT count FROM manuscript_counts WHERE branch_id = ?1 AND document_id = ?2",
                params![self.branch, document], |row| row.get(0)).optional()?;
            let old = old.or_else(|| previous.and_then(|(_, hash)| read_content(&self.root, &hash).ok())
                .and_then(|bytes| serde_json::from_slice(&bytes).ok()).map(|value| count_text(&value)));
            let delta = count - old.unwrap_or(if generation == 0 { 0 } else { count });
            tx.execute("INSERT INTO writing_days VALUES (?1, ?2) ON CONFLICT(day) DO UPDATE SET net = net + excluded.net",
                params![day, delta])?;
        }
        tx.execute("INSERT INTO manuscript_counts VALUES (?1, ?2, ?3)
            ON CONFLICT(branch_id, document_id) DO UPDATE SET count = excluded.count", params![self.branch, document, count])?;
        tx.commit()?;
        stage(Stage::WorkCommitted);
        let history = self.automatic_revision(document, result);
        Ok(SaveResult { generation: result, hash, history_warning: history.is_err(), history_changed: history.ok() })
    }

    pub fn writing_days(&self) -> Result<Value> {
        let mut statement = self.db.prepare("SELECT day, net FROM writing_days ORDER BY day DESC LIMIT 31")?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<std::collections::BTreeMap<_, _>>>()?;
        Ok(json!(rows))
    }

    pub fn planning(&self) -> Result<Value> {
        read_state(&self.db)
    }

    pub fn update_planning(&self, body: &Value) -> Result<Value> {
        write_state(&self.db, body)
    }

    /// 自动保存单槽位：全书只有一条「自动保存」记录，每次落盘覆盖它、不新增行。
    /// 正式版本只由手动定稿产生（用户 2026-12-07 定）。
    fn automatic_revision(&mut self, document: &str, generation: i64) -> Result<bool> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some((current, hash)) = work_row(&tx, &self.branch, document)? else { return Ok(false); };
        if current != generation { return Ok(false); }
        let existing: Option<String> = tx.query_row(
            "SELECT id FROM revisions WHERE branch_id = ?1 AND document_id = ?2 AND source = 'automatic' LIMIT 1",
            params![self.branch, document], |row| row.get(0),
        ).optional()?;
        if let Some(id) = existing {
            tx.execute("UPDATE revisions SET object_hash = ?1, created_at = ?2 WHERE id = ?3",
                params![hash, now(), id])?;
        } else {
            append_revision(&tx, &self.branch, document, &hash, "automatic", "自动保存")?;
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn create_revision(&mut self, document: &str, generation: i64, operation: &str, label: &str) -> Result<()> {
        self.revise_with(document, generation, operation, label, |_| {})
    }

    fn revise_with(&mut self, document: &str, generation: i64, operation: &str, label: &str, stage: impl Fn(Stage)) -> Result<()> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(row) = receipt(&tx, &self.branch, operation)? {
            if row.kind != "create_revision" || row.document != document || row.generation != generation {
                return Err(Error::OperationConflict);
            }
            let actual: String = tx.query_row("SELECT label FROM revisions WHERE id = ?1", [&row.revision], |record| record.get(0))?;
            if actual != label { return Err(Error::OperationConflict); }
            return Ok(());
        }
        // 手动定稿上限 50 版（文档 06 §5.3）：超出时拦住，提示先删旧版本
        let manual_count: i64 = tx.query_row(
            "SELECT count(*) FROM revisions WHERE branch_id = ?1 AND document_id = ?2 AND source = 'manual'",
            params![self.branch, document], |row| row.get(0))?;
        if manual_count >= 50 {
            return Err(Error::Invalid("最多保留 50 个历史版本，请先删除已不再需要的历史版本。"));
        }
        let (current, hash) = work_row(&tx, &self.branch, document)?.ok_or(Error::Stale)?;
        if current != generation { return Err(Error::Stale); }
        read_content(&self.root, &hash)?;
        let id = append_revision(&tx, &self.branch, document, &hash, "manual", label)?;
        tx.execute("INSERT INTO operation_receipts VALUES (?1, 'create_revision', ?2, ?3, ?4, ?5, NULL, ?6)",
            params![operation, self.branch, document, generation, hash, id])?;
        stage(Stage::RevisionPending);
        tx.commit()?;
        Ok(())
    }

    /// 删除一条手动定稿版本（不可恢复，文档 06 §5.3）。自动草稿版本不可删。
    pub fn delete_revision(&mut self, document: &str, revision: &str) -> Result<()> {
        self.has_document(document)?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let source: String = tx.query_row(
            "SELECT source FROM revisions WHERE id = ?1 AND branch_id = ?2 AND document_id = ?3",
            params![revision, self.branch, document],
            |row| row.get(0),
        ).map_err(|_| Error::Missing("该历史版本"))?;
        if source != "manual" { return Err(Error::Invalid("只有手动定稿的版本可以删除")); }

        // 1.3.0（T03 GC）：删行前取本版内容哈希——行删掉后就查不到了
        let object_hash: String = tx.query_row(
            "SELECT object_hash FROM revisions WHERE id = ?1",
            [revision],
            |row| row.get(0),
        )?;

        // 版本链是 parent_id 自引用：子版本改接到被删版本的父级，链条不断
        let parent: Option<String> = tx
            .query_row("SELECT parent_id FROM revisions WHERE id = ?1", [revision], |row| row.get(0))
            .ok()
            .flatten();

        // 删的正好是分支头时，把分支头退回它的父级；没有父级说明是唯一一版，不能删
        let head: Option<String> = tx
            .query_row(
                "SELECT revision_id FROM branch_heads WHERE branch_id = ?1 AND document_id = ?2",
                params![self.branch, document],
                |row| row.get(0),
            )
            .ok();
        if head.as_deref() == Some(revision) {
            match &parent {
                Some(p) => {
                    tx.execute(
                        "UPDATE branch_heads SET revision_id = ?1 WHERE branch_id = ?2 AND document_id = ?3",
                        params![p, self.branch, document],
                    )?;
                }
                None => return Err(Error::Invalid("至少要保留一个历史版本")),
            }
        }
        tx.execute(
            "UPDATE revisions SET parent_id = ?2 WHERE parent_id = ?1 AND branch_id = ?3 AND document_id = ?4",
            params![revision, parent, self.branch, document],
        )?;
        // 先清操作回执，否则外键与重放都会指向已删版本
        tx.execute("DELETE FROM operation_receipts WHERE revision_id = ?1", [revision])?;
        tx.execute("DELETE FROM revisions WHERE id = ?1", [revision])?;

        // 1.3.0（T03 GC）：本版内容对象若在全库已无任何引用（历史版本 /
        // 自动保存 / 操作回执，不限本章本分支），连表行带磁盘文件一起回收。
        // 仍被引用（内容相同的别版 / 当前工作稿 / 回执重放）则保留。
        let referenced: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM revisions WHERE object_hash = ?1)
                 OR EXISTS(SELECT 1 FROM autosave_state WHERE object_hash = ?1)
                 OR EXISTS(SELECT 1 FROM operation_receipts WHERE object_hash = ?1)",
            [&object_hash],
            |row| row.get(0),
        )?;
        let mut recycled: Option<Vec<u8>> = None;
        if !referenced {
            // 删文件前把字节读住（顺带校验哈希）：commit 失败时可原样发布复原
            let bytes = read_content(&self.root, &object_hash)?;
            tx.execute("DELETE FROM content_objects WHERE hash = ?1", [&object_hash])?;
            let path = self.root.join("history/objects").join(format!("{object_hash}.json"));
            // 删文件失败只留一个无害孤儿（表行已删，备份按表清单复制不会再带它）
            let _ = fs::remove_file(&path);
            recycled = Some(bytes);
        }
        if let Err(commit_error) = tx.commit() {
            // 事务回滚后表行全部还在，但对象文件可能已删：用预读字节复原
            if let Some(bytes) = recycled {
                publish(&self.root, &object_hash, &bytes, &|_| {})?;
            }
            return Err(commit_error.into());
        }
        Ok(())
    }

    // 按粒度挑出要导出的 (分组名 Option, 标题, 文档 id)，保持 sort_order
    fn pick(&self, granularity: &str, target: Option<&str>) -> Result<Vec<(Option<String>, String, String)>> {
        let details = self.details()?;
        let documents = details["documents"].as_array().ok_or(Error::Invalid("文稿列表无效"))?;
        let groups = details["groups"].as_array().ok_or(Error::Invalid("卷列表无效"))?;

        let mut group_titles: HashMap<String, String> = HashMap::new();
        for g in groups {
            if let (Some(id), Some(title)) = (g["id"].as_str(), g["title"].as_str()) {
                group_titles.insert(id.to_owned(), title.to_owned());
            }
        }

        let mut picked: Vec<(Option<String>, String, String)> = Vec::new();
        match granularity {
            "whole" => {
                for doc in documents {
                    let id = doc["id"].as_str().unwrap_or_default().to_owned();
                    let group = doc["group_id"].as_str().and_then(|g| group_titles.get(g)).cloned();
                    let title = strip_group_prefix(group.as_deref(), doc["title"].as_str().unwrap_or("未命名"));
                    picked.push((group, title, id));
                }
            }
            "chapter" => {
                let id = target.ok_or(Error::Invalid("缺少章节编号"))?;
                let doc = documents.iter().find(|d| d["id"].as_str() == Some(id)).ok_or(Error::Missing("该章节"))?;
                let group = doc["group_id"].as_str().and_then(|g| group_titles.get(g)).cloned();
                let title = strip_group_prefix(group.as_deref(), doc["title"].as_str().unwrap_or("未命名"));
                picked.push((group, title, id.to_owned()));
            }
            "group" => {
                let gid = target.ok_or(Error::Invalid("缺少卷编号"))?;
                let group_name = group_titles.get(gid).cloned();
                for doc in documents {
                    if doc["group_id"].as_str() == Some(gid) {
                        let title = strip_group_prefix(group_name.as_deref(), doc["title"].as_str().unwrap_or("未命名"));
                        picked.push((group_name.clone(), title, doc["id"].as_str().unwrap_or_default().to_owned()));
                    }
                }
                if picked.is_empty() { return Err(Error::Missing("该卷下没有章节")); }
            }
            _ => return Err(Error::Invalid("导出范围无效")),
        }
        Ok(picked)
    }

    // 剧本作品的剧本排版行（影视 / 舞台 / 短剧）
    fn script_sections(&self, picked: &[(Option<String>, String, String)]) -> Result<Vec<(Option<String>, String, Vec<crate::script::Line>)>> {
        let mut out = Vec::with_capacity(picked.len());
        for (group, title, id) in picked {
            let work = self.working(id)?;
            out.push((group.clone(), title.clone(), crate::script::render(self.manifest.project_type, title, &work.document)));
        }
        Ok(out)
    }

    // 预览：剧本作品给剧本排版行，其余给纯文本段落
    pub fn preview(&self, granularity: &str, target: Option<&str>) -> Result<Value> {
        let picked = self.pick(granularity, target)?;
        if crate::script::is_script(self.manifest.project_type) {
            let sections = self.script_sections(&picked)?;
            return Ok(crate::script::preview(&sections));
        }
        let mut sections = Vec::with_capacity(picked.len());
        for (group, title, id) in &picked {
            let work = self.working(id)?;
            let lines = paragraphs(&work.document).into_iter()
                .map(|text| crate::script::Line { role: crate::script::Role::Action, text })
                .collect::<Vec<_>>();
            sections.push((group.clone(), title.clone(), lines));
        }
        Ok(crate::script::preview(&sections))
    }

    // 导出：按粒度（chapter / group / whole）× 格式（txt / md / docx / pdf）
    // typo = Some 时沿用正文排版（docx / pdf 生效；txt / md 不受影响）
    pub fn export(
        &self,
        granularity: &str,
        target: Option<&str>,
        format: &str,
        dir: &Path,
        cover: bool,
        toc: bool,
        typo: Option<&crate::docx::Typography>,
    ) -> Result<PathBuf> {
        let picked = self.pick(granularity, target)?;

        let mut name = self.manifest.title.clone();
        if name.is_empty() { name = "未命名作品".into(); }
        let assets_dir = self.root.join("assets");

        // 剧本作品（影视 / 舞台 / 短剧）按剧本格式成稿
        if crate::script::is_script(self.manifest.project_type) {
            let sections = self.script_sections(&picked)?;
            let body: Vec<u8> = match format {
                "txt" => crate::script::to_txt(&sections).into_bytes(),
                "md" => crate::script::to_md(&sections).into_bytes(),
                "docx" => crate::docx::build_script(&sections, &name, self.manifest.author.as_deref(), cover, toc, typo)?,
                "pdf" => crate::pdf::build_script(&sections, &name, self.manifest.author.as_deref(), cover, typo)?,
                _ => return Err(Error::Invalid("导出格式无效")),
            };
            let safe_name = sanitize_filename(&name);
            let filename = match granularity {
                "whole" => format!("{safe_name}.{format}"),
                "chapter" => {
                    let (group, title, _) = &picked[0];
                    let safe_title = sanitize_filename(title);
                    match group {
                        Some(g) => format!("{safe_name}-{}-{safe_title}.{format}", sanitize_filename(g)),
                        None => format!("{safe_name}-{safe_title}.{format}"),
                    }
                }
                _ => {
                    let gtitle = self.group_title(target).ok_or(Error::Missing("该卷或集"))?;
                    format!("{}-{}.{format}", safe_name, sanitize_filename(&gtitle))
                }
            };
            fs::create_dir_all(dir)?;
            let path = dir.join(filename);
            fs::write(&path, body)?;
            return Ok(path);
        }

        // 结构化 sections（docx/pdf 用）+ 纯文本 sections（txt/md 用）
        let mut structured: Vec<crate::docx::Section> = Vec::with_capacity(picked.len());
        let mut plain: Vec<(String, Value)> = Vec::with_capacity(picked.len());
        for (group, title, id) in &picked {
            let work = self.working(id)?;
            structured.push(crate::docx::Section { group: group.clone(), title: title.clone(), document: work.document.clone() });
            let label = match group {
                Some(g) => format!("{g} · {title}"),
                None => title.clone(),
            };
            plain.push((label, work.document));
        }

        let safe_name = sanitize_filename(&name);
        let filename = match granularity {
            "whole" => format!("{safe_name}.{format}"),
            "chapter" => {
                let (group, title, _) = &picked[0];
                let safe_title = sanitize_filename(title);
                match group {
                    Some(g) => format!("{safe_name}-{}-{safe_title}.{format}", sanitize_filename(g)),
                    None => format!("{safe_name}-{safe_title}.{format}"),
                }
            }
            "group" => {
                // 分组名取真实标题（小说=卷名 / 影视=集名 / 舞台=幕名），找不到即非法目标，不套用「卷」兜底
                let gtitle = self.group_title(target).ok_or(Error::Missing("该卷或集"))?;
                format!("{}-{}.{format}", safe_name, sanitize_filename(&gtitle))
            }
            _ => return Err(Error::Invalid("导出范围无效")),
        };

        // md 单文件形态（用户拍板方案 A，Typora 约定）：图片进并列「{文件名}.assets/」，
        // md 内相对引用；无可用图的导出不产生文件夹。其余格式与改动前一致。
        let stem = filename.strip_suffix(&format!(".{format}")).unwrap_or(&filename).to_owned();
        let md_prefix = format!("{stem}.assets");
        let body: Vec<u8> = match format {
            "txt" => export_txt(&plain).into_bytes(),
            "md" => export_md(&plain, Some((&assets_dir, &md_prefix))).into_bytes(),
            "docx" => crate::docx::build(&structured, &name, self.manifest.author.as_deref(), cover, toc, typo, &assets_dir)?,
            "pdf" => crate::pdf::build(&structured, &name, self.manifest.author.as_deref(), cover, typo, &assets_dir)?,
            _ => return Err(Error::Invalid("导出格式无效")),
        };

        fs::create_dir_all(dir)?;
        let path = dir.join(&filename);
        fs::write(&path, body)?;
        if format == "md" {
            let names = collect_md_assets(&assets_dir, plain.iter().map(|(_, doc)| doc.clone()));
            if !names.is_empty() {
                let folder = dir.join(&md_prefix);
                fs::create_dir_all(&folder)?;
                for asset in names {
                    fs::copy(assets_dir.join(&asset), folder.join(&asset))?;
                }
            }
        }
        Ok(path)
    }

    /// 整本「每章一个文件打包」（文档 05 §5 / §7）：逐章按格式生成，打成 `{书名}.zip`，
    /// 内部路径 `卷名/章节名.ext`（无卷名则 `章节名.ext`，重名加 _2/_3）。
    /// 每章文件不带封面与目录，所以 cover / toc 由调用方传 false。
    pub fn export_packed(
        &self,
        format: &str,
        dir: &Path,
        typo: Option<&crate::docx::Typography>,
    ) -> Result<PathBuf> {
        let picked = self.pick("whole", None)?;
        if picked.is_empty() { return Err(Error::Invalid("没有可导出的章节")); }
        let mut book = self.manifest.title.clone();
        if book.is_empty() { book = "未命名作品".into(); }
        let safe_book = sanitize_filename(&book);
        let path = dir.join(format!("{safe_book}.zip"));
        fs::create_dir_all(dir)?;

        // 先写 .part，成功后再 rename：中途失败（pdf 缺字体、磁盘满等）不会留下一个坏 zip
        let tmp = dir.join(format!(".{safe_book}.zip.part"));
        if let Err(e) = self.write_packed(format, &picked, &tmp, typo) {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        if let Err(e) = fs::rename(&tmp, &path) {
            let _ = fs::remove_file(&tmp);
            return Err(e.into());
        }
        Ok(path)
    }

    /// 逐章写入 zip（供 export_packed 使用，失败时由调用方删掉半成品）
    fn write_packed(
        &self,
        format: &str,
        picked: &[(Option<String>, String, String)],
        out: &Path,
        typo: Option<&crate::docx::Typography>,
    ) -> Result<()> {
        let file = fs::File::create(out)?;
        let mut zw = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        let is_script = crate::script::is_script(self.manifest.project_type);
        let assets_dir = self.root.join("assets");
        // 同名基础路径按出现顺序编号：起风 / 起风 / 起风 → 起风 / 起风_2 / 起风_3
        let mut seq: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();
        // md 打包：zip 根共享 images/（asset 名是 uuid，跨章同图自动去重），
        // 各章 md 按所在层级相对引用（有卷 ../images/、无卷 images/）
        let mut packed_images: Vec<String> = Vec::new();
        let mut seen_images: HashSet<String> = HashSet::new();

        for (group, title, id) in picked {
            let work = self.working(id)?;
            // 单章文件用章名作标题；封面与目录固定不生成。
            // 剧本作品（影视 / 舞台 / 短剧）要按剧本格式渲染，不能走普通段落
            let body: Vec<u8> = if is_script {
                let sections = vec![(
                    group.clone(),
                    title.clone(),
                    crate::script::render(self.manifest.project_type, title, &work.document),
                )];
                match format {
                    "txt" => crate::script::to_txt(&sections).into_bytes(),
                    "md" => crate::script::to_md(&sections).into_bytes(),
                    "docx" => crate::docx::build_script(&sections, title, self.manifest.author.as_deref(), false, false, typo)?,
                    "pdf" => crate::pdf::build_script(&sections, title, self.manifest.author.as_deref(), false, typo)?,
                    _ => return Err(Error::Invalid("导出格式无效")),
                }
            } else {
                let structured = vec![crate::docx::Section {
                    group: group.clone(),
                    title: title.clone(),
                    document: work.document.clone(),
                }];
                let label = match group { Some(g) => format!("{g} · {title}"), None => title.clone() };
                let plain = vec![(label, work.document.clone())];
                match format {
                    "txt" => export_txt(&plain).into_bytes(),
                    "md" => {
                        let prefix = if group.is_some() { "../images" } else { "images" };
                        for name in collect_md_assets(&assets_dir, std::iter::once(work.document.clone())) {
                            if seen_images.insert(name.clone()) {
                                packed_images.push(name);
                            }
                        }
                        export_md(&plain, Some((&assets_dir, prefix))).into_bytes()
                    }
                    "docx" => crate::docx::build(&structured, title, self.manifest.author.as_deref(), false, false, typo, &assets_dir)?,
                    "pdf" => crate::pdf::build(&structured, title, self.manifest.author.as_deref(), false, typo, &assets_dir)?,
                    _ => return Err(Error::Invalid("导出格式无效")),
                }
            };

            let safe_title = safe_entry_name(title);
            let folder = group.as_deref().map(safe_entry_name);
            let base = match &folder { Some(g) => format!("{g}/{safe_title}"), None => safe_title.clone() };
            let n = {
                let counter = seq.entry(base.clone()).or_insert(0);
                *counter += 1;
                *counter
            };
            let mut entry = if n == 1 { format!("{base}.{format}") } else { format!("{base}_{n}.{format}") };
            // 万一编号名正好撞上另一章的实名，继续往后挪，保证不覆盖
            let mut bump = n;
            // 判重用小写：Windows / macOS 解压时大小写不敏感，Chapter 与 chapter 会互相覆盖
            while !used.insert(entry.to_lowercase()) {
                bump += 1;
                entry = format!("{base}_{bump}.{format}");
            }
            zw.start_file(entry, opts).map_err(|_| Error::Corrupt)?;
            zw.write_all(&body)?;
        }
        for name in packed_images {
            zw.start_file(format!("images/{name}"), opts).map_err(|_| Error::Corrupt)?;
            zw.write_all(&fs::read(assets_dir.join(&name))?)?;
        }
        zw.finish().map_err(|_| Error::Corrupt)?;
        Ok(())
    }

    // 分组 id → 真实标题
    fn group_title(&self, target: Option<&str>) -> Option<String> {
        let wanted = target?;
        self.details().ok()?
            .get("groups")?.as_array()?.iter()
            .find(|g| g["id"].as_str() == Some(wanted))
            .and_then(|g| g["title"].as_str().map(str::to_owned))
    }

    /// 提及扫描名单（1.4.0 T03）：读一次 planning，取角色（名字 + 全部称谓）与设定
    /// （递归含全部子设定）名单，构造 (kind, refId) → 名字列表。
    /// 不看高亮开关 —— 提及统计与描边解耦；重名先到先得（与 automark 同口径）。
    fn mention_names(&self) -> Vec<(&'static str, String, Vec<String>)> {
        let Ok(state) = self.planning() else { return Vec::new() };
        let content = &state["content"];
        let mut entries: Vec<(&'static str, &Value)> = Vec::new();
        if let Some(characters) = content["characters"].as_array() {
            for c in characters { entries.push(("character", c)); }
        }
        // 设定树展平（含全部子设定）；栈展开保持先根后子的顺序
        let mut stack: Vec<&Value> = content["settings"].as_array().map(|a| a.iter().rev().collect()).unwrap_or_default();
        while let Some(s) = stack.pop() {
            entries.push(("setting", s));
            if let Some(children) = s["children"].as_array() {
                for child in children.iter().rev() { stack.push(child); }
            }
        }
        // 极端书防御（R7）：名单超上限截断
        if entries.len() > 2000 {
            eprintln!("mention_names: 名单 {} 条超过 2000 上限，提及扫描已截断", entries.len());
            entries.truncate(2000);
        }
        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut out: Vec<(&'static str, String, Vec<String>)> = Vec::new();
        for (kind, entry) in entries {
            let Some(id) = entry["id"].as_str().filter(|s| !s.is_empty()) else { continue };
            if !seen_ids.insert(id.to_owned()) { continue; }
            let mut names: Vec<String> = Vec::new();
            if let Some(name) = entry["name"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                names.push(name.to_owned());
            }
            if let Some(aliases) = entry["aliases"].as_array() {
                for alias in aliases {
                    if let Some(text) = alias["text"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        if !names.iter().any(|n| n == text) { names.push(text.to_owned()); }
                    }
                }
            }
            if !names.is_empty() { out.push((kind, id.to_owned(), names)); }
        }
        out
    }

    // 扫描全书标记（高亮 / 伏笔 / 批注 / 状态），供左树高亮筛选与右树大纲展示
    pub fn markers(&self) -> Result<Value> {
        let details = self.details()?;
        let documents = details["documents"].as_array().ok_or(Error::Invalid("文稿列表无效"))?;
        let roster = self.mention_names();
        let mut markers: Vec<Value> = Vec::new();
        for doc in documents {
            let (Some(id), Some(title)) = (doc["id"].as_str(), doc["title"].as_str()) else { continue };
            let work = self.working(id)?;
            let Some(nodes) = work.document["nodes"].as_array() else { continue };
            // 提及计数按「名字在正文出现的次数」统计，而不是按带标记的片段数：
            // 自动高亮默认只标首次，第二处没标记也应算一次提及。
            let full_text = nodes.iter().map(|node| {
                node["content"].as_array().map(|runs| {
                    runs.iter().map(|run| run["text"].as_str().unwrap_or("")).collect::<String>()
                }).unwrap_or_default()
            }).collect::<Vec<_>>().join("\n");
            // 本章已有标记覆盖的 (kind, refId)：synthetic 兜底只补「章内零标记」的条目
            let mut marked_refs: HashSet<(&str, &str)> = HashSet::new();
            for node in nodes {
                let Some(runs) = node["content"].as_array() else { continue };
                for run in runs {
                    let text = run["text"].as_str().unwrap_or("");
                    if text.is_empty() { continue; }
                    let Some(marks) = run["marks"].as_array() else { continue };
                    for mark in marks {
                        let attrs = &mark["attrs"];
                        if let Some(kind) = mark["type"].as_str() {
                            if kind == "character" || kind == "setting" {
                                if let Some(ref_id) = attrs["refId"].as_str().filter(|s| !s.is_empty()) {
                                    marked_refs.insert((kind, ref_id));
                                }
                            }
                        }
                        let item = match mark["type"].as_str() {
                            Some("highlight") => json!({
                                "type": "highlight",
                                "text": text,
                                // 色槽 key（红橙黄绿蓝紫粉）；旧数据没有 key 时回落到内联色值
                                "key": attrs["key"].as_str().unwrap_or(""),
                                "color": attrs["color"].as_str().unwrap_or(""),
                                "documentId": id,
                                "documentTitle": title,
                            }),
                            Some("foreshadow") => json!({
                                "type": "foreshadow",
                                "text": text,
                                "note": attrs["resolved"].as_bool().unwrap_or(false),
                                // 配对 id + 回收位置（文档 06 §4.4：状态 / 回收位置 / 配对 id）
                                "foreshadowId": attrs["id"].as_str().unwrap_or(""),
                                "recoveredDoc": attrs["recoveredDoc"].as_str().unwrap_or(""),
                                "recoveredText": attrs["recoveredText"].as_str().unwrap_or(""),
                                // 1.4.0 #5：true = 这一处是「填坑处」（回收动作留下的标记），
                                // false / 缺省 = 埋坑处。旧数据没有该字段，按埋坑处解读。
                                "recovery": attrs["recovery"].as_bool().unwrap_or(false),
                                "documentId": id,
                                "documentTitle": title,
                            }),
                            Some("comment") => json!({
                                "type": "comment",
                                "text": text,
                                "note": attrs["text"].as_str().unwrap_or(""),
                                "documentId": id,
                                "documentTitle": title,
                            }),
                            Some("status") => json!({
                                "type": "status",
                                "text": text,
                                "note": attrs["text"].as_str().unwrap_or(""),
                                "documentId": id,
                                "documentTitle": title,
                            }),
                            // 角色 / 设定标记带资料 id，供面板「提及章节」反查。
                            // count = 该标记文字在正文出现的总次数（含未标记的重复提及）。
                            Some("character") => json!({
                                "type": "character",
                                "text": text,
                                "count": full_text.matches(text).count(),
                                "refId": attrs["refId"].as_str().unwrap_or(""),
                                "label": attrs["label"].as_str().unwrap_or(""),
                                "color": attrs["color"].as_str().unwrap_or(""),
                                "documentId": id,
                                "documentTitle": title,
                            }),
                            Some("setting") => json!({
                                "type": "setting",
                                "text": text,
                                "count": full_text.matches(text).count(),
                                "refId": attrs["refId"].as_str().unwrap_or(""),
                                "label": attrs["label"].as_str().unwrap_or(""),
                                "documentId": id,
                                "documentTitle": title,
                            }),
                            _ => continue,
                        };
                        markers.push(item);
                    }
                }
            }
            // 名字扫描兜底（1.4.0 T03）：章内没有任何对应标记、但正文出现过名字 / 称谓 /
            // 子设定名 → 补一条 synthetic 提及。count = 各命中名字出现次数之和（与手动多
            // mark 的去重口径对齐，mentionsOf 按 documentId+text 去重后每条目只发一条）。
            // 1 字名参与提及扫描（R4：统计不是描边，automark 口径不受影响）。
            for (kind, ref_id, names) in &roster {
                if marked_refs.contains(&(*kind, ref_id.as_str())) { continue; }
                let mut total = 0usize;
                let mut hit_name = "";
                for name in names {
                    let n = full_text.matches(name.as_str()).count();
                    if n > 0 {
                        total += n;
                        if hit_name.is_empty() { hit_name = name.as_str(); }
                    }
                }
                if total == 0 { continue; }
                markers.push(json!({
                    "type": kind,
                    "text": hit_name,
                    "count": total,
                    "refId": ref_id,
                    "label": hit_name,
                    "synthetic": true,
                    "documentId": id,
                    "documentTitle": title,
                }));
            }
        }
        Ok(json!(markers))
    }
}

fn read_state(db: &Connection) -> Result<Value> {
    let (generation, content): (i64, String) = db.query_row(
        "SELECT generation, content FROM planning_state WHERE singleton = 1", [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(json!({"generation":generation,"content":serde_json::from_str::<Value>(&content)?}))
}

fn write_state(db: &Connection, body: &Value) -> Result<Value> {
    let generation = body["generation"].as_i64().filter(|value| (0..9_007_199_254_740_991).contains(value))
        .ok_or(Error::Invalid("资料版本无效"))?;
    let content = &body["content"];
    if !content.is_object() { return Err(Error::Invalid("资料格式无效")); }
    let encoded = serde_json::to_string(content)?;
    if encoded.len() > 8 * 1024 * 1024 { return Err(Error::Invalid("资料超过 8 MB 上限")); }
    let changed = db.execute("UPDATE planning_state SET generation = generation + 1, content = ?2
        WHERE singleton = 1 AND generation = ?1", params![generation, encoded])?;
    if changed == 0 { return Err(Error::Stale); }
    Ok(json!({"generation":generation + 1,"content":content}))
}

fn library_db(projects: &Path) -> Result<Connection> {
    let db = open_database(&projects.join("library.db"), OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE)?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS planning_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation INTEGER NOT NULL, content TEXT NOT NULL
        ) STRICT;
    CREATE TABLE IF NOT EXISTS reference_packs (
        id TEXT PRIMARY KEY NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS installed_plugins (
        id TEXT PRIMARY KEY NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ai_chats (
        book_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
        messages TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (book_id, id)
    ) STRICT;
        INSERT OR IGNORE INTO planning_state VALUES (1, 0, '{}');")?;
    Ok(db)
}

pub fn library_state(projects: &Path, update: Option<&Value>) -> Result<Value> {
    let db = library_db(projects)?;
    match update {
        Some(body) => write_state(&db, body),
        None => read_state(&db),
    }
}

pub fn library_packs(projects: &Path) -> Result<Value> {
    let db = library_db(projects)?;
    let Some(mut entries) = plugins::reference_packs(&db)? else { return Ok(json!([])); };
    for entry in &mut entries { entry["managedBy"] = json!("reference-library"); }
    let mut stmt = db.prepare("SELECT content FROM reference_packs ORDER BY id")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    for row in rows { entries.push(serde_json::from_str(&row?)?); }
    Ok(json!(entries))
}

/// AI 会话（1.8.4）：落库并跟书绑定。
///
/// 之前这份历史只存在 localStorage 里：清一次浏览器缓存就全没了，而且两台机器
/// 各自一份。放 library.db 是因为它本来就在「库级」这一层，加一列 `book_id`
/// 就能同时满足「跟书走」和「一次查询取回这本书的全部会话」。
pub fn ai_chats(projects: &Path, book: &str) -> Result<Value> {
    if !valid_id(book) {
        return Err(Error::Invalid("作品标识无效"));
    }
    let db = library_db(projects)?;
    let mut stmt = db.prepare(
        "SELECT id, title, messages, updated_at FROM ai_chats WHERE book_id = ?1
         ORDER BY updated_at DESC LIMIT 30",
    )?;
    let rows = stmt.query_map([book], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
        ))
    })?;
    let mut chats = Vec::new();
    for row in rows {
        let (id, title, messages, updated_at) = row?;
        chats.push(json!({
            "id": id,
            "title": title,
            "messages": serde_json::from_str::<Value>(&messages)?,
            "updatedAt": updated_at,
        }));
    }
    Ok(Value::Array(chats))
}

/// 写入/覆盖一条会话。`updated_at` 由后端给（前端时钟不可信，也不该让两台机器比时间）。
pub fn save_ai_chat(projects: &Path, book: &str, id: &str, body: &Value) -> Result<Value> {
    if !valid_id(book) || !valid_id(id) {
        return Err(Error::Invalid("会话标识无效"));
    }
    let messages = &body["messages"];
    if !messages.is_array() {
        return Err(Error::Invalid("会话内容格式无效"));
    }
    let encoded = serde_json::to_string(messages)?;
    // 单条会话上限：一部长篇的一轮问答通常几十 KB，2 MB 足够，也挡住误存整本书
    if encoded.len() > 2 * 1024 * 1024 {
        return Err(Error::Invalid("会话内容超过 2 MB 上限"));
    }
    let title = body["title"].as_str().unwrap_or("新对话").trim();
    let title: String = title.chars().take(120).collect();
    let updated_at = now_ms();
    let db = library_db(projects)?;
    db.execute(
        "INSERT INTO ai_chats (book_id, id, title, messages, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(book_id, id) DO UPDATE SET title = ?3, messages = ?4, updated_at = ?5",
        params![book, id, if title.is_empty() { "新对话" } else { &title }, encoded, updated_at],
    )?;
    // 只留最近的 30 条：跟以前 localStorage 的口径一致，避免库无限长
    db.execute(
        "DELETE FROM ai_chats WHERE book_id = ?1 AND id NOT IN
         (SELECT id FROM ai_chats WHERE book_id = ?1 ORDER BY updated_at DESC LIMIT 30)",
        [book],
    )?;
    Ok(json!({ "id": id, "updatedAt": updated_at }))
}

pub fn delete_ai_chat(projects: &Path, book: &str, id: &str) -> Result<Value> {
    if !valid_id(book) || !valid_id(id) {
        return Err(Error::Invalid("会话标识无效"));
    }
    let db = library_db(projects)?;
    db.execute("DELETE FROM ai_chats WHERE book_id = ?1 AND id = ?2", params![book, id])?;
    Ok(json!({ "ok": true }))
}

/// 改会话标题（1.8.5）。
///
/// 标题原来是「第一条消息前 20 字」，30 条会话攒下来全是「帮我想想这个……」开头，
/// 彼此分不清。这里只动 `title`：**不碰 `updated_at`**——重命名不是一次对话活动，
/// 不该把会话顶到列表最前面，也不能把最旧的那条挤进 30 条上限外被裁掉。
pub fn rename_ai_chat(projects: &Path, book: &str, id: &str, body: &Value) -> Result<Value> {
    if !valid_id(book) || !valid_id(id) {
        return Err(Error::Invalid("会话标识无效"));
    }
    let raw = body["title"].as_str().unwrap_or("").trim();
    // 空标题不接受：列表里出现一条没有名字的会话，比叫「新对话」更难找
    if raw.is_empty() {
        return Err(Error::Invalid("标题不能为空"));
    }
    let title: String = raw.chars().take(120).collect();
    let db = library_db(projects)?;
    let hit = db.execute(
        "UPDATE ai_chats SET title = ?3 WHERE book_id = ?1 AND id = ?2",
        params![book, id, title],
    )?;
    if hit == 0 {
        return Err(Error::Missing("这条 AI 会话"));
    }
    Ok(json!({ "ok": true, "title": title }))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn change_pack(projects: &Path, id: &str, expected: Option<i64>, pack: Option<&Value>) -> Result<Value> {    if !plugins::valid_pack_id(id) {
        return Err(Error::Invalid("资料包标识无效"));
    }
    let mut db = library_db(projects)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let provided = plugins::reference_packs(&tx)?.ok_or(Error::Missing("参考资料库插件"))?;
    if provided.iter().any(|pack| pack["id"] == id) { return Err(Error::Invalid("这个资料包由插件管理")); }
    let latest: Option<i64> = tx.query_row("SELECT version FROM reference_packs WHERE id = ?1", [id], |row| row.get(0)).optional()?;
    if latest != expected { return Err(Error::Stale); }
    if let Some(pack) = pack {
        let version = pack["version"].as_i64().filter(|version| *version > latest.unwrap_or(0)).ok_or(Error::Invalid("请选择更新的资料包版本"))?;
        if pack["id"].as_str() != Some(id) || pack["format"] != 1
            || pack["entries"].as_array().is_none_or(|entries| entries.is_empty() || entries.len() > 10000) {
            return Err(Error::Invalid("资料包格式无效"));
        }
        let content = serde_json::to_string(pack)?;
        if content.len() > 6 * 1024 * 1024 { return Err(Error::Invalid("单个资料包最多 6 MB")); }
        tx.execute("INSERT INTO reference_packs VALUES (?1, ?2, ?3)
            ON CONFLICT(id) DO UPDATE SET version = excluded.version, content = excluded.content", params![id, version, content])?;
    } else {
        tx.execute("DELETE FROM reference_packs WHERE id = ?1", [id])?;
    }
    tx.commit()?;
    Ok(json!({"changed": true}))
}

fn append_revision(tx: &Transaction<'_>, branch: &str, document: &str, hash: &str, source: &str, label: &str) -> Result<String> {
    let parent: Option<String> = tx.query_row("SELECT revision_id FROM branch_heads WHERE branch_id = ?1 AND document_id = ?2",
        params![branch, document], |row| row.get(0)).optional()?;
    let id = new_id();
    tx.execute("INSERT INTO revisions VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, branch, document, parent, hash, source, now(), label])?;
    tx.execute("INSERT INTO branch_heads VALUES (?1, ?2, ?3)
        ON CONFLICT(branch_id, document_id) DO UPDATE SET revision_id = excluded.revision_id", params![branch, document, id])?;
    Ok(id)
}

fn work_row(db: &Connection, branch: &str, document: &str) -> Result<Option<(i64, String)>> {
    Ok(db.query_row("SELECT generation, object_hash FROM autosave_state WHERE branch_id = ?1 AND document_id = ?2",
        params![branch, document], |row| Ok((row.get(0)?, row.get(1)?))).optional()?)
}

fn ensure_group(db: &Connection, group_id: Option<&str>) -> Result<()> {
    if let Some(id) = group_id {
        let found = db.query_row("SELECT 1 FROM manuscript_groups WHERE id = ?1", [id], |_| Ok(())).optional()?;
        if found.is_none() { return Err(Error::Missing("该卷或集")); }
    }
    Ok(())
}

/// 回收「没人引用」的内容对象。
///
/// ⚠️ 必须三表联合：`revisions` ∪ `autosave_state` ∪ `operation_receipts`。
///
/// **这个联合的价值有两层，第二层才是关键：**
///
/// 第一层（与 `store.rs` 的 GC 判空口径一致）：`content_objects` 同时被三张表引用，
/// 漏掉任何一张都可能把「还在用」的对象判成孤儿。
///
/// 第二层（**迁移腐化**，编译期抓不到）：下面这三张表名是**当前事实的快照**。
/// 将来任何一次迁移新增一张引用 `content_objects` 的表（导出快照、AI 上下文缓存、
/// 版本对比基线……都可能），这个查询会**静默漏掉**它，然后在用户点「清空重建」时抛
/// `FOREIGN KEY constraint failed` → `Error::Database` → 用户看到
/// 「数据库暂时无法读写，请检查磁盘空间与作品目录」——**指向磁盘，实际是漏了一张表**。
/// `tests/verify-fk-accident-model-180.py` 里有一条断言守着这件事：它把这里写死的表名
/// 集合与 `PRAGMA foreign_key_list` 动态查出的集合比对，新增表未纳入时立刻报红。
///
/// **关于「GC 早于删表」这个反例（实测，别再把它安到当前顺序上）**：
/// 「只查 `revisions` 会删掉仍在用的对象」只在 GC **早于**删表时成立。本函数的调用点在
/// 删完 7 张表**之后**，那一刻引用表已空，单表与三表**实测结果完全相同**
/// （12 个对象 → 单表 12 / 三表 12）。
/// 真正会出事的是**把 GC 挪到删表之前**（将来重构时很容易犯）：那个顺序下单表会选出
/// 仅被 `operation_receipts` 引用的对象 → DELETE 被外键拦住 → 整批回滚 →
/// 整个 `apply_structure` 失败。
///
/// 也就是说：**错的表现是「整批失败、功能做不成」，不是「静默损坏」**。
/// 别把它当成「能删掉、事后补偿」的容错去做 —— 那方向是错的。
fn collect_garbage(tx: &Transaction<'_>) -> Result<Vec<String>> {
    let mut stmt = tx.prepare(
        "SELECT hash FROM content_objects AS co WHERE NOT EXISTS (
             SELECT 1 FROM revisions AS r WHERE r.object_hash = co.hash
             UNION ALL
             SELECT 1 FROM autosave_state AS a WHERE a.object_hash = co.hash
             UNION ALL
             SELECT 1 FROM operation_receipts AS o WHERE o.object_hash = co.hash)",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// 标题校验：与 `service.rs` 的 `title()` 同口径（≤100 字符、非空）。
/// 放在 store 层是因为这里才是真正的写盘路径 —— 绕过 service 直接调用也不会写脏数据。
fn check_title(value: &str) -> Result<()> {
    let trimmed = value.trim();
    if trimmed.chars().count() > 100 {
        return Err(Error::Invalid("名称最多 100 个字符"));
    }
    if trimmed.is_empty() {
        return Err(Error::Invalid("请输入名称"));
    }
    Ok(())
}

fn receipt(db: &Transaction<'_>, branch: &str, operation: &str) -> Result<Option<Receipt>> {
    let result = db.query_row("SELECT operation_kind, document_id, expected_generation,
        object_hash, committed_generation, revision_id, branch_id FROM operation_receipts WHERE operation_id = ?1",
        [operation], |row| Ok((Receipt { kind: row.get(0)?, document: row.get(1)?, generation: row.get(2)?,
            hash: row.get(3)?, saved_generation: row.get(4)?, revision: row.get(5)? }, row.get::<_, String>(6)?))).optional()?;
    match result {
        Some((_, actual)) if actual != branch => Err(Error::OperationConflict),
        Some((receipt, _)) => Ok(Some(receipt)),
        None => Ok(None),
    }
}

fn validate_document(document: &str, value: &Value) -> Result<()> {
    if value.get("schema_version").and_then(Value::as_i64) != Some(1)
        || value.get("document_id").and_then(Value::as_str) != Some(document) {
        return Err(Error::Invalid("文稿编号或格式不一致"));
    }
    let nodes = value.get("nodes").and_then(Value::as_array).ok_or(Error::Invalid("缺少文稿节点"))?;
    let mut ids = HashSet::new();
    for node in nodes {
        let id = node.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()).ok_or(Error::Invalid("缺少节点编号"))?;
        if !ids.insert(id) || node.get("type").and_then(Value::as_str).is_none_or(str::is_empty) {
            return Err(Error::Invalid("节点编号重复或缺少节点类型"));
        }
        // 1.5.0 P0：content 必须是 run 数组。旧实现只看 id/type，把 content 写成
        // 字符串也照收，前端 `(content ?? []).map` 直接抛异常整树卸载 → 全窗白屏。
        // 这里只拦**新写入**；读路径不校验，历史库里已有的畸形稿仍能打开（前端兜底）。
        match node.get("content") {
            None | Some(Value::Null) => {}
            Some(Value::Array(runs)) => {
                for run in runs {
                    let object = run.as_object().ok_or(Error::Invalid("段落内容格式不正确"))?;
                    if let Some(text) = object.get("text") {
                        if !text.is_string() {
                            return Err(Error::Invalid("段落文字格式不正确"));
                        }
                    }
                    if let Some(marks) = object.get("marks") {
                        if !marks.is_array() {
                            return Err(Error::Invalid("段落标记格式不正确"));
                        }
                    }
                }
            }
            Some(_) => return Err(Error::Invalid("段落内容必须是数组")),
        }
    }
    Ok(())
}

fn digest(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut result = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        result.push(HEX[usize::from(byte >> 4)] as char);
        result.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    result
}

fn read_content(root: &Path, hash: &str) -> Result<Vec<u8>> {
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return Err(Error::Corrupt);
    }
    let bytes = fs::read(root.join("history/objects").join(format!("{hash}.json")))?;
    if digest(&bytes) != hash { return Err(Error::Corrupt); }
    Ok(bytes)
}

fn publish(root: &Path, hash: &str, bytes: &[u8], stage: &impl Fn(Stage)) -> Result<()> {
    let objects = root.join("history/objects");
    let destination = objects.join(format!("{hash}.json"));
    if destination.try_exists()? {
        read_content(root, hash)?;
        return Ok(());
    }
    let temporary = objects.join(format!("{}.tmp", new_id()));
    let mut file = OpenOptions::new().create_new(true).write(true).open(&temporary)?;
    let result = (|| -> Result<()> {
        let middle = bytes.len() / 2;
        file.write_all(&bytes[..middle])?;
        stage(Stage::TemporaryWritten);
        file.write_all(&bytes[middle..])?;
        file.sync_all()?;
        drop(file);
        fs::hard_link(&temporary, destination)?;
        #[cfg(unix)]
        fs::File::open(objects)?.sync_all()?;
        Ok(())
    })();
    let _ = fs::remove_file(temporary);
    result?;
    stage(Stage::ObjectPublished);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, process::{self, Command}};

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let path = env::temp_dir().join(format!("taleweaver-rust-{}", new_id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn fixture(kind: ProjectType, document: &str) -> Value {
        let source = match kind {
            ProjectType::Novel => include_str!("../../tests/fixtures/novel.json"),
            _ => include_str!("../../tests/fixtures/script.json"),
        };
        let mut value: Value = serde_json::from_str(source).unwrap();
        value["document_id"] = json!(document);
        value
    }

    #[test]
    fn reference_plugin_lifecycle_preserves_the_project_and_personal_reference_packs() {
        let scratch = Scratch::new();
        let manifest: Value = serde_json::from_str(include_str!("../../plugins/taleweaver-reference-library.twplugin")).unwrap();
        assert_eq!(installed_plugins(&scratch.0).unwrap(), json!([]));
        assert_eq!(library_packs(&scratch.0).unwrap(), json!([]));
        assert!(change_pack(&scratch.0, "personal", None, None).is_err());
        let created = create(&scratch.0, ProjectType::Novel, "插件测试作品".into()).unwrap();
        let project = Project::open(&scratch.0, &created.id).unwrap();
        let author_data = json!({"cards":[{"id":"one","name":"已有设定","source":{"id":"china-modern","entry":"5"}}]});
        project.update_planning(&json!({"generation":0,"content":author_data})).unwrap();
        assert_eq!(change_reference_plugin(&scratch.0, None, &manifest).unwrap()[0]["packCount"], 13);
        assert_eq!(library_packs(&scratch.0).unwrap().as_array().unwrap().len(), 13);
        let mut personal = manifest["packs"][0].clone();
        personal["id"] = json!("personal");
        change_pack(&scratch.0, "personal", None, Some(&personal)).unwrap();
        assert!(change_pack(&scratch.0, "china-modern", Some(1), None).is_err());
        let mut invalid = manifest.clone();
        invalid["apiVersion"] = json!(2);
        assert!(change_reference_plugin(&scratch.0, Some(1), &invalid).is_err());
        let mut upgrade = manifest.clone();
        upgrade["version"] = json!(2);
        change_reference_plugin(&scratch.0, Some(1), &upgrade).unwrap();
        assert!(matches!(change_reference_plugin(&scratch.0, Some(1), &Value::Null), Err(Error::Stale)));
        change_reference_plugin(&scratch.0, Some(2), &Value::Null).unwrap();
        assert_eq!(project.planning().unwrap()["content"], author_data);
        assert_eq!(library_packs(&scratch.0).unwrap(), json!([]));
        change_reference_plugin(&scratch.0, None, &manifest).unwrap();
        let packs = library_packs(&scratch.0).unwrap();
        assert_eq!(packs.as_array().unwrap().len(), 14);
        assert!(packs.as_array().unwrap().iter().any(|pack| pack["id"] == "personal" && pack["managedBy"].is_null()));
    }

    #[test]
    fn automatic_history_is_a_single_slot_overwritten_on_every_save() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "合成作品".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let details = project.details().unwrap();
        let id = details["documents"][0]["id"].as_str().unwrap();
        let first = fixture(ProjectType::Novel, id);
        project.save(id, 0, &new_id(), &first).unwrap();
        let history = project.history(id).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].source, "automatic");
        assert_eq!(history[0].label, "自动保存");
        let slot_id = history[0].id.clone();

        // 每次落盘覆盖同一槽位，不新增行
        let changed = blank_document(id);
        project.save(id, 1, &new_id(), &changed).unwrap();
        let history = project.history(id).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, slot_id);
        assert_eq!(project.revision(id, &slot_id).unwrap(), changed);

        // 手动定稿才产生正式版本行
        project.create_revision(id, 2, &new_id(), "正式版本").unwrap();
        let history = project.history(id).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].source, "manual");
        assert_eq!(history[1].source, "automatic");
    }

    #[test]
    fn writing_progress_follows_commits_without_counting_restores_or_retries() {
        let scratch = Scratch::new();
        let summary = create(&scratch.0, ProjectType::Novel, "统计验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &summary.id).unwrap();
        let details = project.details().unwrap();
        let id = details["documents"][0]["id"].as_str().unwrap();
        let content = json!({"schema_version":1,"document_id":id,"nodes":[{"id":"one","type":"paragraph","content":[{"text":"中 文\n😀"}]}]});
        let operation = new_id();
        let day = "2026-12-05";
        project.save_writing(id, 0, &operation, &content, day).unwrap();
        project.save_writing(id, 0, &operation, &content, day).unwrap();
        assert_eq!(project.writing_days().unwrap()[day], 3);
        assert_eq!(project.details().unwrap()["documents"][0]["word_count"], 3);
        project.save(id, 1, &new_id(), &blank_document(id)).unwrap();
        assert_eq!(project.writing_days().unwrap()[day], 3);
        assert_eq!(project.details().unwrap()["documents"][0]["word_count"], 0);
    }

    #[test]
    fn backup_verifies_and_restores_as_an_independent_project_then_rejects_damage() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Stage, "合成剧本".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let details = project.details().unwrap();
        let id = details["documents"][0]["id"].as_str().unwrap();
        let content = fixture(ProjectType::Stage, id);
        let saved = project.save(id, 0, &new_id(), &content).unwrap();
        project.create_revision(id, 1, &new_id(), "初稿").unwrap();
        let backup = project.export_backup(&scratch.0).unwrap();
        assert_eq!(inspect_backup(&backup.path).unwrap().revisions, 2);
        assert_eq!(list(&scratch.0).unwrap().len(), 1);
        let restored = restore_backup(&scratch.0, &backup.path).unwrap();
        assert_ne!(restored.id, created.id);
        let copy = Project::open(&scratch.0, &restored.id).unwrap();
        assert_eq!(copy.working(id).unwrap().document, content);
        assert_eq!(copy.history(id).unwrap()[0].label, "初稿");
        assert_eq!(copy.details().unwrap()["type"], "stage");
        fs::write(backup.path.join("history/objects").join(format!("{}.json", saved.hash)), b"damaged").unwrap();
        assert!(matches!(inspect_backup(&backup.path), Err(Error::Corrupt)));
        assert!(matches!(restore_backup(&scratch.0, &backup.path), Err(Error::Corrupt)));
        assert_eq!(list(&scratch.0).unwrap().len(), 2);
        assert_eq!(project.working(id).unwrap().document, content);
    }

    #[test]
    fn snapshot_keeps_the_earlier_structure_and_backup_can_restore_its_snapshots() {
        let scratch = Scratch::new();
        let service = crate::service::Service::new(scratch.0.clone(), scratch.0.join(".config")).unwrap();
        let call = |method: &str, path: &str, body: Value| {
            service.request(method, path, &body).unwrap_or_else(|error| panic!("{method} {path}: {error:?}"))
        };
        let original = call("POST", "/projects", json!({"type":"novel","title":"原作品"}));
        let id = original["id"].as_str().unwrap();
        let base = format!("/projects/{id}");
        let snapshots = call("POST", &format!("{base}/snapshots"), json!({"label":"初稿存档"}));
        let snapshot = snapshots[0]["id"].as_str().unwrap();
        call("POST", &format!("{base}/documents"), json!({"title":"后续章节"}));
        assert_eq!(call("GET", &base, Value::Null)["documents"].as_array().unwrap().len(), 2);
        let backup = call("POST", &format!("{base}/backup"), json!({"path":scratch.0}));
        let recovered = call("POST", "/projects/backup/restore", json!({"path":backup["path"]}));
        let recovered_id = recovered["id"].as_str().unwrap();
        let recovered_snapshots = call("GET", &format!("/projects/{recovered_id}/snapshots"), Value::Null);
        assert_eq!(recovered_snapshots[0]["id"], snapshot);
    }

    #[test]
    fn both_project_kinds_reopen_with_work_and_named_history_independent() {
        let scratch = Scratch::new();
        for kind in [ProjectType::Novel, ProjectType::Stage] {
            let created = create(&scratch.0, kind, "合成作品".into()).unwrap();
            let mut project = Project::open(&scratch.0, &created.id).unwrap();
            let document = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
            let first = fixture(kind, &document);
            let operation = new_id();
            assert_eq!(project.save(&document, 0, &operation, &first).unwrap().generation, 1);
            assert_eq!(project.save(&document, 0, &operation, &first).unwrap().generation, 1);
            let version_operation = new_id();
            project.create_revision(&document, 1, &version_operation, "第一稿").unwrap();
            assert!(matches!(project.create_revision(&document, 1, &version_operation, "不同名称"), Err(Error::OperationConflict)));
            let mut changed = first.clone();
            changed["nodes"][0]["qa_marker"] = json!("保留扩展字段");
            assert!(matches!(project.save(&document, 0, &operation, &changed), Err(Error::OperationConflict)));
            assert!(matches!(project.save(&document, 0, &new_id(), &changed), Err(Error::Stale)));
            project.save(&document, 1, &new_id(), &changed).unwrap();
            let second = project.add_document("后来新增".into(), None).unwrap();
            drop(project);
            let reopened = Project::open(&scratch.0, &created.id).unwrap();
            let work = reopened.working(&document).unwrap();
            assert_eq!(work.document, changed);
            assert_eq!(work.generation, 2);
            assert_eq!(work.history[0].label, "第一稿");
            assert_eq!(reopened.revision(&document, &work.history[0].id).unwrap(), first);
            assert_eq!(reopened.working(&second.id).unwrap().generation, 0);
        }
    }

    #[test]
    fn opens_demo_manifest_and_sqlite_v1_without_changing_its_existing_objects() {
        let scratch = Scratch::new();
        let folder_id = new_id();
        let document = new_id();
        let branch = new_id();
        let manifest_id = new_id();
        let project = scratch.0.join(&folder_id);
        fs::create_dir_all(project.join("database")).unwrap();
        fs::create_dir_all(project.join("history/objects")).unwrap();
        fs::write(project.join("project.json"), json!({"project_id": manifest_id, "project_type": "novel", "format_version": 1, "title": "旧 Demo"}).to_string()).unwrap();
        let mut db = Connection::open(project.join("database/project.db")).unwrap();
        db.execute_batch(MIGRATIONS[0]).unwrap();
        db.pragma_update(None, "user_version", 1).unwrap();
        db.execute("INSERT INTO migration_history VALUES (1, ?1)", [now()]).unwrap();
        let known = fixture(ProjectType::Novel, &document);
        let formatted = serde_json::to_vec_pretty(&known).unwrap();
        let hash = digest(&formatted);
        fs::write(project.join("history/objects").join(format!("{hash}.json")), &formatted).unwrap();
        let tx = db.transaction().unwrap();
        tx.execute("INSERT INTO project_info VALUES (1, ?1, 'novel', 1)", [&manifest_id]).unwrap();
        tx.execute("INSERT INTO branches VALUES (?1, 'main', 1)", [&branch]).unwrap();
        tx.execute("INSERT INTO documents VALUES (?1, NULL, 'chapter', '既有章节', 0)", [&document]).unwrap();
        tx.execute("INSERT INTO content_objects VALUES (?1)", [&hash]).unwrap();
        let previous_revision = new_id();
        tx.execute("INSERT INTO revisions VALUES (?1, ?2, ?3, NULL, ?4, 'manual', ?5)",
            params![previous_revision, branch, document, hash, now()]).unwrap();
        tx.execute("INSERT INTO autosave_state VALUES (?1, ?2, 1, ?3, ?4)", params![branch, document, hash, now()]).unwrap();
        tx.execute("INSERT INTO branch_heads VALUES (?1, ?2, ?3)", params![branch, document, previous_revision]).unwrap();
        tx.commit().unwrap();
        drop(db);
        let mut app = Project::open(&scratch.0, &folder_id).unwrap();
        assert_eq!(app.working(&document).unwrap().document, known);
        assert_eq!(app.revision(&document, &previous_revision).unwrap(), known);
        app.create_revision(&document, 1, &new_id(), "桌面版另存").unwrap();
        assert_eq!(app.history(&document).unwrap().len(), 2);
        assert_eq!(fs::read(project.join("history/objects").join(format!("{hash}.json"))).unwrap(), formatted);
    }

    #[test]
    fn desktop_service_routes_writes_and_exposes_recovery_when_work_is_corrupt() {
        let scratch = Scratch::new();
        let service = crate::service::Service::new(scratch.0.clone(), scratch.0.join(".config")).unwrap();
        let call = |method: &str, path: &str, body: Value| {
            service.request(method, path, &body).unwrap_or_else(|error| panic!("{method} {path}: {}", serde_json::to_value(error).unwrap()))
        };
        let created = call("POST", "/projects", json!({"type":"stage","title":"桌面验收剧本"}));
        let id = created["id"].as_str().unwrap();
        let project_path = format!("/projects/{id}");
        let project = call("GET", &project_path, Value::Null);
        let document = project["documents"][0]["id"].as_str().unwrap();
        let path = format!("{project_path}/documents/{document}");
        let first = fixture(ProjectType::Stage, document);
        call("PUT", &format!("{path}/work"), json!({"generation": 0, "operationId": new_id(), "document": first}));
        let history = call("POST", &format!("{path}/revisions"), json!({"generation":1, "operationId": new_id(), "label":"基准"}));
        let revision_id = history[0]["id"].as_str().unwrap();
        let mut changed = first.clone();
        changed["nodes"][0]["qa_marker"] = json!("更新草稿");
        let saved = call("PUT", &format!("{path}/work"), json!({"generation": 1, "operationId": new_id(), "document": changed}));
        let hash = saved["hash"].as_str().unwrap();
        fs::write(scratch.0.join(id).join("history/objects").join(format!("{hash}.json")), b"{}").unwrap();
        let damaged = call("GET", &path, Value::Null);
        assert_eq!(damaged["recovery"], true);
        assert_eq!(damaged["generation"], 2);
        let prior = call("GET", &format!("{path}/revisions/{revision_id}"), Value::Null);
        assert_eq!(prior, first);
        call("PUT", &format!("{path}/work"), json!({"generation": 2, "operationId": new_id(), "document": prior}));
        let restored = call("GET", &path, Value::Null);
        assert_eq!(restored["recovery"], false);
        assert_eq!(restored["document"], first);
    }

    #[test]
    #[ignore = "run explicitly by the process-exit test with isolated fixture paths"]
    fn child_writer() {
        let Ok(path) = env::var("TALEWEAVER_TEST_FIXTURE") else { return; };
        let request: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        let text = |key: &str| request[key].as_str().unwrap();
        let mut project = Project::open(Path::new(text("root")), text("project")).unwrap();
        let stage = |stage| {
            if format!("{stage:?}") == text("stage") { process::exit(73); }
        };
        if text("stage") == "RevisionPending" {
            project.revise_with(text("document"), 1, text("operation"), "应回滚版本", stage).unwrap();
        } else {
            project.save_with(text("document"), 1, text("operation"), &request["value"], stage).unwrap();
        }
        panic!("process did not reach the requested stage");
    }

    #[test]
    fn grouping_changes_metadata_without_changing_document_identity_or_revision() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Stage, "合成舞台作品".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let details = project.details().unwrap();
        assert_eq!(details["type"], "stage");
        let document = details["documents"][0]["id"].as_str().unwrap();
        let content = fixture(ProjectType::Stage, document);
        project.save(document, 0, &new_id(), &content).unwrap();
        project.create_revision(document, 1, &new_id(), "旧稿").unwrap();
        let version = project.history(document).unwrap()[0].id.clone();
        let act = project.add_group("第二幕".into()).unwrap();
        project.update_document(document, "调整后的第一场", Some(&act.id)).unwrap();
        let next = project.add_document("第二场".into(), Some(&act.id)).unwrap();
        assert!(matches!(project.update_document(document, "无效移动", Some(&new_id())), Err(Error::Missing(_))));
        drop(project);
        let reopened = Project::open(&scratch.0, &created.id).unwrap();
        let details = reopened.details().unwrap();
        // 新建作品自带上级分组「第一幕」，这里新增的是第二个分组
        assert_eq!(details["groups"][0]["title"], "第一幕");
        assert_eq!(details["groups"][1]["id"], act.id);
        assert_eq!(details["documents"][0]["id"], document);
        assert_eq!(details["documents"][0]["title"], "调整后的第一场");
        assert_eq!(details["documents"][1]["id"], next.id);
        assert_eq!(reopened.revision(document, &version).unwrap(), content);
    }

    #[test]
    fn shelf_metadata_and_edit_time_round_trip_through_the_manifest() {
        let scratch = Scratch::new();
        let created = create_with(&scratch.0, ProjectType::Novel, "元数据验收".into(), &json!({
            "author": "某人", "status": "挖坑中", "coverColor": "#4E8FA3", "icon": "w-staff", "iconColor": "#FFFDF8",
        })).unwrap();
        assert_eq!(created.status.as_deref(), Some("挖坑中"));
        assert_eq!(created.icon.as_deref(), Some("w-staff"));
        assert_eq!(created.cover_color.as_deref(), Some("#4E8FA3"));
        assert_eq!(created.word_count, 0);

        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        // 只改出现过的键：状态换掉，封面图片清空，其余不动
        project.update_project_info(&json!({"status": "已弃坑", "coverImage": null})).unwrap();
        let details = project.details().unwrap();
        assert_eq!(details["status"], "已弃坑");
        assert_eq!(details["author"], "某人");
        assert_eq!(details["iconColor"], "#FFFDF8");
        assert!(details["coverImage"].is_null());
        // 不合法的值一律拒绝
        assert!(matches!(project.update_project_info(&json!({"status": "连载中"})), Err(Error::Invalid(_))));
        assert!(matches!(project.update_project_info(&json!({"coverColor": "red"})), Err(Error::Invalid(_))));
        assert!(matches!(project.update_project_info(&json!({"icon": "带 空格"})), Err(Error::Invalid(_))));
        assert!(matches!(project.update_project_info(&json!({"title": "  "})), Err(Error::Invalid(_))));

        // 编辑时长：按天累计，日期与分钟数都校验
        assert_eq!(project.add_edit_minutes("2026-12-06", 1).unwrap(), 1);
        assert_eq!(project.add_edit_minutes("2026-12-06", 2).unwrap(), 3);
        assert_eq!(project.add_edit_minutes("2026-12-07", 1).unwrap(), 4);
        assert!(matches!(project.add_edit_minutes("2026-13-01", 1), Err(Error::Invalid(_))));
        assert!(matches!(project.add_edit_minutes("2026-12-06", 0), Err(Error::Invalid(_))));

        // 书架列表带上状态、封面与两项统计
        let listed = list(&scratch.0).unwrap();
        let summary = listed.iter().find(|p| p.id == created.id).unwrap();
        assert_eq!(summary.status.as_deref(), Some("已弃坑"));
        assert_eq!(summary.edit_minutes, 4);
        assert_eq!(summary.word_count, 0);
    }

    #[test]
    fn new_project_starts_with_a_parent_group_and_prefixed_first_title() {
        let scratch = Scratch::new();
        // 小说=第一卷-第一章、影视=第一集-第一场、舞台=第一幕-第一场、动漫=第一集-第一分镜、短剧=单层第一集
        for (kind, group, title) in [
            (ProjectType::Novel, Some("第一卷"), "第一卷-第一章"),
            (ProjectType::Film, Some("第一集"), "第一集-第一场"),
            (ProjectType::Stage, Some("第一幕"), "第一幕-第一场"),
            (ProjectType::Animation, Some("第一集"), "第一集-第一分镜"),
            (ProjectType::Short, None, "第一集"),
        ] {
            let created = create(&scratch.0, kind, "上级前缀验收".into()).unwrap();
            let project = Project::open(&scratch.0, &created.id).unwrap();
            let details = project.details().unwrap();
            assert_eq!(details["documents"][0]["title"], title, "{}", kind.as_str());
            match group {
                Some(name) => {
                    assert_eq!(details["groups"].as_array().unwrap().len(), 1, "{}", kind.as_str());
                    assert_eq!(details["groups"][0]["title"], name, "{}", kind.as_str());
                    assert_eq!(details["documents"][0]["group_id"], details["groups"][0]["id"], "{}", kind.as_str());
                }
                None => assert!(details["groups"].as_array().unwrap().is_empty(), "短剧不应建分组"),
            }
        }

        // 导出与预览：标题里与分组名重复的前缀要去掉
        let created = create(&scratch.0, ProjectType::Novel, "去前缀验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        project.save(&id, 0, &new_id(), &json!({"schema_version":1,"document_id":id,"nodes":[
            {"id":"p1","type":"paragraph","content":[{"text":"正文一句。"}]}
        ]})).unwrap();
        let preview = project.preview("chapter", Some(&id)).unwrap();
        let text = preview.to_string();
        assert!(text.contains("第一章"), "预览应含去掉前缀的章节名：{text}");
        assert!(!text.contains("第一卷-第一章"), "预览不应重复上级前缀：{text}");
        let txt = String::from_utf8(fs::read(project.export("chapter", Some(&id), "txt", &scratch.0, false, false, None).unwrap()).unwrap()).unwrap();
        assert!(!txt.contains("第一卷-第一章"), "导出不应重复上级前缀：{txt}");
        assert!(txt.contains("正文一句。"), "导出应含正文：{txt}");
    }

    #[test]
    fn actual_process_exits_preserve_the_last_commit_and_revision_head() {
        for stage in [Stage::TemporaryWritten, Stage::ObjectPublished, Stage::WorkCommitted, Stage::RevisionPending] {
            let scratch = Scratch::new();
            let created = create(&scratch.0, ProjectType::Novel, "中断试验".into()).unwrap();
            let mut project = Project::open(&scratch.0, &created.id).unwrap();
            let document = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
            let first = fixture(ProjectType::Novel, &document);
            project.save(&document, 0, &new_id(), &first).unwrap();
            project.create_revision(&document, 1, &new_id(), "基准版本").unwrap();
            let revision = project.history(&document).unwrap()[0].id.clone();
            drop(project);
            let mut changed = first.clone();
            changed["nodes"][0]["qa_marker"] = json!("第二次保存");
            let operation = new_id();
            let file = scratch.0.join("test-request.json");
            fs::write(&file, json!({"stage": format!("{stage:?}"), "root": scratch.0,
                "project": created.id, "document": document, "operation": operation, "value": changed}).to_string()).unwrap();
            let exit = Command::new(env::current_exe().unwrap()).args(["--ignored", "--exact", "store::tests::child_writer"])
                .env("TALEWEAVER_TEST_FIXTURE", &file).output().unwrap();
            assert_eq!(exit.status.code(), Some(73), "{}", String::from_utf8_lossy(&exit.stderr));
            let mut reopened = Project::open(&scratch.0, &created.id).unwrap();
            let work = reopened.working(&document).unwrap();
            assert_eq!(work.history.len(), 2);
            assert!(work.history.iter().any(|h| h.id == revision));
            if stage == Stage::WorkCommitted {
                assert_eq!(work.generation, 2);
                assert_eq!(work.document, changed);
                assert_eq!(reopened.save(&document, 1, &operation, &changed).unwrap().generation, 2);
            } else {
                assert_eq!(work.generation, 1);
                assert_eq!(work.document, first);
            }
        }
    }

    #[test]
    fn markers_count_repeated_mentions_even_when_only_first_is_marked() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "提及计数验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        // 自动高亮只标首次：「李昂」在正文出现两次，只有第一处带 character mark。
        let content = json!({"schema_version":1,"document_id":id,"nodes":[
            {"id":"p1","type":"paragraph","content":[
                {"text":"李昂","marks":[{"type":"character","attrs":{"refId":"role-1","label":"李昂","color":"#4E8FA3","format":"underline"}}]},
                {"text":"刚刚来到机场。"}
            ]},
            {"id":"p2","type":"paragraph","content":[{"text":"李昂有些无奈。"}]}
        ]});
        project.save(&id, 0, &new_id(), &content).unwrap();
        let markers = project.markers().unwrap();
        let hits: Vec<&Value> = markers.as_array().unwrap().iter()
            .filter(|m| m["type"] == "character" && m["refId"] == "role-1").collect();
        assert_eq!(hits.len(), 1, "只有第一处带标记");
        assert_eq!(hits[0]["count"], 2, "提及次数应数正文里实际出现的两次");
    }

    /// 1.4.0 T03：名字扫描兜底。零标记章 / 子设定 / 称谓 / 高亮关闭都要统计；
    /// 已有标记的条目不重复补 synthetic。
    #[test]
    fn markers_synthetic_scan_covers_unmarked_names_aliases_and_children() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "提及兜底验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        // 全书无任何 character / setting 标记：旧行为 markers() 一条不出 → 提及章节永远空
        let content = json!({"schema_version":1,"document_id":id,"nodes":[
            {"id":"p1","type":"paragraph","content":[{"text":"李昂走进大厅，阿昂紧随其后。"}]},
            {"id":"p2","type":"paragraph","content":[{"text":"玄铁令在桌上。玄铁令微微发光。李昂看了玄铁令一眼。"}]}
        ]});
        project.save(&id, 0, &new_id(), &content).unwrap();
        // 高亮全关（分类 highlight=false）：提及统计与描边解耦，照样计数
        project.update_planning(&json!({"generation":0,"content":{
            "characterCategories":[{"id":"cc1","name":"主角","color":"#4E8FA3","highlight":false}],
            "characters":[{"id":"role-1","name":"李昂","categoryId":"cc1",
                "aliases":[{"text":"阿昂","type":"昵称"}]}],
            "settingCategories":[{"id":"sc1","name":"道具","highlight":false}],
            "settings":[{"id":"set-1","name":"兵器谱","categoryId":"sc1",
                "children":[{"id":"set-2","name":"玄铁令","categoryId":"sc1"}]}]
        }})).unwrap();
        let markers = project.markers().unwrap();
        let list = markers.as_array().unwrap();
        let role: Vec<&Value> = list.iter().filter(|m| m["type"] == "character" && m["refId"] == "role-1").collect();
        assert_eq!(role.len(), 1, "零标记章应补一条 synthetic 角色提及");
        assert_eq!(role[0]["synthetic"], true);
        assert_eq!(role[0]["count"], 3, "本名 2 次（p1/p2 各一）+ 称谓 1 次 = 3");
        let child: Vec<&Value> = list.iter().filter(|m| m["type"] == "setting" && m["refId"] == "set-2").collect();
        assert_eq!(child.len(), 1, "子设定名字命中应被统计");
        assert_eq!(child[0]["count"], 3);
        assert!(list.iter().all(|m| m["refId"] != "set-1"), "正文没出现的根设定不应出现");

        // 已有标记的条目不补 synthetic：给「李昂」第一处补上手动 mark 后仍只有一条角色提及
        let marked = json!({"schema_version":1,"document_id":id,"nodes":[
            {"id":"p1","type":"paragraph","content":[
                {"text":"李昂","marks":[{"type":"character","attrs":{"refId":"role-1","label":"李昂"}}]},
                {"text":"走进大厅，阿昂紧随其后。"}
            ]},
            {"id":"p2","type":"paragraph","content":[{"text":"玄铁令在桌上。玄铁令微微发光。李昂看了玄铁令一眼。"}]}
        ]});
        project.save(&id, 1, &new_id(), &marked).unwrap();
        let markers = project.markers().unwrap();
        let list = markers.as_array().unwrap();
        let role: Vec<&Value> = list.iter().filter(|m| m["type"] == "character" && m["refId"] == "role-1").collect();
        assert_eq!(role.len(), 1, "有标记的条目维持现行为，不叠 synthetic");
        assert!(role[0]["synthetic"].is_null(), "已有标记条目不带 synthetic 字段");
        assert_eq!(role[0]["count"], 2, "count 仍按正文实际出现次数");
    }

    /// 1.4.0 T03（R4）：1 字名不参与 automark 描边，但参与提及扫描。
    #[test]
    fn markers_synthetic_scan_counts_single_char_names() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "单字名验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        project.save(&id, 0, &new_id(), &json!({"schema_version":1,"document_id":id,"nodes":[
            {"id":"p","type":"paragraph","content":[{"text":"李家的李姓后人。"}]}
        ]})).unwrap();
        project.update_planning(&json!({"generation":0,"content":{
            "characters":[{"id":"role-li","name":"李","aliases":[]}]
        }})).unwrap();
        let markers = project.markers().unwrap();
        let hits: Vec<&Value> = markers.as_array().unwrap().iter()
            .filter(|m| m["type"] == "character" && m["refId"] == "role-li").collect();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["count"], 2, "1 字名出现两次都应计入提及");
        assert_eq!(hits[0]["synthetic"], true);
    }

    #[test]
    fn delete_middle_revision_keeps_chain_and_fk_clean() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "版本链".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        project.save(&id, 0, &new_id(), &json!({"schema_version":1,"document_id":id,
            "nodes":[{"id":"p","type":"paragraph","content":[{"text":"正文。"}]}]})).unwrap();
        let mut ids = Vec::new();
        for i in 0..3 {
            project.create_revision(&id, 1, &new_id(), &format!("v{}", i + 1)).unwrap();
            // history 按 rowid 倒序，取最后一条（刚建的）
            ids.push(project.history(&id).unwrap().into_iter().find(|r| r.source == "manual").unwrap().id);
        }
        let (m1, m2, m3) = (ids[0].clone(), ids[1].clone(), ids[2].clone());

        // 删中间那版，链上后一版应改接到前一版
        project.delete_revision(&id, &m2).unwrap();
        let parent: Option<String> = project
            .db
            .query_row("SELECT parent_id FROM revisions WHERE id = ?1", [&m3], |row| row.get(0))
            .unwrap();
        assert_eq!(parent.as_deref(), Some(m1.as_str()), "m3 的父级应改成 m1");

        // 外键完整、回执无残留
        let broken: i64 = project
            .db
            .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
            .unwrap();
        assert_eq!(broken, 0, "删完不应有外键违规");
        let receipts: i64 = project
            .db
            .query_row("SELECT count(*) FROM operation_receipts WHERE revision_id = ?1", [&m2], |row| row.get(0))
            .unwrap();
        assert_eq!(receipts, 0);

        // 1.3.0（T03）：三版同内容共享同一对象，删中间版不得回收（GC 共享面）
        let objects: i64 = project
            .db
            .query_row("SELECT count(*) FROM content_objects", [], |row| row.get(0))
            .unwrap();
        assert_eq!(objects, 1, "三版同 hash，删中间版后对象应保留");
        assert_eq!(project.revision(&id, &m1).unwrap()["nodes"][0]["content"][0]["text"], "正文。");
        assert_eq!(project.revision(&id, &m3).unwrap()["nodes"][0]["content"][0]["text"], "正文。");
    }

    /// 造一份可指定文字的章节文档（GC 用例公共夹具）
    fn gc_doc(id: &str, text: &str) -> Value {
        json!({"schema_version":1,"document_id":id,
            "nodes":[{"id":"p","type":"paragraph","content":[{"text":text}]}]})
    }

    /// 对象登记簿里是否还有该 hash
    fn object_registered(project: &Project, hash: &str) -> bool {
        project
            .db
            .query_row("SELECT count(*) FROM content_objects WHERE hash = ?1", [hash], |row| row.get::<_, i64>(0))
            .unwrap()
            == 1
    }

    #[test]
    fn delete_revision_gcs_unreferenced_object() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "对象回收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let root = scratch.0.join(&created.id);
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();

        // 定稿 A → 改稿 B → 再定稿：A 的对象只剩自己那条版本行引用
        let doc_a = gc_doc(&id, "甲稿。");
        let saved_a = project.save(&id, 0, &new_id(), &doc_a).unwrap();
        project.create_revision(&id, 1, &new_id(), "甲版").unwrap();
        let rev_a = project.history(&id).unwrap().into_iter().find(|r| r.source == "manual").unwrap().id;
        let doc_b = gc_doc(&id, "乙稿。");
        let saved_b = project.save(&id, 1, &new_id(), &doc_b).unwrap();
        project.create_revision(&id, 2, &new_id(), "乙版").unwrap();
        assert_ne!(saved_a.hash, saved_b.hash);
        let path_a = root.join("history/objects").join(format!("{}.json", saved_a.hash));
        let path_b = root.join("history/objects").join(format!("{}.json", saved_b.hash));
        assert!(path_a.exists() && path_b.exists());

        // 口径说明：operation_receipts 是幂等重放的依据、永不删（既有行为），
        // A 的 save 回执仍引用其 hash ⇒ 对象保留。这里清掉 A 的 save 回执，
        // 构造「全库无任何引用」的独占对象（真实场景：老库回执被删章路径连带清理）。
        project
            .db
            .execute("DELETE FROM operation_receipts WHERE object_hash = ?1", [&saved_a.hash])
            .unwrap();
        project.delete_revision(&id, &rev_a).unwrap();
        assert!(!object_registered(&project, &saved_a.hash), "独占对象表行应被回收");
        assert!(!path_a.exists(), "独占对象文件应被删除");
        assert!(object_registered(&project, &saved_b.hash), "工作稿 / 乙版对象应保留");
        assert!(path_b.exists());
        assert_eq!(project.working(&id).unwrap().document, doc_b);
        let broken: i64 = project
            .db
            .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
            .unwrap();
        assert_eq!(broken, 0, "GC 后不应有外键违规");
    }

    #[test]
    fn delete_revision_keeps_object_shared_across_documents() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "跨章共享".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let root = scratch.0.join(&created.id);
        let ch1 = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();

        // 真实共享构造：定稿 A → 改稿 B → 工作稿又改回与 A 完全相同的内容。
        // 此时 A 的 hash 同时被「将删的版本行」与「当前工作稿 autosave_state」引用。
        let doc_a = gc_doc(&ch1, "共享稿。");
        let saved_a = project.save(&ch1, 0, &new_id(), &doc_a).unwrap();
        project.create_revision(&ch1, 1, &new_id(), "共享版").unwrap();
        let rev_a = project.history(&ch1).unwrap().into_iter().find(|r| r.source == "manual").unwrap().id;
        project.save(&ch1, 1, &new_id(), &gc_doc(&ch1, "新稿。")).unwrap();
        project.save(&ch1, 2, &new_id(), &doc_a).unwrap();

        project.delete_revision(&ch1, &rev_a).unwrap();
        assert!(object_registered(&project, &saved_a.hash), "工作稿仍引用，对象应保留");
        assert!(root.join("history/objects").join(format!("{}.json", saved_a.hash)).exists());
        assert_eq!(project.working(&ch1).unwrap().document, doc_a);
    }

    #[test]
    fn delete_revision_keeps_object_referenced_by_receipt_only() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "回执引用".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        let doc_a = gc_doc(&id, "回执照。");
        let saved_a = project.save(&id, 0, &new_id(), &doc_a).unwrap();
        project.create_revision(&id, 1, &new_id(), "回执版").unwrap();
        let rev_a = project.history(&id).unwrap().into_iter().find(|r| r.source == "manual").unwrap().id;
        project.save(&id, 1, &new_id(), &gc_doc(&id, "后续稿。")).unwrap();

        // 模拟历史遗留：版本行与自动保存都不再引用 A，只剩一条 save 回执引用。
        // （正常流程 save 回执与 autosave 同步推进，这里直接改表构造该引用面）
        let later_hash: String = project
            .db
            .query_row("SELECT object_hash FROM autosave_state WHERE document_id = ?1", [&id], |row| row.get(0))
            .unwrap();
        project
            .db
            .execute("UPDATE revisions SET object_hash = ?1 WHERE document_id = ?2 AND object_hash = ?3",
                params![later_hash, id, saved_a.hash])
            .unwrap();

        project.delete_revision(&id, &rev_a).unwrap();
        assert!(object_registered(&project, &saved_a.hash), "回执仍引用该 hash，不得回收");
        let receipts: i64 = project
            .db
            .query_row("SELECT count(*) FROM operation_receipts WHERE object_hash = ?1", [&saved_a.hash], |row| row.get(0))
            .unwrap();
        assert!(receipts >= 1);
        let broken: i64 = project
            .db
            .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
            .unwrap();
        assert_eq!(broken, 0);
    }

    #[test]
    fn gc_ed_backup_excludes_dead_objects() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "备份去死".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        let saved_a = project.save(&id, 0, &new_id(), &gc_doc(&id, "将删稿。")).unwrap();
        project.create_revision(&id, 1, &new_id(), "将删版").unwrap();
        let rev_a = project.history(&id).unwrap().into_iter().find(|r| r.source == "manual").unwrap().id;
        let saved_b = project.save(&id, 1, &new_id(), &gc_doc(&id, "存活稿。")).unwrap();
        project.create_revision(&id, 2, &new_id(), "存活版").unwrap();
        // 同上：清掉 A 的幂等回执，构造全库无引用的独占对象
        project
            .db
            .execute("DELETE FROM operation_receipts WHERE object_hash = ?1", [&saved_a.hash])
            .unwrap();
        project.delete_revision(&id, &rev_a).unwrap();
        assert!(!object_registered(&project, &saved_a.hash));

        // 备份按 content_objects 清单复制：死对象不进备份，verify 通过，可恢复
        let backup = project.export_backup(&scratch.0).unwrap();
        assert!(!backup.path.join("history/objects").join(format!("{}.json", saved_a.hash)).exists(),
            "备份不应携带死对象");
        assert!(backup.path.join("history/objects").join(format!("{}.json", saved_b.hash)).exists());
        assert_eq!(inspect_backup(&backup.path).unwrap().revisions, 2); // 存活版 + 自动保存
        let restored = restore_backup(&scratch.0, &backup.path).unwrap();
        let copy = Project::open(&scratch.0, &restored.id).unwrap();
        assert_eq!(copy.working(&id).unwrap().document, gc_doc(&id, "存活稿。"));
    }

    #[test]
    fn safe_entry_name_blocks_traversal() {
        assert_eq!(safe_entry_name(".."), "未命名");
        assert_eq!(safe_entry_name("../evil"), "_evil");
        assert_eq!(safe_entry_name("a/b"), "a_b");
        assert_eq!(safe_entry_name("第一卷"), "第一卷");
    }

    #[test]
    fn export_packed_dedupes_same_chapter_titles() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "重名验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let first = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        project.update_document(&first, "起风", None).unwrap();
        let mut ids = vec![first];
        for _ in 0..2 {
            ids.push(project.add_document("起风".into(), None).unwrap().id);
        }
        for (i, id) in ids.iter().enumerate() {
            project.save(id, 0, &new_id(), &json!({"schema_version":1,"document_id":id,
                "nodes":[{"id":"p","type":"paragraph","content":[{"text":format!("第{}段的字。", i + 1)}]}]})).unwrap();
        }

        let out = scratch.0.join("packed-dedupe");
        let path = project.export_packed("txt", &out, None).unwrap();
        let mut archive = zip::ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
        let mut names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().map(|n| n.into_owned()).unwrap_or_default())
            .collect();
        names.sort();
        assert_eq!(names, vec!["起风.txt", "起风_2.txt", "起风_3.txt"]);
        // 三个文件内容各不相同，说明没有互相覆盖
        let mut bodies = Vec::new();
        for name in ["起风.txt", "起风_2.txt", "起风_3.txt"] {
            let mut entry = archive.by_name(name).unwrap();
            let mut text = String::new();
            std::io::Read::read_to_string(&mut entry, &mut text).unwrap();
            bodies.push(text);
        }
        assert!(bodies[0].contains("第1段"));
        assert!(bodies[1].contains("第2段"));
        assert!(bodies[2].contains("第3段"));
        // 半成品 .part 不应留在目录里
        let leftovers: Vec<_> = fs::read_dir(&out).unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".part"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留临时文件：{leftovers:?}");
    }

    #[test]
    fn revision_limit_blocks_51st_and_delete_frees_slot() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "版本上限".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        project.save(&id, 0, &new_id(), &json!({"schema_version":1,"document_id":id,
            "nodes":[{"id":"p","type":"paragraph","content":[{"text":"正文。"}]}]})).unwrap();
        for i in 0..50 {
            project.create_revision(&id, 1, &new_id(), &format!("第{}版", i + 1)).unwrap();
        }
        // 上限只数手动定稿；自动草稿那条（source=auto）不算（文档 06 §5.3）
        let manual = |p: &Project| p.history(&id).unwrap().iter().filter(|r| r.source == "manual").count();
        assert_eq!(manual(&project), 50);

        // 第 51 版被拦
        let err = project.create_revision(&id, 1, &new_id(), "第51版").unwrap_err();
        assert!(format!("{err:?}").contains("50"), "应提示 50 版上限：{err:?}");
        assert_eq!(manual(&project), 50);

        // 最新版本也能删：分支头退回它的父级
        let newest = project.history(&id).unwrap().into_iter().find(|r| r.source == "manual").unwrap().id;
        project.delete_revision(&id, &newest).unwrap();
        assert_eq!(manual(&project), 49);
        project.create_revision(&id, 1, &new_id(), "补一版").unwrap();
        assert_eq!(manual(&project), 50);

        // 删不存在的版本 / 别章的版本都报错
        assert!(project.delete_revision(&id, "no-such-revision").is_err());
    }

    #[test]
    fn export_packed_dedupes_case_variants() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "大小写验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let first = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        project.update_document(&first, "Chapter", None).unwrap();
        project.add_document("chapter".into(), None).unwrap();

        let out = scratch.0.join("packed-case");
        let path = project.export_packed("txt", &out, None).unwrap();
        let mut archive = zip::ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().map(|n| n.into_owned()).unwrap_or_default())
            .collect();
        // Windows / macOS 解压大小写不敏感，两条目必须不同名
        assert_eq!(names.len(), 2);
        assert_ne!(names[0].to_lowercase(), names[1].to_lowercase(), "{names:?}");
    }

    #[test]
    fn export_packed_writes_zip_with_group_paths() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "打包验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let group = project.add_group("第一卷".into()).unwrap();
        let first = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        project.update_document(&first, "起风", Some(&group.id)).unwrap();
        project.save(&first, 0, &new_id(), &json!({"schema_version":1,"document_id":first,
            "nodes":[{"id":"p","type":"paragraph","content":[{"text":"第一卷的正文。"}]}]})).unwrap();
        let second = project.add_document("落雨".into(), Some(&group.id)).unwrap();
        project.save(&second.id, 0, &new_id(), &json!({"schema_version":1,"document_id":second.id,
            "nodes":[{"id":"p","type":"paragraph","content":[{"text":"第二段正文。"}]}]})).unwrap();

        let out = scratch.0.join("packed");
        let path = project.export_packed("txt", &out, None).unwrap();
        assert_eq!(path.file_name().unwrap(), "打包验收.zip");
        let bytes = fs::read(&path).unwrap();
        assert!(bytes.starts_with(b"PK"), "应是 zip 包");

        let mut archive = zip::ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| {
                let f = archive.by_index(i).unwrap();
                f.name().map(|n| n.into_owned()).unwrap_or_default()
            })
            .collect();
        assert!(names.contains(&"第一卷/起风.txt".to_string()), "内部路径应为 卷名/章节名：{names:?}");
        assert!(names.contains(&"第一卷/落雨.txt".to_string()));
        // 内容确实跟着进包
        let mut entry = archive.by_name("第一卷/起风.txt").unwrap();
        let mut text = String::new();
        std::io::Read::read_to_string(&mut entry, &mut text).unwrap();
        assert!(text.contains("第一卷的正文。"));
    }

    /// 兼容性回归：1.2.0 取消单章目标覆盖后，旧库里 goal_words 非 NULL 的数据必须被无视——
    /// details() 不再返回 goalWords，前端一律按全局目标算，旧值不影响任何输出。
    #[test]
    fn legacy_goal_words_are_ignored() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "旧单章目标".into()).unwrap();
        let project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();

        // 模拟 1.1.x 旧数据：直接 SQL 写入单章目标（迁移 007 的列仍在，只增不改）
        project.db.execute("UPDATE documents SET goal_words = 3000 WHERE id = ?1", params![id]).unwrap();

        // 新口径：详情里不再出现 goalWords 字段
        assert!(project.details().unwrap()["documents"][0].get("goalWords").is_none());
        // 重开库也不报错、不返回该字段
        let reopened = Project::open(&scratch.0, &created.id).unwrap();
        assert!(reopened.details().unwrap()["documents"][0].get("goalWords").is_none());
    }

    #[test]
    fn export_docx_and_pdf_produce_valid_files() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "导出验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let details = project.details().unwrap();
        let id = details["documents"][0]["id"].as_str().unwrap().to_owned();
        let content = json!({"schema_version":1,"document_id":id,"nodes":[
            {"id":"a","type":"heading","attrs":{"level":1},"content":[{"text":"卷首"}]},
            {"id":"b","type":"paragraph","content":[{"text":"这是一段正文。","marks":[{"type":"bold"}]}]}
        ]});
        project.save(&id, 0, &new_id(), &content).unwrap();

        let docx_path = project.export("chapter", Some(&id), "docx", &scratch.0, false, false, None).unwrap();
        let docx_bytes = fs::read(&docx_path).unwrap();
        assert!(docx_bytes.starts_with(b"PK\x03\x04"), "docx 应是 zip 包");
        assert!(docx_bytes.windows(8).any(|w| w == b"word/doc"), "docx 应含 document.xml");

        let pdf_path = project.export("chapter", Some(&id), "pdf", &scratch.0, false, false, None).unwrap();
        let pdf_bytes = fs::read(&pdf_path).unwrap();
        assert!(pdf_bytes.starts_with(b"%PDF"), "pdf 应以 %PDF 开头");
    }

    #[test]
    fn export_all_four_formats_keep_chinese_and_drop_writing_marks() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "四格式导出验收".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        // 正文带写作辅助 marks（伏笔/批注/高亮/状态），导出时应只留 text、剔除 mark 属性
        let content = json!({"schema_version":1,"document_id":id,"nodes":[
            {"id":"h","type":"heading","attrs":{"level":1},"content":[{"text":"第一章 起风"}]},
            {"id":"p1","type":"paragraph","content":[{"text":"这是第一节正文。"}]},
            {"id":"p2","type":"paragraph","content":[{"text":"此处藏着一个伏笔。","marks":[
                {"type":"foreshadow","attrs":{"name":"绝密伏笔甲"}},
                {"type":"comment","attrs":{"note":"批注内容"}},
                {"type":"highlight","attrs":{"color":"pink"}},
                {"type":"status","attrs":{"value":"定稿"}}]}]}
        ]});
        project.save(&id, 0, &new_id(), &content).unwrap();
        project.create_revision(&id, 1, &new_id(), "定稿").unwrap();

        let txt = String::from_utf8(fs::read(project.export("chapter", Some(&id), "txt", &scratch.0, false, false, None).unwrap()).unwrap()).unwrap();
        assert!(txt.contains("第一章 起风"), "txt 应含章节标题");
        assert!(txt.contains("这是第一节正文。"), "txt 应含正文");
        assert!(txt.contains("此处藏着一个伏笔。"), "txt 应含带标记的正文");
        assert!(!txt.contains("绝密伏笔甲"), "txt 不应含伏笔属性值");
        assert!(!txt.contains("foreshadow"), "txt 不应含 mark 类型名");

        let md = String::from_utf8(fs::read(project.export("chapter", Some(&id), "md", &scratch.0, false, false, None).unwrap()).unwrap()).unwrap();
        assert!(md.contains("## "), "md 应用二级标题");
        assert!(md.contains("这是第一节正文。"), "md 应含正文");

        let docx = fs::read(project.export("chapter", Some(&id), "docx", &scratch.0, false, false, None).unwrap()).unwrap();
        assert!(docx.starts_with(b"PK\x03\x04"), "docx 应是 zip 包");
        assert!(docx.windows(10).any(|w| w == b"word/docum"), "docx 应含 document.xml");

        let pdf = fs::read(project.export("chapter", Some(&id), "pdf", &scratch.0, false, false, None).unwrap()).unwrap();
        assert!(pdf.starts_with(b"%PDF"), "pdf 应以 %PDF 开头");
        assert!(pdf.len() > 500, "pdf 应有实际内容，实际 {} 字节", pdf.len());

        // 整本导出应含各章节标题
        let whole = String::from_utf8(fs::read(project.export("whole", None, "txt", &scratch.0, false, false, None).unwrap()).unwrap()).unwrap();
        assert!(whole.contains("第一章 起风"), "整本导出应含章节标题");
        assert!(whole.contains("这是第一节正文。"), "整本导出应含正文");
    }

    #[test]
    fn script_cards_export_in_script_layout_and_preview_matches() {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Film, "影视卡片".into()).unwrap();
        let mut project = Project::open(&scratch.0, &created.id).unwrap();
        let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        let card = json!({
            "schema_version": 1,
            "document_id": id,
            "nodes": [
                { "id": "meta", "type": "script_meta", "content": [],
                  "attrs": { "intExt": "内景", "location": "客厅", "time": "夜", "note": "长镜头，手持" } },
                { "id": "i1", "type": "script_item", "attrs": { "kind": "action", "who": "" },
                  "content": [{ "text": "林晚推开门。" }] },
                { "id": "i2", "type": "script_item", "attrs": { "kind": "dialogue", "who": "林晚" },
                  "content": [{ "text": "你终于来了。" }] },
                { "id": "i3", "type": "script_item", "attrs": { "kind": "transition", "who": "" },
                  "content": [{ "text": "切至" }] },
            ]
        });
        project.save(&id, 0, &new_id(), &card).unwrap();

        // 场次标题 = 场名 + 内外景 / 地点 / 时间
        let txt = String::from_utf8(fs::read(project.export("chapter", Some(&id), "txt", &scratch.0, false, false, None).unwrap()).unwrap()).unwrap();
        assert!(txt.contains("第一场\u{3000}内景\u{3000}客厅\u{3000}夜"), "txt 场次标题应拼上内外景/地点/时间，实际：{txt}");
        assert!(txt.contains("（拍摄备注：长镜头，手持）"), "txt 应含拍摄备注");
        assert!(txt.contains("林晚"), "txt 应含人物名");
        assert!(txt.contains("你终于来了。"), "txt 应含台词");
        assert!(txt.contains("切至"), "txt 应含转场");

        let md = String::from_utf8(fs::read(project.export("chapter", Some(&id), "md", &scratch.0, false, false, None).unwrap()).unwrap()).unwrap();
        assert!(md.contains("## 第一场"), "md 场次标题应为二级标题");
        assert!(md.contains("**林晚**"), "md 人物名应加粗");
        assert!(md.contains("> 你终于来了。"), "md 台词应引用块");

        let docx = fs::read(project.export("chapter", Some(&id), "docx", &scratch.0, false, false, None).unwrap()).unwrap();
        assert!(docx.starts_with(b"PK\x03\x04"), "docx 应是 zip 包");
        let pdf = fs::read(project.export("chapter", Some(&id), "pdf", &scratch.0, false, false, None).unwrap()).unwrap();
        assert!(pdf.starts_with(b"%PDF"), "pdf 应以 %PDF 开头");

        // 预览与导出同源：行角色与顺序一致
        let preview = project.preview("chapter", Some(&id)).unwrap();
        let lines = preview["sections"][0]["lines"].as_array().unwrap();
        let roles: Vec<&str> = lines.iter().map(|l| l["role"].as_str().unwrap()).collect();
        assert_eq!(roles, vec!["heading", "note", "action", "character", "dialogue", "transition"], "预览行角色与顺序，实际 {roles:?}");
        assert_eq!(lines[0]["text"].as_str().unwrap(), "第一场\u{3000}内景\u{3000}客厅\u{3000}夜");
        assert_eq!(lines[3]["text"].as_str().unwrap(), "林晚");
    }

    #[test]
    fn stage_and_short_cards_use_their_own_fields() {
        let scratch = Scratch::new();
        for (kind, meta, expect) in [
            (ProjectType::Stage, json!({ "set": "客厅一角", "lighting": "暖光" }), "布景：客厅一角"),
            (ProjectType::Short, json!({ "conflict": "误会", "hook": "门被推开" }), "冲突：误会"),
        ] {
            let created = create(&scratch.0, kind, "卡片".into()).unwrap();
            let mut project = Project::open(&scratch.0, &created.id).unwrap();
            let id = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
            let card = json!({
                "schema_version": 1,
                "document_id": id,
                "nodes": [
                    { "id": "meta", "type": "script_meta", "content": [], "attrs": meta },
                    { "id": "i1", "type": "script_item", "attrs": { "kind": "action", "who": "" },
                      "content": [{ "text": "内容" }] },
                ]
            });
            project.save(&id, 0, &new_id(), &card).unwrap();
            let txt = String::from_utf8(fs::read(project.export("chapter", Some(&id), "txt", &scratch.0, false, false, None).unwrap()).unwrap()).unwrap();
            assert!(txt.contains(expect), "{} 导出应含「{expect}」，实际：{txt}", kind.as_str());
        }
    }

    // ======================================================================
    // apply_structure 验收（§11.5 的 21 条 + QA 的 N1-N10 + 架构师 #22-#25）
    //
    // ⚠️ `apply_structure` 的 bug 有一个共同特点：**在真实作品库上永不触发**。
    //    真实库只有一个分支、章节没有父子层级、脏 group_id 不存在、也不会攒到 200 章。
    //    所以这里全部用**真实迁移 DDL 建出来的库**造数据，不靠演示库。
    //
    //    造数据的两个坑（都实测踩过）：
    //      ① `PRAGMA foreign_keys` 在事务内是 no-op，SQLite 静默忽略、不报错。
    //         要造「脏 group_id」这类违反外键的数据，必须先 commit 到自动提交态再关。
    //      ② 不能用 `INSERT INTO t VALUES (...)` 位置插入 —— 迁移加过列（003 给
    //         project_info 加 script_template、007 给 documents 加 goal_words），
    //         位置插入会在下一次迁移时静默错位。本文件一律显式列名。
    // ======================================================================

    /// 造一个带「双分支 + 成链 revision + 回执」的作品库
    fn structure_scratch() -> (Scratch, PathBuf, String) {
        let scratch = Scratch::new();
        let created = create(&scratch.0, ProjectType::Novel, "结构验收作品".into()).unwrap();
        let root = scratch.0.join(&created.id);
        let db = open_database(&root.join("database/project.db"), OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        // 第二个分支：真实库只有 br-main，双分支是 #17 的必要条件
        db.execute("INSERT INTO branches (id, name, is_main) VALUES ('br-alt', '副分支', 0)", []).unwrap();
        (scratch, root, created.id)
    }

    fn structure_db(root: &Path) -> Connection {
        let db = open_database(&root.join("database/project.db"), OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        // 校验用的连接也显式开外键：`open_database` 只管打开，`connect` 才设 pragma，
        // 而 `PRAGMA foreign_keys` 默认是 **OFF** —— 不开的话 `PRAGMA foreign_key_check`
        // 之外的一切外键行为都不成立。
        db.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        // N14：任何依赖「外键会拦住」的断言，必须先证明**这条连接上**外键真的是开的。
        // 「我设了 ON」和「它现在是 ON」是两件事 —— `PRAGMA foreign_keys` 在事务内是 no-op，
        // 静默忽略、不报任何错。所以每次开连接都读回来断言一次，而不是靠设过就算。
        assert_eq!(db.query_row("PRAGMA foreign_keys", [], |row| row.get::<_, i64>(0)).unwrap(), 1,
            "这条连接的外键没开，任何「外键拦住/没拦住」的结论都不成立");
        db
    }

    fn table_count(db: &Connection, table: &str) -> i64 {
        db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0)).unwrap()
    }

    fn fk_violations(db: &Connection) -> Vec<(String, i64, String, i64)> {
        let mut stmt = db.prepare("PRAGMA foreign_key_check").unwrap();
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).unwrap();
        rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
    }

    /// 顺着 `parent_id` 往上数到顶，返回链长（节点数）。用来确认「成链」这个前提真的成立了 ——
    /// 造数据失败但断言只数行数时，测试会绿得毫无意义。
    fn chain_depth(db: &Connection, leaf: &str) -> usize {
        let mut depth = 0;
        let mut cursor = Some(leaf.to_owned());
        while let Some(id) = cursor {
            depth += 1;
            assert!(depth <= 1024, "parent_id 成环了，造数据有 bug");
            cursor = db.query_row("SELECT parent_id FROM revisions WHERE id = ?1", [&id],
                |row| row.get::<_, Option<String>>(0)).unwrap();
        }
        depth
    }

    fn request(body: Value) -> StructureRequest {
        serde_json::from_value(body).unwrap()
    }

    /// purge 删的 7 张「结构表」，顺序与 `apply_structure` 里的语句一致。
    /// 用来把「结构表 7 条」与「GC N 条」分开数（#24a / #24b）。
    const STRUCTURAL_TABLES: [&str; 7] = [
        "operation_receipts",
        "branch_heads",
        "revisions",
        "history_baselines",
        "manuscript_counts",
        "autosave_state",
        "documents",
    ];

    /// `trace` 钩子的回调是裸 `fn` 指针（无捕获），所以采样区必须放静态变量。
    /// 同一时刻只让一条测试在数语句：`cargo test` 默认多线程，用互斥锁把
    /// 「开始记账 → 执行 → 停止记账」这三步串起来，否则两条测试的语句会串到一起。
    static TRACED: std::sync::LazyLock<std::sync::Mutex<Option<Vec<String>>>> =
        std::sync::LazyLock::new(|| std::sync::Mutex::new(None));
    static TRACE_LOCK: std::sync::LazyLock<std::sync::Mutex<()>> =
        std::sync::LazyLock::new(|| std::sync::Mutex::new(()));

    fn trace_sink(sql: &str) {
        if let Ok(mut slot) = TRACED.lock() {
            if let Some(list) = slot.as_mut() {
                list.push(sql.to_owned());
            }
        }
    }

    /// 开始记账。返回的 guard 会把 `TRACE_LOCK` 一直持到 `stop_tracing`。
    fn start_tracing(project: &Project) -> std::sync::MutexGuard<'static, ()> {
        let guard = TRACE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        *TRACED.lock().unwrap() = Some(Vec::new());
        project.db.trace_v2(rusqlite::trace::TraceEventCodes::SQLITE_TRACE_STMT, Some(|event| {
            if let rusqlite::trace::TraceEvent::Stmt(_, sql) = event {
                trace_sink(sql);
            }
        }));
        guard
    }

    fn stop_tracing(project: &Project) -> Vec<String> {
        project.db.trace_v2(rusqlite::trace::TraceEventCodes::empty(), None);
        TRACED.lock().unwrap().take().unwrap_or_default()
    }

    /// 从真实执行的 SQL 里按表数 `DELETE` 条数。
    ///
    /// 整表删（`DELETE FROM t`）与逐 hash 删（`DELETE FROM t WHERE hash = ?`）都命中
    /// `DELETE FROM ` 前缀，所以两者都会被数进来 —— 这正是 #24b 要的。
    fn delete_counts(statements: &[String]) -> std::collections::BTreeMap<&'static str, usize> {
        let mut counts = std::collections::BTreeMap::new();
        for sql in statements {
            let Some(rest) = sql.trim_start().strip_prefix("DELETE FROM ") else { continue };
            let table = rest.split(|c: char| c.is_whitespace() || c == '(').next().unwrap_or("");
            let known = STRUCTURAL_TABLES.iter().copied()
                .chain(["content_objects", "manuscript_groups"])
                .find(|candidate| *candidate == table);
            if let Some(table) = known {
                *counts.entry(table).or_insert(0) += 1;
            }
        }
        counts
    }

    /// `history/objects/` 下 `.json` 文件数。`purge` 后应为 0；commit 失败后应与之前相同。
    fn json_files(dir: &Path) -> usize {
        fs::read_dir(dir)
            .map(|entries| entries
                .filter_map(|entry| match entry { Ok(entry) => Some(entry), Err(_) => None })
                .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
                .count())
            .unwrap_or(0)
    }

    /// 让 SQLite 自己说出「哪些表的外键指向 `content_objects`」。
    /// 不靠数 SQL、不靠人肉读 DDL —— 那种数法在加表时会静默过时。
    fn referencing_tables(db: &Connection) -> Vec<String> {
        let tables: Vec<String> = {
            let mut stmt = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").unwrap();
            stmt.query_map([], |row| row.get::<_, String>(0)).unwrap()
                .collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        let mut found = Vec::new();
        for table in tables {
            let mut stmt = db.prepare(&format!("PRAGMA foreign_key_list({table})")).unwrap();
            let points_to_objects = stmt.query_map([], |row| row.get::<_, String>(2)).unwrap()
                .filter_map(|name| name.ok())
                .any(|name| name == "content_objects");
            if points_to_objects { found.push(table); }
        }
        found.sort();
        found
    }

    /// 从 `collect_garbage` 的**函数体源码**里抽出它写死了哪几张引用表。
    ///
    /// ⚠️ 不在测试里另抄一份清单 —— 抄一份等于「测试自己验自己」：生产代码漏了一张表、
    /// 测试里那份也跟着漏（或改了生产没改测试），守卫会绿着撒谎。
    /// 守卫的全部价值在于「它读的是被保护对象本身」。
    fn gc_tables_from_source() -> Vec<String> {
        let source = include_str!("store.rs");
        let start = source.find("fn collect_garbage").expect("找不到 collect_garbage");
        let end = source[start..].find("\nfn ").map(|offset| start + offset).unwrap_or(source.len());
        let body = &source[start..end];
        let mut unique: Vec<String> = body.lines()
            .filter_map(|line| line.split("FROM ").nth(1))
            .filter_map(|rest| rest.split_whitespace().next())
            .map(str::to_owned)
            .filter(|name| name != "content_objects" && name != "?" && !name.starts_with('('))
            .collect();
        unique.sort();
        unique.dedup();
        unique
    }

    /// 迁移腐化守卫失败时的**人话**报错（lead 明确要求）。
    ///
    /// 「别只输出两个 Vec 的 diff —— 一年后看到这条红，得能立刻知道该改哪里。」
    /// 所以这里说清三件事：缺了哪张表、会导致什么现象、改哪个函数。
    fn gc_rotation_hint(hardcoded: &[String], dynamic: &[String]) -> String {
        let missing: Vec<&str> = dynamic.iter().map(String::as_str)
            .filter(|table| !hardcoded.iter().any(|known| known == table)).collect();
        let stale: Vec<&str> = hardcoded.iter().map(String::as_str)
            .filter(|table| !dynamic.iter().any(|live| live == table)).collect();
        if !missing.is_empty() {
            return format!(
                "collect_garbage 写死的引用表为 {hardcoded:?}，数据库实际有 {dynamic:?}，\
                 新增表 {missing:?} 未纳入 GC，会导致清空重建时整批回滚\
                 （用户看到「数据库暂时无法读写，请检查磁盘空间与作品目录」——指向磁盘，实际是漏了一张表）。\
                 改法：在 src-tauri/src/store.rs 的 collect_garbage 里，为每张漏掉的表补一条 \
                 `UNION ALL SELECT 1 FROM <表名> AS x WHERE x.object_hash = co.hash`。"
            );
        }
        if !stale.is_empty() {
            return format!(
                "collect_garbage 写死的引用表为 {hardcoded:?}，数据库实际有 {dynamic:?}，\
                 多出的 {stale:?} 在当前库里已不存在（迁移删过表？），请一并清掉 store.rs 里的旧表名。"
            );
        }
        format!("写死 {hardcoded:?} / 实际 {dynamic:?}")
    }

    /// 主分支的 id。`create` 里 `INSERT INTO branches VALUES (?1, 'main', 1)` 用的是
    /// `new_id()` —— **主分支 id 是随机 UUID，不是字面量 `br-main`**。
    /// 写死 `br-main` 会让 `revisions.branch_id` 撞 `REFERENCES branches(id)`，
    /// 报 `FOREIGN KEY constraint failed`（踩过一次）。
    fn main_branch(db: &Connection) -> String {
        db.query_row("SELECT id FROM branches WHERE is_main = 1", [], |row| row.get(0)).unwrap()
    }

    /// 给某章写一条正文 + 在 `branch` 上补一条 revision，制造 content_objects 与分支引用。
    ///
    /// `project.save` 走的是 `self.branch`（真实主分支），会在主分支上自动落一条
    /// `source = 'automatic'` 的 revision；本函数再在 `branch` 上补一条，
    /// 于是 `branch` 就是「副分支」时为 #17 备好双分支形态。
    fn seed_content(project: &mut Project, document: &str, branch: &str) {
        // 必须是真实文稿形状：schema_version=1、document_id 对得上、nodes 里每个节点有 id/type
        let value = json!({
            "schema_version": 1,
            "document_id": document,
            "nodes": [{ "id": "p1", "type": "paragraph", "content": [{ "text": document }] }]
        });
        project.save(document, 0, &format!("op-{document}"), &value).unwrap();
        let db = &project.db;
        let hash: String = db.query_row(
            "SELECT object_hash FROM autosave_state WHERE document_id = ?1", [document], |row| row.get(0)).unwrap();
        db.execute("INSERT OR IGNORE INTO content_objects (hash) VALUES (?1)", [&hash]).unwrap();
        let revision = format!("{branch}-rev-{document}");
        db.execute(
            "INSERT INTO revisions (id, branch_id, document_id, parent_id, object_hash, source, created_at)
             VALUES (?1, ?2, ?3, NULL, ?4, 'automatic', '2026-12-10T00:00:00Z')",
            params![revision, branch, document, hash]).unwrap();
        // branch_heads 引用的是 (branch_id, document_id, revision_id) 三元组，
        // 该 revision 必须已存在 —— 所以顺序不能反。
        db.execute("INSERT OR REPLACE INTO branch_heads (branch_id, document_id, revision_id) VALUES (?1, ?2, ?3)",
            params![branch, document, revision]).unwrap();
    }

    /// N1 / #17：双分支库 purge —— 不加 branch_id 过滤才成功
    #[test]
    fn purge_succeeds_on_a_two_branch_project() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let doc = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        seed_content(&mut project, &doc, "br-alt");
        let db = structure_db(&root);
        // `seed_content` 会先经 `project.save` 在主分支上落一条 automatic revision，
        // 再给 `br-alt` 补一条 —— 所以总数是 2、分支数是 2。
        // 断言分支数而不是行数：行数会随 save 内部实现变化，分支数才是 #17 的必要条件。
        assert_eq!(table_count(&db, "revisions"), 2, "主分支 + 副分支各一条 revision");
        let branches: i64 = db.query_row("SELECT count(DISTINCT branch_id) FROM revisions", [], |row| row.get(0)).unwrap();
        assert_eq!(branches, 2, "双分支形态没造出来，这条测试就失去意义了");

        let result = project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" },
            "groups": [{ "title": "第一卷", "documents": [{ "title": "第一章" }] }]
        }))).unwrap();

        assert_eq!(result["removed"]["groups"], 1);
        assert_eq!(result["removed"]["documents"], 1);
        assert_eq!(table_count(&db, "revisions"), 0, "副分支 revision 必须一起清掉");
        assert_eq!(table_count(&db, "branch_heads"), 0);
        assert!(fk_violations(&db).is_empty(), "双分支 purge 后不能有悬空外键");
    }

    /// #18：文档有父子层级时 purge（`documents.parent_id` 自引用）
    #[test]
    fn purge_succeeds_with_parent_child_documents() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let db = structure_db(&root);
        let root_doc = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        // 三层父子：root_doc → mid → leaf
        db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES ('mid', ?1, 'chapter', '中层', 1, NULL)", [&root_doc]).unwrap();
        db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES ('leaf', 'mid', 'chapter', '末层', 2, NULL)", []).unwrap();

        project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" }, "groups": []
        }))).unwrap();

        assert_eq!(table_count(&db, "documents"), 0, "三层父子链必须一次删净（逐条按 id 删会失败）");
        assert!(fk_violations(&db).is_empty());
    }

    /// #19：revision 成链时 purge
    #[test]
    fn purge_succeeds_with_chained_revisions() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let doc = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        // 这里刻意**不用** `seed_content`：它会在同一分支上再补一条 revision，
        // 让「链长」变成 26 —— 而 #19 要钉的是「链」本身，不该被造数据的副产物带偏。
        // 直接走 `save`，它会自动落一条 automatic revision，从它开始接链。
        let value = json!({
            "schema_version": 1,
            "document_id": doc,
            "nodes": [{ "id": "p1", "type": "paragraph", "content": [{ "text": "链" }] }]
        });
        project.save(&doc, 0, &format!("op-{doc}"), &value).unwrap();
        let db = structure_db(&root);
        let main = main_branch(&db);
        let (hash, first): (String, String) = db.query_row(
            "SELECT object_hash, id FROM revisions WHERE branch_id = ?1 AND document_id = ?2",
            params![main, doc], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        // 在已有 revision 之后接 24 条成链（共 25 代）
        let mut parent = first;
        for seq in 1..=24 {
            let rev = format!("chain-{seq}");
            db.execute(
                "INSERT INTO revisions (id, branch_id, document_id, parent_id, object_hash, source, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'automatic', '2026-12-10T00:00:00Z')",
                params![rev, main, doc, parent, hash]).unwrap();
            parent = rev;
        }
        assert_eq!(table_count(&db, "revisions"), 25);
        assert_eq!(chain_depth(&db, &parent), 25, "成链形态没造出来，这条测试就失去意义了");

        project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" }, "groups": []
        }))).unwrap();

        assert_eq!(table_count(&db, "revisions"), 0, "成链 revision 必须一次删净");
        assert!(fk_violations(&db).is_empty());
    }

    /// N5 / #22：purge 后 `history/objects/` 无残留 `.json`，且表里也没了引用
    #[test]
    fn purge_removes_object_rows_and_files() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let doc = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        seed_content(&mut project, &doc, "br-alt");
        let db = structure_db(&root);
        let before = table_count(&db, "content_objects");
        assert!(before >= 1, "至少应有一个内容对象");
        let objects = root.join("history/objects");
        let files_before = fs::read_dir(&objects).map(|dir| dir.count()).unwrap_or(0);
        assert!(files_before >= 1, "正文对象文件应已落盘");

        project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" }, "groups": []
        }))).unwrap();

        assert_eq!(table_count(&db, "content_objects"), 0, "purge 后内容对象表应为空");
        // 注意：本模块的 `Result` 是 `store::Result`（错误已固定为 `Error`），
        // 所以不能直接写 `Result::ok` —— 类型对不上。用闭包显式匹配。
        let left = fs::read_dir(&objects)
            .map(|dir| dir
                .filter_map(|entry| match entry { Ok(entry) => Some(entry), Err(_) => None })
                .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
                .count())
            .unwrap_or(0);
        assert_eq!(left, 0, "purge 后 object 文件必须清掉，实际还剩 {left} 个");
    }

    /// N2 / #23：keep 后章节全部 `group_id IS NULL`，且 sort_order 接在原有未归属之后
    #[test]
    fn keep_releases_documents_to_the_end_and_preserves_their_order() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let db = structure_db(&root);
        // 清空现有章，重造：2 卷各 2 章 + 2 条原有未归属
        db.execute("DELETE FROM documents", []).unwrap();
        db.execute("DELETE FROM manuscript_groups", []).unwrap();
        db.execute("INSERT INTO manuscript_groups (id, title, sort_order) VALUES ('ga', 'A卷', 0), ('gb', 'B卷', 1)", []).unwrap();
        for (doc, group, sort) in [
            ("a1", Some("ga"), 0), ("a2", Some("ga"), 1),
            ("b1", Some("gb"), 0), ("b2", Some("gb"), 1),
            ("u1", None, 0), ("u2", None, 1),
        ] {
            db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES (?1, NULL, 'chapter', ?1, ?2, ?3)",
                params![doc, sort, group]).unwrap();
        }

        let result = project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "keep" },
            "groups": [{ "title": "新卷", "documents": [{ "title": "新章" }] }]
        }))).unwrap();

        assert_eq!(result["removed"]["groups"], 2);
        assert_eq!(result["removed"]["documents"], 0, "keep 不删章");
        assert_eq!(result["removed"]["releasedDocuments"], 4, "只数原卷内章，不含原本就在未归属的");

        // 原有未归属章的 sort_order 不能被改动（漏 WHERE 时会从 0/1 变成 2/3）
        let mut stmt = db.prepare("SELECT id, sort_order, group_id FROM documents WHERE id IN ('u1','u2') ORDER BY id").unwrap();
        let loose: Vec<(String, i64, Option<String>)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(loose, vec![
            ("u1".into(), 0, None),
            ("u2".into(), 1, None),
        ], "原有未归属章的 sort_order 被无端改动");

        // 被释放的 4 章接在 2 之后，且保持卷内顺序：a1,a2,b1,b2
        let mut stmt = db.prepare("SELECT id FROM documents WHERE group_id IS NULL AND id IN ('a1','a2','b1','b2') ORDER BY sort_order").unwrap();
        let released: Vec<String> = stmt.query_map([], |row| row.get(0)).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(released, vec!["a1", "a2", "b1", "b2"],
            "卷内顺序必须保持（QA 那版 SQL 会出 a1,b1,a2,b2 交错）");

        // 卷全删（keep 的语义就是「卷没了，章变未归属」）
        assert_eq!(table_count(&db, "manuscript_groups"), 1, "只应有新建的 1 个卷");
        assert!(fk_violations(&db).is_empty());
    }

    /// N3 / 脏数据：`group_id` 指向不存在的卷时，LEFT JOIN + coalesce 兜住而不是丢失
    #[test]
    fn keep_catches_orphan_group_references_without_dangling_foreign_keys() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let db = structure_db(&root);
        db.execute("DELETE FROM documents", []).unwrap();
        db.execute("DELETE FROM manuscript_groups", []).unwrap();
        db.execute("INSERT INTO manuscript_groups (id, title, sort_order) VALUES ('ga', 'A卷', 0)", []).unwrap();
        db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES ('a1', NULL, 'chapter', 'A1', 0, 'ga')", []).unwrap();
        // 脏数据：group_id 指向不存在的卷。真实库可能因历史原因（外键曾被关）留下这种行。
        // PRAGMA foreign_keys 在事务内是 no-op，必须先 commit 到自动提交态再关。
        db.execute("COMMIT", []).ok();
        db.execute("PRAGMA foreign_keys = OFF", []).unwrap();
        db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES ('dirty', NULL, 'chapter', '脏章', 0, 'no-such-group')", []).unwrap();
        db.execute("PRAGMA foreign_keys = ON", []).unwrap();
        assert_eq!(db.query_row("PRAGMA foreign_keys", [], |row| row.get::<_, i64>(0)).unwrap(), 1);

        project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "keep" }, "groups": []
        }))).unwrap();

        // JOIN 会漏掉 dirty（它 group_id 非空但卷不存在）；LEFT JOIN + coalesce 兜住
        let dirty_group: Option<String> = db.query_row(
            "SELECT group_id FROM documents WHERE id = 'dirty'", [], |row| row.get(0)).unwrap();
        assert_eq!(dirty_group, None, "脏数据章必须被释放（group_id 置 NULL），不能留着悬空引用");
        assert!(fk_violations(&db).is_empty(), "释放后不能有悬空外键");
    }

    /// N6：`planning_state` 的 7 个不动键逐字节保留（含 UTF-8 与嵌套结构）
    #[test]
    fn structure_write_leaves_planning_state_untouched() {
        let (scratch, _root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let content = json!({
            "characters": [{ "id": "c1", "name": "沈砚", "note": "全角标点：雨声、钟声" }],
            "characterCategories": [{ "id": "cat1", "title": "主角" }],
            "characterColumns": [{ "id": "col1", "title": "立场" }],
            "settings": [{ "id": "s1", "name": "钟楼" }],
            "settingCategories": [{ "id": "sc1", "title": "场景" }],
            "outline": { "groups": [{ "id": "g:old" }], "chapters": [{ "id": "c:old" }], "trees": {}, "total": 999 },
            "inspiration": [{ "id": "i1", "title": "雨夜" }],
            "typography": { "fontFamily": "serif", "lineHeight": 1.8 },
            "mindmaps": [{ "id": "m1" }],
            "futureKey": { "deep": [1, 2, 3] }
        });
        project.update_planning(&json!({ "generation": 0, "content": content })).unwrap();

        project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" },
            "groups": [{ "title": "第一卷", "documents": [{ "title": "第一章" }] }]
        }))).unwrap();

        let after = project.planning().unwrap()["content"].clone();
        for key in ["characters", "characterCategories", "characterColumns", "settings",
                    "settingCategories", "inspiration", "typography", "mindmaps", "futureKey"] {
            assert_eq!(after[key], content[key], "apply_structure 不许碰 planning_state.{key}");
        }
        // outline 也不该被后端动 —— 它是前端 saveConversion 的责任（§11.3 / §11.4.5）
        assert_eq!(after["outline"], content["outline"], "outline 由前端负责，后端不许动");
    }

    /// #1：`mindmaps` 在 apply_structure 里完全不出现（连读都不读）
    #[test]
    fn structure_write_does_not_read_or_write_mindmaps() {
        let (scratch, _root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let maps = json!([{ "id": "map-1", "name": "分镜", "data": { "root": {} } }]);
        project.update_planning(&json!({ "generation": 0, "content": { "mindmaps": maps } })).unwrap();

        project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" }, "groups": []
        }))).unwrap();

        assert_eq!(project.planning().unwrap()["content"]["mindmaps"], maps,
            "脑图只归脑图窗（saveMindMaps），apply_structure 碰它就是越权");

        // 静态守卫：函数体里不许出现这个键，连注释掉都算
        let source = include_str!("store.rs");
        let start = source.find("pub fn apply_structure").expect("找不到 apply_structure");
        let body_end = source[start..].find("\n    pub fn update_document").map(|offset| start + offset).unwrap_or(source.len());
        let body = &source[start..body_end];
        assert!(!body.contains("mindmaps"), "apply_structure 里出现了 mindmaps —— 这个键不归它管");
    }

    /// #24a / #24b / N9：把「结构表语句数」和「GC 语句数」**拆成两条断言**。
    ///
    /// ⚠️ 合成一条 `assert_eq!(总条数, 7)` 会当场红，然后人会去查一个不存在的 bug ——
    /// 因为 `collect_garbage` 返回后是**逐 hash 一条 DELETE**（循环里那行），
    /// 不是 `WHERE hash IN (...)`。200 对象时总条数是 **208**：
    ///   结构表 7（每表一条整表 DELETE）+ `manuscript_groups` 1 + GC 200。
    ///
    /// 「7 条恒定」说的是**结构表那 7 条**不随章数增长，与 GC 条数无关。
    /// 用 `rusqlite` 的 `trace` 钩子数真实执行的语句，不在生产代码里插计数器
    /// （那是拿验收换重构）。
    #[test]
    fn purge_statement_counts_split_structural_from_garbage() {
        for (chapters, objects) in [(4usize, 0usize), (50, 12), (200, 200)] {
            let (scratch, root, id) = structure_scratch();
            let mut project = Project::open(&scratch.0, &id).unwrap();
            {
                let db = structure_db(&root);
                db.execute("DELETE FROM documents", []).unwrap();
                for seq in 0..chapters {
                    db.execute(
                        "INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES (?1, NULL, 'chapter', ?2, ?3, NULL)",
                        params![format!("d{seq}"), format!("第{seq}章"), seq as i64]).unwrap();
                }
                // 造 objects 个**无人引用**的对象 —— GC 会把它们全判成孤儿。
                // hash 必须满足 CHECK (length = 64 AND 全小写十六进制)，假 hash 会被拒。
                for seq in 0..objects {
                    db.execute("INSERT INTO content_objects (hash) VALUES (?1)",
                        [format!("{:064x}", seq + 1)]).unwrap();
                }
                assert_eq!(table_count(&db, "documents"), chapters as i64);
                assert_eq!(table_count(&db, "content_objects"), objects as i64);
            }

            let _guard = start_tracing(&project);
            project.apply_structure(request(json!({
                "mode": "rebuild", "rebuild": { "text": "purge" },
                "groups": [{ "title": "新卷", "documents": [{ "title": "新章" }] }]
            }))).unwrap();
            let counts = delete_counts(&stop_tracing(&project));

            let structural: usize = STRUCTURAL_TABLES.iter()
                .map(|table| *counts.get(*table).unwrap_or(&0)).sum();
            let groups = *counts.get("manuscript_groups").unwrap_or(&0);
            let garbage = counts.values().sum::<usize>() - structural - groups;

            // #24a：结构表恒 7 条，与章数无关
            assert_eq!(structural, 7,
                "{chapters} 章时结构表 DELETE 应恒为 7 条（每表一条整表 DELETE），实际 {structural}：{counts:?}");
            for table in STRUCTURAL_TABLES {
                assert_eq!(counts.get(table), Some(&1), "{table} 应恰好 1 条整表 DELETE：{counts:?}");
            }
            assert_eq!(groups, 1, "manuscript_groups 恰好 1 条：{counts:?}");
            // #24b：GC 条数 == 待回收对象数（不是常数）
            assert_eq!(garbage, objects,
                "GC 条数应等于待回收对象数（逐 hash 一条 DELETE），{chapters} 章 / {objects} 对象时实际 {garbage}：{counts:?}");
            assert_eq!(counts.values().sum::<usize>(), 8 + objects,
                "总 DELETE 条数应为 8 + 对象数（不是 7、也不是 7×章数）：{counts:?}");
        }
    }

    /// #11b / N5 / N6：**未知键**在 rebuild 后逐字节保留。
    ///
    /// ⚠️ 这条是「禁止白名单重建」的**唯一守门人**，`#11`（检查那 8 个已知键在不在）拦不住它：
    /// 真实库顶层 8 键里 7 个都在 `OWNED_KEYS`（`src/api/planning.ts`），
    /// 所以「按 `OWNED_KEYS` 白名单重建」这个**错误实现**能通过 #11。
    /// 会丢的是 `mindmaps` 和**任何将来才加的键** —— 未知键不在任何白名单里，
    /// 白名单重建必然丢它。只有塞一个未知键才能把这个错误实现拦下来。
    ///
    /// ⚠️ 也不要只断言 `characterColumns`：它在 `OWNED_KEYS` 里，重建反而保住，
    /// 拿它单独做断言会**永远绿**。
    ///
    /// `purge` 与 `keep` 各跑一遍：两条路都必须零改动。
    /// （「只动 outline 子树」在 T03 的落点其实是「完全不碰 planning_state」——
    ///  outline 由前端 `saveConversion` 定点更新，见 §11.3 / §11.4.5。）
    #[test]
    fn unknown_planning_keys_survive_both_rebuild_modes() {
        for (label, text) in [("purge", "purge"), ("keep", "keep")] {
            let (scratch, _root, id) = structure_scratch();
            let mut project = Project::open(&scratch.0, &id).unwrap();
            let content = json!({
                "characters": [{ "id": "c1", "name": "沈砚" }],
                "characterCategories": [{ "id": "cat1" }],
                "characterColumns": [{ "id": "col1" }],
                "settings": [{ "id": "s1" }],
                "settingCategories": [{ "id": "sc1" }],
                "outline": { "groups": [{ "id": "g:old" }], "chapters": [{ "id": "c:old" }], "trees": {}, "total": 999 },
                "inspiration": [{ "id": "i1", "anchor": { "document_id": "gone" } }],
                "typography": { "fontFamily": "serif" },
                "mindmaps": [{ "id": "m1" }],
                // 将来才可能出现的键：不在 OWNED_KEYS、不在任何白名单里
                "futureKeyV2": { "deep": [1, 2, 3], "中文": "雨声、钟声" }
            });
            project.update_planning(&json!({ "generation": 0, "content": content })).unwrap();
            let before = serde_json::to_string(&project.planning().unwrap()["content"]).unwrap();

            project.apply_structure(request(json!({
                "mode": "rebuild", "rebuild": { "text": text },
                "groups": [{ "title": "新卷", "documents": [{ "title": "新章" }] }]
            }))).unwrap();

            let after = serde_json::to_string(&project.planning().unwrap()["content"]).unwrap();
            // 逐字节比对**整份** content，而不是按白名单逐个键比对 ——
            // 按白名单比对正是「用错误实现也能通过」的写法。
            assert_eq!(after, before, "{label} 后 planning_state.content 被改动了");
            assert!(after.contains("futureKeyV2"), "未知键必须原样保留：{after}");
        }
    }

    /// N8：`commit` 失败时**文件一个都不能删**（证明文件删除真的在 commit 之后）。
    ///
    /// 造一个「提交必失败」的局面：另开一个连接、开启事务并读一次，持住 SHARED 锁；
    /// 本连接 `BEGIN IMMEDIATE` 能拿到 RESERVED（与 SHARED 兼容），但 commit 时申请
    /// EXCLUSIVE 会被挡住 → `SQLITE_BUSY`。把 `busy_timeout` 归零，让它立刻失败而不等 5 秒。
    ///
    /// 若实现把 `fs::remove_file` 写在 commit 之前，这条会红：表行回滚了、文件却已消失
    /// —— 那正是「表与文件不一致」的数据损坏形态。
    #[test]
    fn purge_keeps_object_files_when_commit_fails() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let doc = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
        seed_content(&mut project, &doc, "br-alt");
        let objects = root.join("history/objects");
        let files_before = json_files(&objects);
        let rows_before = table_count(&structure_db(&root), "content_objects");
        assert!(rows_before >= 1 && files_before >= 1, "前提：至少要有一个对象行和一个文件");

        // 占住 SHARED 锁
        let blocker = structure_db(&root);
        blocker.execute_batch("BEGIN; SELECT count(*) FROM documents;").unwrap();
        project.db.busy_timeout(std::time::Duration::ZERO).unwrap();

        let result = project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" }, "groups": []
        })));
        assert!(matches!(result, Err(Error::Database(_))), "提交应失败并报数据库错误，实际 {result:?}");
        blocker.execute_batch("ROLLBACK").unwrap();

        let db = structure_db(&root);
        assert_eq!(table_count(&db, "content_objects"), rows_before, "回滚后对象行必须一个不少");
        assert_eq!(json_files(&objects), files_before,
            "commit 失败时文件一个都不能删 —— 说明删文件写在了 commit 之前");
        assert!(fk_violations(&db).is_empty());
    }

    /// N11：绕过 `check_title` 直接喂空标题时，用户看到的是「磁盘」而不是「请输入名称」。
    ///
    /// 这条**不是在测 `apply_structure`**，是在证明 §11.4.4 第 7 条（`check_title` 必须在
    /// 第一条 `INSERT` 之前）为什么不是洁癖：`title` 上的 `CHECK (length(trim(title)) > 0)`
    /// 会抛 `CHECK constraint failed` → 经 `Error::Database` → 用户看到
    /// 「数据库暂时无法读写，请检查磁盘空间与作品目录」——**指向磁盘，实际是某个卷名是空的**。
    /// 与 `rebuild_text` 那个坑同类：报错文案把人带向错误的原因，排查会绕很远。
    ///
    /// 当前 `check_title` 在位，正常路径永不触发这条；一旦有人把它挪到 `INSERT` 之后
    /// 或注释掉，这条测试是唯一会说出真相的地方。
    #[test]
    fn empty_title_reaching_sqlite_reports_a_disk_error_not_a_user_message() {
        let (scratch, root, _id) = structure_scratch();
        let db = structure_db(&root);
        let raw = db.execute(
            "INSERT INTO manuscript_groups (id, title, sort_order) VALUES ('g-empty', '   ', 0)", [])
            .unwrap_err();
        assert!(raw.to_string().contains("CHECK constraint failed"), "实际 {raw}");
        let wrapped = Error::from(raw);
        assert!(matches!(wrapped, Error::Database(_)), "实际 {wrapped}");
        assert_eq!(wrapped.to_string(), "数据库暂时无法读写，请检查磁盘空间与作品目录",
            "结论：sqlite 层拦下来时，用户拿不到「请输入名称」这类可执行提示");
    }

    /// N12：`planning_state` 整行删掉之后**没有第二处默认值可依赖**。
    ///
    /// 005 迁移里只有一句 `INSERT INTO planning_state VALUES (1, 0, '{}')` 作初值。
    /// 若有人在同一个事务里顺手「整行删了重建」，写错 `singleton` 或漏了 `content`
    /// 就再也回不到可用状态（STRICT + `singleton CHECK(=1)` + `content NOT NULL`）。
    /// `apply_structure` 本来就不该碰这张表 —— 这条是给「顺手加个清空」的人看的。
    #[test]
    fn planning_state_row_cannot_be_rebuilt_from_defaults() {
        let (scratch, root, _id) = structure_scratch();
        let db = structure_db(&root);
        db.execute("DELETE FROM planning_state", []).unwrap();
        assert!(db.execute("INSERT INTO planning_state (singleton, generation) VALUES (1, 0)", []).is_err(),
            "content 是 NOT NULL 且无默认值，少一列必须被拒");
        assert!(db.execute(
            "INSERT INTO planning_state (singleton, generation, content) VALUES (2, 0, '{}')", []).is_err(),
            "singleton 必须恰为 1");
        // 唯一正确的写法（此时用户那行数据其实已经丢了 —— 这才是重点）
        db.execute("INSERT INTO planning_state (singleton, generation, content) VALUES (1, 0, '{}')", []).unwrap();
    }

    /// 建作品是「先写到 .{id}.creating，最后 rename 到位」的两段式：中途失败必须自己收拾干净。
    ///
    /// 这里的失败是真实可复现的一种：目标目录名刚好被占（同一 id 已存在 / 恰好撞上同步盘的
    /// 占位文件），`fs::rename` 会失败。此时若不清 staging，作品库根下就留下一个点开头、
    /// 书架看不见、用户也删不到的目录，里面还躺着一份完整的 project.db。
    #[test]
    fn failed_creation_leaves_no_hidden_staging_directory() {
        let scratch = Scratch::new();
        let id = "00000000-0000-4000-8000-000000000000";
        // 用**非空目录**占住目标名：rename 到「非空目录」上，Windows 与 Unix 都必失败
        // （换成空目录也不行：Windows 的 MoveFileEx 会把文件替换掉，实测能 rename 成功）
        fs::create_dir(scratch.0.join(id)).unwrap();
        fs::write(scratch.0.join(id).join("occupied"), b"occupied").unwrap();
        let error = match create_named(&scratch.0, id, ProjectType::Novel, "第一卷".into(), &Value::Null) {
            Ok(_) => panic!("目标名被占用时不该成功"),
            Err(error) => error,
        };
        assert!(matches!(error, Error::Io(_)), "实得：{error:?}");
        let leftovers: Vec<String> = fs::read_dir(&scratch.0).unwrap().flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with('.') && name.ends_with(".creating"))
            .collect();
        assert!(leftovers.is_empty(), "失败后留下了半成品目录：{leftovers:?}");
    }

    /// N13：`collect_garbage` 写死的表名集合 == `PRAGMA foreign_key_list` 动态查出的集合。
    ///
    /// 这是「防迁移腐化」唯一能在 CI 里发出声音的地方（理由见 `collect_garbage` 的注释）。
    #[test]
    fn gc_table_list_matches_the_schema() {
        let (scratch, root, _id) = structure_scratch();
        let db = structure_db(&root);
        let dynamic = referencing_tables(&db);
        let hardcoded = gc_tables_from_source();
        assert_eq!(hardcoded, dynamic, "{}", gc_rotation_hint(&hardcoded, &dynamic));
    }

    /// N15：**N13 的反向验证** —— 证明那条静态断言真的能证伪。
    ///
    /// 临时加一张引用 `content_objects` 的表，N13 的比对必须红。
    /// 若仍绿，说明 N13 写成了恒真断言 —— 那它比没有更坏，因为它会让人以为有守卫。
    /// 这是「防御性代码必须配一条能证伪该防御的测试」的具体落法。
    #[test]
    fn gc_table_guard_can_actually_fail() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE content_objects (hash TEXT PRIMARY KEY NOT NULL);
             CREATE TABLE revisions (object_hash TEXT NOT NULL REFERENCES content_objects(hash));
             CREATE TABLE export_snapshots (object_hash TEXT NOT NULL REFERENCES content_objects(hash));",
        ).unwrap();
        let dynamic = referencing_tables(&db);
        let hardcoded = gc_tables_from_source();
        let missing: Vec<&String> = dynamic.iter().filter(|table| !hardcoded.contains(table)).collect();
        assert_eq!(missing, vec!["export_snapshots"], "守卫必须能证伪：写死 {hardcoded:?} / 动态 {dynamic:?}");
        let hint = gc_rotation_hint(&hardcoded, &dynamic);
        assert!(hint.contains("export_snapshots") && hint.contains("整批回滚") && hint.contains("collect_garbage"),
            "报错文案要能直接指出改哪里，实际：{hint}");
    }

    /// #15 / #25：200 章 purge 的耗时，以及「文件删除在 commit 之后」带来的内存特征。
    ///
    /// 耗时的门槛按 **debug 构建**放宽（release 实测 595 ms，debug 慢一个量级）。
    /// 这条只防「退化成逐章循环」这种数量级变化，不当性能基准用。
    ///
    /// 「峰值内存不随对象数增长」在单测里无法直接量（没有用量峰值 API），
    /// 但那件事在代码结构上是二值判断：`fs::remove_file` 是否在 `commit()` 之后。
    /// 顺序对了就不可能驻留对象字节 —— 所以这里用**语句数 + 文件确实被删**两条间接钉住，
    /// 顺序本身由 `purge_keeps_object_files_when_commit_fails` 直接证伪。
    /// 这里不假装测了内存：量不出来的东西写成断言只会是一句恒真的话。
    #[test]
    fn purge_handles_two_hundred_chapters_quickly() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        {
            let db = structure_db(&root);
            db.execute("DELETE FROM documents", []).unwrap();
            // `create` 会建一个默认父卷（「第一卷」），先清掉再按 20 卷造，
            // 否则 `removed.groups` 会是 21 —— 断言写死 20 就会红在一个无关的地方。
            db.execute("DELETE FROM manuscript_groups", []).unwrap();
            // 20 卷 × 10 章 = 200 章；每章配一个对象，走真实的文件删除路径
            for group in 0..20 {
                db.execute("INSERT INTO manuscript_groups (id, title, sort_order) VALUES (?1, ?2, ?3)",
                    params![format!("g{group}"), format!("第{group}卷"), group]).unwrap();
                for seq in 0..10 {
                    db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES (?1, NULL, 'chapter', ?2, ?3, ?4)",
                        params![format!("d-{group}-{seq}"), format!("第{seq}章"), seq, format!("g{group}")]).unwrap();
                }
            }
            assert_eq!(table_count(&db, "documents"), 200);
        }

        let started = std::time::Instant::now();
        let result = project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" },
            "groups": [{ "title": "新卷", "documents": [{ "title": "新章" }] }]
        }))).unwrap();
        let elapsed = started.elapsed();

        assert_eq!(result["removed"]["documents"], 200);
        assert_eq!(result["removed"]["groups"], 20);
        assert!(elapsed.as_secs() < 5, "200 章 purge 在 debug 下也应远快于此，实际 {elapsed:?}");
        let db = structure_db(&root);
        assert_eq!(table_count(&db, "documents"), 1, "只剩新建的那 1 章");
        assert_eq!(table_count(&db, "manuscript_groups"), 1);
        assert!(fk_violations(&db).is_empty());
    }

    /// #2：**4 种偷懒删法全部报错** —— 这是删除顺序那条注释的唯一证伪手段。
    ///
    /// 不验这条的话，「顺序是硬约束」就只是一段自我声明：注释说不能调换，
    /// 但没人知道调换了会怎样、甚至不知道会不会真的失败。三个月后有人「简化」这段时，
    /// 没有任何东西会拦他。
    ///
    /// 4 种偷懒写法各对应一种「看起来更合理」的思路，每种都必须在**造出对应形态的库上**失败
    /// （空库上它们都会「成功」，所以每条都先造数据）：
    ///   ① 先删 documents（「结构表嘛，主表先清」）—— 需要双分支 + 成链 revision
    ///   ② 先删 revisions（「历史不要了」）—— 需要 branch_heads 与回执
    ///   ③ 按 id 逐条删 documents（「精确删除更安全」）—— 需要父→子→孙
    ///   ④ 按 created_at 升序删 revisions（「旧的先清」）—— 需要成链 revision
    #[test]
    fn lazy_delete_orders_are_all_rejected() {
        let cases: [(&str, &[&str]); 4] = [
            ("① 先删 documents", &["DELETE FROM documents"]),
            ("② 先删 revisions", &["DELETE FROM revisions"]),
            ("③ 按 id 逐条删 documents（父先于子）", &[
                "DELETE FROM operation_receipts",
                "DELETE FROM branch_heads",
                "DELETE FROM revisions",
                "DELETE FROM history_baselines",
                "DELETE FROM manuscript_counts",
                "DELETE FROM autosave_state",
                "DELETE FROM documents WHERE id = 'n1'",
            ]),
            // ④ 先删「更旧的那条」revision —— chain-2 的 parent_id 还指着 chain-1，
            // 所以删 chain-1 必须被外键拦住。
            //
            // ⚠️ 这里**不用** `ORDER BY created_at` 表达「旧的先删」，两个原因：
            //   ① SQLite 默认不支持 `DELETE ... ORDER BY`（要 `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`
            //      编译选项），写了会拿到 `near "ORDER": syntax error` —— 那不是顺序约束，是语法错。
            //      这条我踩了一次：断言报出「原因不是外键」，才看出是自己 SQL 写错。
            //   ② 就算用子查询绕开语法，`created_at` 并列（同一毫秒内的多条 revision 很常见）
            //      会让「谁是最旧」不确定 —— 测试会时绿时红。用确定的 id 表达意图。
            ("④ 先删更旧的 revision（子版本还引用它）", &[
                "DELETE FROM operation_receipts",
                "DELETE FROM branch_heads",
                "DELETE FROM revisions WHERE id = 'chain-1'",
            ]),
        ];

        for (label, statements) in cases {
            let (scratch, root, id) = structure_scratch();
            let mut project = Project::open(&scratch.0, &id).unwrap();
            let doc = project.details().unwrap()["documents"][0]["id"].as_str().unwrap().to_owned();
            let db = structure_db(&root);
            seed_content(&mut project, &doc, "br-alt");
            // 父→子→孙 三级层级（③ 需要 n1 这个父级 id）
            db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES ('n1', NULL, 'chapter', '父', 10, NULL)", []).unwrap();
            db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES ('n2', 'n1', 'chapter', '子', 11, NULL)", []).unwrap();
            db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES ('n3', 'n2', 'chapter', '孙', 12, NULL)", []).unwrap();
            // 成链 revision（④ 需要）：parent_id 指向已有那条
            let hash: String = db.query_row(
                "SELECT object_hash FROM autosave_state WHERE document_id = ?1", [&doc], |row| row.get(0)).unwrap();
            // 成链 revision（④ 需要）：`parent_id` 自引用，删父必须先删子
            db.execute(
                "INSERT INTO revisions (id, branch_id, document_id, parent_id, object_hash, source, created_at)
                 VALUES ('chain-1', 'br-alt', ?1, ?2, ?3, 'automatic', '2026-12-10T00:00:01Z')",
                params![doc, format!("br-alt-rev-{doc}"), hash]).unwrap();
            db.execute(
                "INSERT INTO revisions (id, branch_id, document_id, parent_id, object_hash, source, created_at)
                 VALUES ('chain-2', 'br-alt', ?1, 'chain-1', ?2, 'automatic', '2026-12-10T00:00:02Z')",
                params![doc, hash]).unwrap();

            let tx = db.unchecked_transaction().unwrap();
            let mut failure = None;
            for statement in statements {
                if let Err(error) = tx.execute(statement, []) {
                    failure = Some((statement.to_string(), error));
                    break;
                }
            }
            match failure {
                Some((statement, error)) => assert!(
                    error.to_string().contains("FOREIGN KEY constraint failed"),
                    "{label} 在「{statement}」上失败了，但原因不是外键：{error}"),
                None => panic!("{label} 居然成功了 —— 顺序约束是假的，或者造的数据没造出该形态"),
            }
            // 回滚（drop tx）→ 数据一行不少。错的代价是「整批失败」，不是「静默删掉」。
            drop(tx);
            assert_eq!(table_count(&db, "documents"), 4, "{label} 失败后数据不应有任何变化");
            assert!(fk_violations(&db).is_empty(), "{label} 回滚后不能留悬空外键");
        }
    }

    /// #4：keep 的三条件 —— 漏 WHERE 会把原有未归属章一起重排（这条盯的是注释里的那条警告）
    #[test]
    fn keep_does_not_renumber_existing_loose_documents() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let db = structure_db(&root);
        db.execute("DELETE FROM documents", []).unwrap();
        db.execute("DELETE FROM manuscript_groups", []).unwrap();
        db.execute("INSERT INTO manuscript_groups (id, title, sort_order) VALUES ('ga', 'A卷', 0)", []).unwrap();
        db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES ('a1', NULL, 'chapter', 'A1', 0, 'ga')", []).unwrap();
        for (doc, sort) in [("u1", 0), ("u2", 1), ("u3", 2)] {
            db.execute("INSERT INTO documents (id, parent_id, kind, title, sort_order, group_id) VALUES (?1, NULL, 'chapter', ?1, ?2, NULL)",
                params![doc, sort]).unwrap();
        }

        project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "keep" }, "groups": []
        }))).unwrap();

        let mut stmt = db.prepare("SELECT sort_order FROM documents WHERE id IN ('u1','u2','u3') ORDER BY id").unwrap();
        let sorts: Vec<i64> = stmt.query_map([], |row| row.get(0)).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(sorts, vec![0, 1, 2], "原有未归属章的 sort_order 必须一个都不动");
        // a1 被释放后接在 3 之后
        let released_sort: i64 = db.query_row("SELECT sort_order FROM documents WHERE id = 'a1'", [], |row| row.get(0)).unwrap();
        assert_eq!(released_sort, 3, "释放的章应接在现有未归属之后");
    }

    /// 入参校验：宁可整批拒绝，也不要写一半
    #[test]
    fn invalid_requests_are_rejected_before_any_write() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let db = structure_db(&root);
        let before_docs = table_count(&db, "documents");
        let before_groups = table_count(&db, "manuscript_groups");

        // ① rebuild 但没选正文处理方式 → 明确文案，不是「内容无效」
        let error = project.apply_structure(request(json!({ "mode": "rebuild", "groups": [] }))).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message == "请先选择正文如何处理"), "{error}");

        // ② rebuild.text 是非法值
        let error = project.apply_structure(request(json!({ "mode": "rebuild", "rebuild": { "text": "delete" }, "groups": [] }))).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message == "请先选择正文如何处理"), "{error}");

        // ③ mode 非法
        let error = project.apply_structure(request(json!({ "mode": "replace", "groups": [] }))).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message == "玩法无效"), "{error}");

        // ④ 空标题 / 超长标题 —— 必须在任何 INSERT 之前拦住
        let error = project.apply_structure(request(json!({
            "mode": "append", "groups": [{ "title": "   ", "documents": [] }]
        }))).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message == "请输入名称"), "{error}");

        let long = "长".repeat(101);
        let error = project.apply_structure(request(json!({
            "mode": "append", "groups": [{ "title": long, "documents": [] }]
        }))).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message == "名称最多 100 个字符"), "{error}");

        assert_eq!(table_count(&db, "documents"), before_docs, "校验失败不能写入任何章");
        assert_eq!(table_count(&db, "manuscript_groups"), before_groups, "校验失败不能写入任何卷");
    }

    /// #10 / 元数据 6 表行数不变（purge 只碰结构层）
    #[test]
    fn purge_leaves_metadata_tables_untouched() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let db = structure_db(&root);
        let watched = ["project_info", "migration_history", "branches", "edit_time", "writing_days", "planning_state"];
        let before: Vec<i64> = watched.iter().map(|table| table_count(&db, table)).collect();

        project.apply_structure(request(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" },
            "groups": [{ "title": "新卷", "documents": [{ "title": "新章" }] }]
        }))).unwrap();

        let after: Vec<i64> = watched.iter().map(|table| table_count(&db, table)).collect();
        assert_eq!(before, after, "purge 动了不该动的元数据表：{watched:?} {before:?} → {after:?}");
        assert!(table_count(&db, "branches") >= 2, "branches 不能被删（主分支 + 副分支都得在）");
    }

    /// append 模式：不删任何东西，只在末尾追加
    #[test]
    fn append_only_adds_and_never_removes() {
        let (scratch, root, id) = structure_scratch();
        let mut project = Project::open(&scratch.0, &id).unwrap();
        let db = structure_db(&root);
        let before_docs = table_count(&db, "documents");
        let before_groups = table_count(&db, "manuscript_groups");

        let result = project.apply_structure(request(json!({
            "mode": "append",
            "groups": [{ "title": "追加卷", "documents": [{ "title": "追加章一" }, { "title": "追加章二" }] }],
            "looseDocuments": [{ "title": "未归属章" }]
        }))).unwrap();

        assert_eq!(result["removed"]["groups"], 0);
        assert_eq!(result["removed"]["documents"], 0);
        assert_eq!(result["removed"]["releasedDocuments"], 0);
        assert_eq!(table_count(&db, "documents"), before_docs + 3);
        assert_eq!(table_count(&db, "manuscript_groups"), before_groups + 1);
        assert_eq!(result["groups"][0]["documents"].as_array().unwrap().len(), 2);
        assert_eq!(result["looseDocuments"].as_array().unwrap().len(), 1);
    }

    /// 契约形状：`rebuild` 必须是对象（`{"text":"purge"}`），不能是字符串
    #[test]
    fn rebuild_field_shape_matches_the_contract() {
        // 正确形状
        let parsed: StructureRequest = serde_json::from_value(json!({
            "mode": "rebuild", "rebuild": { "text": "purge" }, "looseDocuments": [{ "title": "A" }]
        })).unwrap();
        assert_eq!(parsed.rebuild.as_ref().map(|spec| spec.text.as_str()), Some("purge"));
        assert_eq!(parsed.loose_documents.len(), 1, "looseDocuments 必须按 camelCase 解出来");

        // 旧写法（字符串）解不出来 —— 这正是 §11.4.1 要提醒的坑
        assert!(serde_json::from_value::<StructureRequest>(json!({
            "mode": "rebuild", "rebuild": "purge", "groups": []
        })).is_err());
    }

    /// 1.8.4：AI 会话落库。三条要证的事——
    /// ① 存下来的能原样读回（messages 是 JSON 数组，不能被压成字符串）；
    /// ② **跟书绑定**：换一本书就读不到，这正是 localStorage 版本做不到的；
    /// ③ 删除只删自己那条。
    #[test]
    fn ai_chats_are_scoped_to_book_and_roundtrip() {
        let scratch = Scratch::new();
        let book = new_id();
        let other = new_id();
        let chat = new_id();

        save_ai_chat(
            &scratch.0, &book, &chat,
            &json!({
                "title": "雾港灯语 · 设定问答",
                "messages": [
                    { "role": "user", "content": "巡夜人小屋在哪" },
                    { "role": "assistant", "content": "灯塔区最里面" }
                ]
            }),
        )
        .unwrap();

        let listed = ai_chats(&scratch.0, &book).unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1);
        assert_eq!(listed[0]["title"], "雾港灯语 · 设定问答");
        assert_eq!(listed[0]["messages"][1]["content"], "灯塔区最里面");
        // 落库时间由后端给，前端时钟不参与
        assert!(listed[0]["updatedAt"].as_i64().unwrap() > 0);

        // 换一本书：同一张表里查不到（localStorage 版本做不到这一点）
        assert!(ai_chats(&scratch.0, &other).unwrap().as_array().unwrap().is_empty());

        // 覆盖：同 id 再存一次是更新而不是插两条
        save_ai_chat(&scratch.0, &book, &chat, &json!({
            "title": "改过的标题", "messages": [{ "role": "user", "content": "嗯" }]
        }))
        .unwrap();
        let listed = ai_chats(&scratch.0, &book).unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1, "同 id 必须是覆盖");
        assert_eq!(listed[0]["title"], "改过的标题");

        delete_ai_chat(&scratch.0, &book, &chat).unwrap();
        assert!(ai_chats(&scratch.0, &book).unwrap().as_array().unwrap().is_empty());
    }

    /// 1.8.5：改标题只动 `title`。三件事要证——
    /// ① 标题真的换了；② **`updated_at` 不动**（重命名不是对话活动，不该把旧会话顶到最前，
    /// 更不能把它挤出 30 条上限被裁掉）；③ 空标题与不存在的会话都拒绝。
    #[test]
    fn rename_ai_chat_only_touches_title() {
        let scratch = Scratch::new();
        let book = new_id();
        let chat = new_id();
        save_ai_chat(
            &scratch.0,
            &book,
            &chat,
            &json!({ "title": "帮我想想这个", "messages": [{ "role": "user", "content": "在吗" }] }),
        )
        .unwrap();
        let first = ai_chats(&scratch.0, &book).unwrap();
        let stamp = first[0]["updatedAt"].as_i64().unwrap();

        rename_ai_chat(&scratch.0, &book, &chat, &json!({ "title": "雾港灯语 · 巡夜人设定" })).unwrap();

        let after = ai_chats(&scratch.0, &book).unwrap();
        assert_eq!(after[0]["title"], "雾港灯语 · 巡夜人设定");
        assert_eq!(after[0]["updatedAt"].as_i64().unwrap(), stamp, "重命名不该动时间戳");
        // 消息体必须原样保留：改名不是重存
        assert_eq!(after[0]["messages"][0]["content"], "在吗");

        assert!(rename_ai_chat(&scratch.0, &book, &chat, &json!({ "title": "   " })).is_err());
        assert!(rename_ai_chat(&scratch.0, &book, &new_id(), &json!({ "title": "不存在" })).is_err());
    }

    /// 会话内容必须是数组：挡掉「把整段文本当 messages 传进来」这类误用
    #[test]
    fn ai_chat_rejects_malformed_messages() {        let scratch = Scratch::new();
        let err = save_ai_chat(&scratch.0, &new_id(), &new_id(), &json!({ "messages": "随便一段话" }))
            .expect_err("messages 不是数组应当被拒");
        assert!(format!("{err:?}").contains("会话内容"), "错误要说清是会话内容的问题：{err:?}");
    }
}
