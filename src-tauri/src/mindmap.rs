// 外部脑图导入（1.8.0）：把 .xmind / .mm / .opml 读成一棵纯文字节点树。
//
// 只取「文字 + 子节点」，备注 / 图片 / 超链接 / 标签一律丢弃：图片转 data URL 会
// 直接冲爆规划的 8 MB 上限，其余字段在 PRD 里也没有去向，从结构上堵死比事后裁剪可靠。
//
// 格式按**内容**嗅探，不看扩展名（PRD 7.1.2）：
//   zip 头（PK\x03\x04）→ xmind；`<map>` → FreeMind；`<opml>` → OPML。
// 两代 xmind 按压缩包内的条目分派：content.json（XMind 2020+）/ content.xml（XMind 8）。
//
// 本模块只做解析，不写盘、不碰 planning，转换（大纲 / 角色 / 设定）由上层负责。
//
// ── 两条知情的宽松取舍（2026-12-10 与 lead 定，不是疏漏）──
//
// 1. **放行裸 `&`**（`allow_dangling_amp`）：手改过的 `.mm` / `.opml` 里
//    `TEXT="雨声 & 钟声"`（没写 `&amp;`）极常见。quick-xml 默认会因此把**整份文件**
//    判成损坏，用户一个字都拿不回来 —— 那是「完美主义造成的数据不可用」。
//    放行后裸 `&` 原样保留、`&amp;` 正常反转义；`Parsed.lenient_xml` 为 true，
//    前端可在结果页提示「文件里有未转义的 &，已按原样读取」，让用户知道我们
//    没有悄悄改动他的文件。
//
// 2. **docx 改名成 .xmind 不特判**：路径是 `PK\x03\x04` → `parse_xmind` →
//    找不到 content.json 也找不到 content.xml → `INVALID`（「无法解析该文件…」）。
//    刻意不在脑图解析器里塞 docx 识别逻辑（职责越界，且是极低频误操作）。
//    该文案已把三种格式的可能性说全，用户改回正确入口即可。

use std::{
    fs,
    io::{Cursor, Read},
    path::Path,
};

use quick_xml::{
    XmlVersion,
    escape::resolve_predefined_entity,
    events::{BytesStart, Event},
    reader::Reader,
};
use serde::Serialize;
use zip::ZipArchive;

use crate::store::{Error, Result};

/// 脑图文件体积上限（与文稿导入同一档）
pub const FILE_LIMIT: u64 = 64 * 1024 * 1024;

/// 解析深度上限：防爆栈，不是产品层级上限（产品层级由前端约束）
const MAX_PARSE_DEPTH: usize = 64;

/// 节点总数上限：超此值直接拒绝，避免一棵巨树把内存吃光
const MAX_PARSE_NODES: usize = 20_000;

/// 结构守卫：解析阶段最多记录这么深的元素。它只防病态文件，
/// 与 MAX_PARSE_DEPTH（对外可见的截断点）是两件事。
const MAX_SOURCE_DEPTH: usize = 512;

/// 结构守卫：最多记录这么多 XML 元素。约 320k 元素已有 ~32 MB 内存，
/// 一个正常的 2 万节点脑图远低于此值。
const MAX_ELEMENTS: usize = MAX_PARSE_NODES * 16;

/// 读取压缩包内条目时的解压上限（防 zip 炸弹：64 MB 的包能炸出几 GB）
const ENTRY_LIMIT: u64 = FILE_LIMIT;

/// 统一文案（P0-20：不暴露技术栈名词，zip / json 这类库名可以留）
const INVALID: &str = "无法解析该文件，可能已损坏或不是有效的 XMind / FreeMind / OPML 文件";
const NO_ROOT: &str = "这个脑图里没有可导入的内容";
const EMPTY: &str = "这个文件是空文件";
const TOO_BIG: &str = "脑图文件超过 64 MB 上限";
const TOO_MANY: &str = "这个脑图节点太多，超过 2 万个上限";

/// 解析出的一棵纯文字节点树
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct RawNode {
    pub text: String,
    pub children: Vec<RawNode>,
}

/// 解析结果与统计
#[derive(Debug, Clone)]
pub struct Parsed {
    /// "xmind" | "freemind" | "opml"
    pub format: &'static str,
    pub root: RawNode,
    pub nodes: usize,
    pub max_depth: usize,
    /// 因超深被截断丢弃的节点数
    pub truncated_depth: usize,
    /// 源文件画布数；> 1 表示多画布，只取了第一个
    pub multi_canvas: usize,
    /// 识别到 XMind 结构类时给出的布局建议（值是前端 LAYOUTS 里的取值）
    pub layout_hint: Option<&'static str>,
    /// 解析时容忍了未转义的 `&`（见模块注释第 1 条）。
    ///
    /// 只做加法：前端不读也无害。读到时可在结果页提示「文件里有未转义的 &，
    /// 已按原样读取」—— 用户下次用别的工具打开这个文件发现报错时，
    /// 才不会怀疑是我们改坏了他的文件。
    pub lenient_xml: bool,
}

#[derive(Debug, Clone, Copy, Default)]
struct Stats {
    nodes: usize,
    max_depth: usize,
    truncated_depth: usize,
}

// ───────────────────────────── 对外入口 ─────────────────────────────

/// 按内容嗅探解析一个脑图文件
pub fn parse_file(path: &Path) -> Result<Parsed> {
    let size = fs::metadata(path).map_err(|_| Error::Missing("要导入的脑图文件"))?.len();
    if size == 0 {
        return Err(Error::Invalid(EMPTY));
    }
    if size > FILE_LIMIT {
        return Err(Error::Invalid(TOO_BIG));
    }
    let bytes = fs::read(path).map_err(|_| Error::Missing("要导入的脑图文件"))?;
    if bytes.is_empty() {
        return Err(Error::Invalid(EMPTY));
    }
    // 1) zip 容器：只可能是 xmind（docx 之类的压缩包会在这里被 INVALID 挡住）
    if bytes.starts_with(b"PK\x03\x04") {
        return parse_xmind(&bytes);
    }
    // 2) 纯 XML 文本：按根标签分派（先只读到首个元素，避免整树白建一遍）
    let text = decode(&bytes);
    if text.trim().is_empty() {
        return Err(Error::Invalid(EMPTY));
    }
    let lenient = has_dangling_amp(&text);
    match root_name(&text)?.as_str() {
        "map" => Ok(finish_lenient("freemind", parse_freemind(&text)?, 1, None, lenient)),
        "opml" => Ok(finish_lenient("opml", parse_opml(&text)?, 1, None, lenient)),
        _ => Err(Error::Invalid(INVALID)),
    }
}

/// 解析 .xmind（zip 容器）：两代格式按包内条目分派
pub fn parse_xmind(bytes: &[u8]) -> Result<Parsed> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| Error::Invalid(INVALID))?;
    // 先取全量条目名，避免与后面的 by_name 抢可变借用
    let names: Vec<String> = archive
        .file_names()
        .filter_map(|name| name.ok())
        .map(|name| name.into_owned())
        .collect();
    // 先认压缩包根目录下的那一个：包内还可能有 `Thumbnails/content.json` 这类同名条目，
    // 「按条目顺序取第一个匹配」会读到缩略图目录里的东西，整棵树解析失败。
    let pick = |wanted: &str| -> Option<&String> {
        names
            .iter()
            .find(|name| name.as_str().eq_ignore_ascii_case(wanted))
            .or_else(|| names.iter().find(|name| base_name(name).eq_ignore_ascii_case(wanted)))
    };
    let json_entry = pick("content.json");
    let xml_entry = pick("content.xml");

    if let Some(entry) = json_entry {
        let raw = read_entry(&mut archive, entry)?;
        let text = decode(&raw);
        let sheet = xmind_json(&text)?;
        return Ok(finish("xmind", sheet.root, sheet.sheets, sheet.hint));
    }
    if let Some(entry) = xml_entry {
        let raw = read_entry(&mut archive, entry)?;
        let text = decode(&raw);
        let sheet = xmind_xml(&text)?;
        return Ok(finish("xmind", sheet.root, sheet.sheets, sheet.hint));
    }
    Err(Error::Invalid(INVALID))
}

/// 解析 FreeMind .mm
pub fn parse_freemind(xml: &str) -> Result<RawNode> {
    let dom = build_xml(xml)?;
    freemind_root(&dom)
}

/// 解析 OPML（幕布 / 各类大纲导出）
pub fn parse_opml(xml: &str) -> Result<RawNode> {
    let dom = build_xml(xml)?;
    opml_root(&dom)
}

/// 统计「会被前端截断」的节点数（供 P1 提示与验收用）。
///
/// 计数口径必须与前端一致：`MindMapWindow.tsx:317` 判的是 JS `plain.length`，
/// 即 UTF-16 code unit 数（emoji / 扩展区汉字算 2），不是字符数。
///
/// ⚠️ 这是跨语言的隐式契约。**若前端的 `MAX_TEXT`（当前 20）或它的判定方式变更，
/// 此函数必须同步**，否则后端报的「超长节点数」会与前端实际截断数不符，
/// 而用户永远查不出为什么提示数字和结果对不上。
pub fn count_long_texts(root: &RawNode, limit: usize) -> usize {
    let mut total = 0usize;
    let mut stack: Vec<&RawNode> = vec![root];
    while let Some(node) = stack.pop() {
        if node.text.encode_utf16().count() > limit {
            total += 1;
        }
        stack.extend(node.children.iter());
    }
    total
}

// ───────────────────────────── 收尾与统计 ─────────────────────────────

fn finish(
    format: &'static str,
    root: RawNode,
    multi_canvas: usize,
    layout_hint: Option<&'static str>,
) -> Parsed {
    finish_lenient(format, root, multi_canvas, layout_hint, false)
}

fn finish_lenient(
    format: &'static str,
    mut root: RawNode,
    multi_canvas: usize,
    layout_hint: Option<&'static str>,
    lenient_xml: bool,
) -> Parsed {
    let mut stats = Stats::default();
    normalize(&mut root, 0, &mut stats);
    Parsed {
        format,
        root,
        nodes: stats.nodes,
        max_depth: stats.max_depth,
        truncated_depth: stats.truncated_depth,
        multi_canvas: multi_canvas.max(1),
        layout_hint,
        lenient_xml,
    }
}

/// 统计节点数与最大深度，并把超过 MAX_PARSE_DEPTH 的子树整段截掉。
///
/// depth 传 0 表示根；根节点深度记为 1。
fn normalize(node: &mut RawNode, depth: usize, stats: &mut Stats) {
    let level = depth + 1;
    stats.nodes += 1;
    if level > stats.max_depth {
        stats.max_depth = level;
    }
    if !node.children.is_empty() {
        if level >= MAX_PARSE_DEPTH {
            stats.truncated_depth += count_descendants(&node.children);
            node.children.clear();
            return;
        }
        for child in node.children.iter_mut() {
            normalize(child, level, stats);
        }
    }
}

/// 迭代统计子树节点数（不用递归，防深树爆栈）
fn count_descendants(nodes: &[RawNode]) -> usize {
    let mut total = 0usize;
    let mut stack: Vec<&RawNode> = nodes.iter().collect();
    while let Some(node) = stack.pop() {
        total += 1;
        stack.extend(node.children.iter());
    }
    total
}

// ───────────────────────────── xmind ─────────────────────────────

/// 一张画布的解析结果：节点树 + 画布总数 + 结构类给出的布局建议
struct Sheet {
    root: RawNode,
    sheets: usize,
    hint: Option<&'static str>,
}

/// 新版 xmind：content.json 存的是「画布数组」，每张画布一棵 rootTopic
fn xmind_json(text: &str) -> Result<Sheet> {
    let doc: serde_json::Value = serde_json::from_str(text).map_err(|_| Error::Invalid(INVALID))?;
    let sheets = doc.as_array().ok_or(Error::Invalid(INVALID))?;
    // 多画布只取第一个（架构默认）。只认根上的结构类，逐节点的不采纳。
    let sheet = sheets.first().ok_or(Error::Invalid(NO_ROOT))?;
    let topic = sheet.get("rootTopic").ok_or(Error::Invalid(NO_ROOT))?;
    let hint = topic.get("structureClass").and_then(|v| v.as_str()).and_then(layout_of);
    let mut guard = 0usize;
    let root = json_topic(topic, 1, &mut guard)?;
    Ok(Sheet { root, sheets: sheets.len(), hint })
}

fn json_topic(topic: &serde_json::Value, depth: usize, guard: &mut usize) -> Result<RawNode> {
    *guard += 1;
    if *guard > MAX_PARSE_NODES {
        return Err(Error::Invalid(TOO_MANY));
    }
    let text = json_title(topic);
    let mut node = RawNode { text, children: Vec::new() };
    if depth >= MAX_SOURCE_DEPTH {
        return Ok(node);
    }
    // 只取 attached（主干）；detached 是自由主题，不导入
    if let Some(attached) = topic.get("children").and_then(|c| c.get("attached")).and_then(|a| a.as_array()) {
        for child in attached {
            node.children.push(json_topic(child, depth + 1, guard)?);
        }
    }
    Ok(node)
}

/// title 可能是字符串，也可能是 `{"text": ...}` 对象
fn json_title(topic: &serde_json::Value) -> String {
    match topic.get("title") {
        Some(serde_json::Value::String(text)) => clean(text),
        Some(serde_json::Value::Object(_)) => clean(
            topic
                .get("title")
                .and_then(|t| t.get("text"))
                .and_then(|t| t.as_str())
                .unwrap_or_default(),
        ),
        _ => String::new(),
    }
}

/// 旧版 xmind：content.xml（XMind 8），`<sheet><topic><title>` 层层嵌套
fn xmind_xml(xml: &str) -> Result<Sheet> {
    let dom = build_xml(xml)?;
    let sheets: Vec<&XEl> = dom.children.iter().filter(|child| child.name == "sheet").collect();
    // 少数导出没有 <sheet> 包裹，退化到根元素下直接找 topic
    let container: &XEl = sheets.first().copied().unwrap_or(&dom);
    let topic = container
        .children
        .iter()
        .find(|child| child.name == "topic")
        .ok_or(Error::Invalid(NO_ROOT))?;
    let hint = topic
        .attr("structure-class")
        .or_else(|| topic.attr("structureclass"))
        .and_then(layout_of);
    let mut guard = 0usize;
    let root = xml_topic(topic, 1, &mut guard)?;
    Ok(Sheet { root, sheets: sheets.len().max(1), hint })
}

fn xml_topic(topic: &XEl, depth: usize, guard: &mut usize) -> Result<RawNode> {
    *guard += 1;
    if *guard > MAX_PARSE_NODES {
        return Err(Error::Invalid(TOO_MANY));
    }
    // 只取直接子元素的 <title>；<notes> 之类一律不要
    let text = topic
        .children
        .iter()
        .find(|child| child.name == "title")
        .map(|title| clean(&title.text))
        .unwrap_or_default();
    let mut node = RawNode { text, children: Vec::new() };
    if depth >= MAX_SOURCE_DEPTH {
        return Ok(node);
    }
    if let Some(children) = topic.children.iter().find(|child| child.name == "children") {
        for topics in children.children.iter().filter(|child| child.name == "topics") {
            // type="detached" 是自由主题，跳过
            let attached = topics.attr("type").is_none_or(|kind| kind.eq_ignore_ascii_case("attached"));
            if !attached {
                continue;
            }
            for child in topics.children.iter().filter(|child| child.name == "topic") {
                node.children.push(xml_topic(child, depth + 1, guard)?);
            }
        }
    }
    Ok(node)
}

/// 把 XMind 的 structureClass 映射到前端 LAYOUTS 的取值（无匹配给 None）
fn layout_of(class: &str) -> Option<&'static str> {
    let class = class.to_ascii_lowercase();
    if class.contains("timeline") {
        Some("timeline")
    } else if class.contains("fishbone") {
        Some("fishbone")
    } else if class.contains("org-chart") || class.contains("orgchart") || class.contains("tree") {
        Some("organizationStructure")
    } else if class.contains("logic") || class.contains("right") || class.contains("left") {
        Some("logicalStructure")
    } else if class.contains("map") {
        Some("mindMap")
    } else {
        None
    }
}

// ───────────────────────────── FreeMind / OPML ─────────────────────────────

/// 只读到第一个元素就停，用来按根标签嗅探格式，不必先建整棵树
fn root_name(xml: &str) -> Result<String> {
    let mut reader = Reader::from_str(xml);
    loop {
        match reader.read_event().map_err(|_| Error::Invalid(INVALID))? {
            Event::Start(start) | Event::Empty(start) => {
                return Ok(start.local_name().as_ref().to_ascii_lowercase());
            }
            Event::Eof => return Err(Error::Invalid(INVALID)),
            _ => {}
        }
    }
}

fn freemind_root(dom: &XEl) -> Result<RawNode> {
    if dom.name != "map" {
        return Err(Error::Invalid(INVALID));
    }
    let root = dom
        .children
        .iter()
        .find(|child| child.name == "node")
        .ok_or(Error::Invalid(NO_ROOT))?;
    let mut guard = 0usize;
    freemind_node(root, 1, &mut guard)
}

/// `.mm`：文字在 `TEXT` 属性（大写）。TEXT 缺失或为空都**保留为空文本节点**（P0-03）。
fn freemind_node(el: &XEl, depth: usize, guard: &mut usize) -> Result<RawNode> {
    *guard += 1;
    if *guard > MAX_PARSE_NODES {
        return Err(Error::Invalid(TOO_MANY));
    }
    let text = el.attr("text").map(clean).unwrap_or_default();
    let mut node = RawNode { text, children: Vec::new() };
    if depth >= MAX_SOURCE_DEPTH {
        return Ok(node);
    }
    for child in el.children.iter().filter(|child| child.name == "node") {
        node.children.push(freemind_node(child, depth + 1, guard)?);
    }
    Ok(node)
}

fn opml_root(dom: &XEl) -> Result<RawNode> {
    if dom.name != "opml" {
        return Err(Error::Invalid(INVALID));
    }
    let body = dom.children.iter().find(|child| child.name == "body").unwrap_or(dom);
    let root = body
        .children
        .iter()
        .find(|child| child.name == "outline")
        .ok_or(Error::Invalid(NO_ROOT))?;
    let mut guard = 0usize;
    opml_node(root, 1, &mut guard)
}

/// `.opml`：文字在 `text` 属性，部分导出用 `title`；`_note` 不取。
/// 顶层多个 outline 时取第一个（与 xmind 多画布只取第一个同一原则）。
fn opml_node(el: &XEl, depth: usize, guard: &mut usize) -> Result<RawNode> {
    *guard += 1;
    if *guard > MAX_PARSE_NODES {
        return Err(Error::Invalid(TOO_MANY));
    }
    let text = el
        .attr("text")
        .or_else(|| el.attr("title"))
        .map(clean)
        .unwrap_or_default();
    let mut node = RawNode { text, children: Vec::new() };
    if depth >= MAX_SOURCE_DEPTH {
        return Ok(node);
    }
    for child in el.children.iter().filter(|child| child.name == "outline") {
        node.children.push(opml_node(child, depth + 1, guard)?);
    }
    Ok(node)
}

// ───────────────────────────── 轻量 XML 读取 ─────────────────────────────

/// 一个只保留「名字 + 属性 + 直接文本 + 子元素」的极简元素。
///
/// 三个 XML 格式（mm / opml / 旧版 xmind）共用它，事件流只写一遍。
#[derive(Debug, Default)]
struct XEl {
    name: String,
    attrs: Vec<(String, String)>,
    children: Vec<XEl>,
    /// 只累积**直接**文本（不会把子元素的文字吸上来）
    text: String,
}

impl XEl {
    /// 属性名与名字一起小写存储，查询时大小写不敏感（TEXT / text 都能认）
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }
}

/// 把 XML 文本读成一棵 XEl。全程迭代（显式栈），不会因深嵌套爆栈。
fn build_xml(xml: &str) -> Result<XEl> {
    let mut reader = Reader::from_str(xml);
    // 手改过的 .mm / .opml 里常见裸 `&`（没写成 &amp;）。这里放行，
    // 否则整份文件会因为一个字符被判成「损坏」，用户拿不回任何东西。
    reader.config_mut().allow_dangling_amp = true;
    let mut stack: Vec<XEl> = Vec::new();
    let mut root: Option<XEl> = None;
    let mut elements = 0usize;
    // > 0 表示已到结构守卫深度，这一层之下的事件只做括号配对，不进树
    let mut skipped = 0usize;

    loop {
        let event = reader.read_event().map_err(|_| Error::Invalid(INVALID))?;
        match event {
            Event::Start(start) => {
                elements += 1;
                if elements > MAX_ELEMENTS {
                    return Err(Error::Invalid(TOO_MANY));
                }
                if skipped > 0 {
                    skipped += 1;
                } else if stack.len() >= MAX_SOURCE_DEPTH {
                    skipped = 1;
                } else {
                    stack.push(element_of(&start));
                }
            }
            Event::Empty(start) => {
                elements += 1;
                if elements > MAX_ELEMENTS {
                    return Err(Error::Invalid(TOO_MANY));
                }
                if skipped == 0 {
                    attach(&mut stack, &mut root, element_of(&start));
                }
            }
            Event::End(_) => {
                if skipped > 0 {
                    skipped -= 1;
                } else if let Some(done) = stack.pop() {
                    attach(&mut stack, &mut root, done);
                }
            }
            Event::Text(text) => {
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&text.xml10_content());
                }
            }
            Event::CData(data) => {
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&data.into_inner());
                }
            }
            // 引用（&amp; / &#x4e00;）是独立事件，必须自己还原
            Event::GeneralRef(reference) => {
                if let Some(top) = stack.last_mut() {
                    push_reference(&mut top.text, &reference);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }

    root.ok_or(Error::Invalid(INVALID))
}

fn element_of(start: &BytesStart<'_>) -> XEl {
    let name = start.local_name().as_ref().to_ascii_lowercase();
    let mut attrs = Vec::new();
    for attr in start.attributes() {
        let Ok(attr) = attr else { continue };
        let key = attr.key.local_name().as_ref().to_ascii_lowercase();
        // 命名空间声明对解析没有意义，丢掉省内存
        if key == "xmlns" || key.starts_with("xmlns:") {
            continue;
        }
        let value = attr
            .normalized_value(XmlVersion::Implicit1_0)
            .map(|value| value.into_owned())
            .unwrap_or_else(|_| attr.value.to_string());
        attrs.push((key, value));
    }
    XEl { name, attrs, children: Vec::new(), text: String::new() }
}

fn attach(stack: &mut Vec<XEl>, root: &mut Option<XEl>, element: XEl) {
    match stack.last_mut() {
        Some(parent) => parent.children.push(element),
        None => {
            // 根元素之后的第二个同级元素属于坏文档，忽略
            if root.is_none() {
                *root = Some(element);
            }
        }
    }
}

fn push_reference(out: &mut String, reference: &quick_xml::events::BytesRef<'_>) {
    if let Ok(Some(ch)) = reference.resolve_char_ref() {
        out.push(ch);
        return;
    }
    let name: &str = reference;
    match resolve_predefined_entity(name) {
        Some(value) => out.push_str(value),
        // 未知实体：原样保留，宁可留 &foo; 也不要吞掉正文
        None => {
            out.push('&');
            out.push_str(name);
            out.push(';');
        }
    }
}

// ───────────────────────────── 杂项 ─────────────────────────────

/// 取路径最后一段（zip 条目可能带目录前缀）
fn base_name(name: &str) -> &str {
    name.rsplit(['/', '\\']).next().unwrap_or(name)
}

/// 判断文本里是否存在**未转义的 `&`**（即不构成合法实体引用的裸 `&`）。
///
/// 只用于给前端一个「我们放行了宽松解析」的信号（`Parsed.lenient_xml`），
/// 不参与解析决策 —— 解析侧由 `reader.config_mut().allow_dangling_amp = true` 放行。
///
/// 判据：`&` 之后不是 `#数字;` / `#x十六进制;` / `预定义实体;` 且在同一段内找不到 `;`
/// （或 `;` 之前出现了不该出现的字符），就算违规。
fn has_dangling_amp(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0usize;
    while let Some(found) = text[index..].find('&') {
        let at = index + found;
        // 只看 `;` 之前的一小段，避免长文本反复扫描
        let tail = &text[at + 1..];
        let end = match tail.find(';') {
            // 超过 32 字符还没 `;`，一定是裸 `&`（合法实体名远比这短）
            Some(pos) if pos <= 32 => pos,
            _ => return true,
        };
        let entity = &tail[..end];
        if !is_entity_text(entity) {
            return true;
        }
        // 跳过这个实体，继续找下一个 `&`（按字节推进，位置一定落在字符边界上）
        index = at + 1 + end + 1;
        if index >= bytes.len() {
            return false;
        }
    }
    false
}

/// `&` 与 `;` 之间的内容是否是合法实体名或字符引用
fn is_entity_text(entity: &str) -> bool {
    if entity.is_empty() {
        return false;
    }
    // 字符引用：#123 或 #x1F600
    if let Some(rest) = entity.strip_prefix('#') {
        let digits = rest.strip_prefix(['x', 'X']).unwrap_or(rest);
        return !digits.is_empty() && digits.chars().all(|c| c.is_ascii_hexdigit());
    }
    // 预定义实体 + 允许任意字母数字名（自定义实体由 resolve_predefined_entity 处理）
    entity.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ':')
}

/// 读一个压缩包条目，解压后超过上限即拒绝（防 zip 炸弹）
fn read_entry(archive: &mut ZipArchive<Cursor<&[u8]>>, name: &str) -> Result<Vec<u8>> {
    let file = archive.by_name(name).map_err(|_| Error::Invalid(INVALID))?;
    let mut raw = Vec::new();
    file.take(ENTRY_LIMIT + 1).read_to_end(&mut raw).map_err(|_| Error::Invalid(INVALID))?;
    if raw.len() as u64 > ENTRY_LIMIT {
        return Err(Error::Invalid(TOO_BIG));
    }
    Ok(raw)
}

/// 无 BOM 的 UTF-16 嗅探。
///
/// 一些 Windows 上的脑图工具（MindManager、部分幕布导出）存 UTF-16 却不写 BOM，
/// 而 GB18030 是「任意字节都能解」的超集编码——直接兜底会把整棵树的节点文字解成乱码，
/// 而且不报错（用户只会看到满屏方块，无从判断是我们读错了还是他的文件坏了）。
/// 判据：文本里不该出现 0x00，出现了就是双字节编码；0x00 落在奇数位是 LE，偶数位是 BE。
/// 只抽前 1 KB（XML 声明与根标签必然是 ASCII，足够判）。
fn sniff_utf16(bytes: &[u8]) -> Option<&'static encoding_rs::Encoding> {
    let sample = &bytes[..bytes.len().min(1024)];
    if sample.len() < 16 {
        return None;
    }
    let (mut even, mut odd) = (0usize, 0usize);
    for (i, b) in sample.iter().enumerate() {
        if *b == 0 {
            if i % 2 == 0 {
                even += 1;
            } else {
                odd += 1;
            }
        }
    }
    // 0x00 不足 5%：不是 UTF-16（GB18030 / UTF-8 文本里一个都不会有）
    if (even + odd) * 20 < sample.len() {
        return None;
    }
    if odd >= even * 2 {
        Some(encoding_rs::UTF_16LE)
    } else if even >= odd * 2 {
        Some(encoding_rs::UTF_16BE)
    } else {
        None
    }
}

/// 按 BOM / 无 BOM UTF-16 / UTF-8 / GB18030 猜编码解码
/// （与文稿导入同一套判断，独立实现避免互相牵连）
fn decode(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return encoding_rs::UTF_16LE.decode(rest).0.into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return encoding_rs::UTF_16BE.decode(rest).0.into_owned();
    }
    if let Some(encoding) = sniff_utf16(bytes) {
        return encoding.decode(bytes).0.into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => encoding_rs::GB18030.decode(bytes).0.into_owned(),
    }
}

/// 节点文字统一收敛：去首尾空白
fn clean(text: &str) -> String {
    text.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const XMIND_NEW: &[u8] = include_bytes!("../../tests/fixtures/mindmap/basic-new.xmind");
    const XMIND_OLD: &[u8] = include_bytes!("../../tests/fixtures/mindmap/basic-old.xmind");
    const XMIND_CN: &[u8] = include_bytes!("../../tests/fixtures/mindmap/中文样本.xmind");
    const FREEMIND: &str = include_str!("../../tests/fixtures/mindmap/basic.mm");
    const OPML: &str = include_str!("../../tests/fixtures/mindmap/basic.opml");

    /// 前序（先根再依次子树）遍历出来的文字序列
    fn preorder(root: &RawNode) -> Vec<String> {
        let mut out = Vec::new();
        let mut stack: Vec<&RawNode> = vec![root];
        while let Some(node) = stack.pop() {
            out.push(node.text.clone());
            for child in node.children.iter().rev() {
                stack.push(child);
            }
        }
        out
    }

    fn temp_path(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("tw-mindmap-{}", crate::store::new_id()));
        fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    #[test]
    fn xmind_new_format_matches_expected() {
        let parsed = parse_xmind(XMIND_NEW).unwrap();
        assert_eq!(parsed.format, "xmind");
        assert_eq!(
            preorder(&parsed.root),
            vec![
                "雾港",
                "第一卷 潮汐",
                "第一章 起雾",
                "第二章 灯塔守夜人",
                "第二卷 深水",
                "第三章 沉船的钟声",
            ]
        );
        assert_eq!(parsed.nodes, 6);
        assert_eq!(parsed.max_depth, 3);
        assert_eq!(parsed.truncated_depth, 0);
        assert_eq!(parsed.multi_canvas, 2);
        assert_eq!(parsed.layout_hint, Some("logicalStructure"));
        // detached（自由主题）不进树
        assert!(!preorder(&parsed.root).iter().any(|text| text == "自由主题·不导入"));
    }

    #[test]
    fn xmind_old_format_matches_expected() {
        let parsed = parse_xmind(XMIND_OLD).unwrap();
        assert_eq!(parsed.format, "xmind");
        assert_eq!(
            preorder(&parsed.root),
            vec!["旧版脑图", "第一幕 雨夜", "场景一 门廊", "雨声 & 钟声", ""]
        );
        assert_eq!(parsed.nodes, 5);
        assert_eq!(parsed.max_depth, 4);
        assert_eq!(parsed.multi_canvas, 2);
        // 备注 <notes> 不导入
        assert!(!preorder(&parsed.root).iter().any(|text| text.contains("备注")));
    }

    #[test]
    fn freemind_keeps_empty_text_nodes() {
        let mut root = parse_freemind(FREEMIND).unwrap();
        let mut stats = Stats::default();
        normalize(&mut root, 0, &mut stats);
        assert_eq!(
            preorder(&root),
            vec!["项目骨架", "第一层 A", "第二层 A1", "第三层 A1a", "", "第二层 A2", "第一层 B", "第二层 B1", ""]
        );
        assert_eq!(stats.nodes, 9);
        assert_eq!(stats.max_depth, 4);
        assert_eq!(stats.truncated_depth, 0);
    }

    #[test]
    fn opml_accepts_text_and_title() {
        let mut root = parse_opml(OPML).unwrap();
        let mut stats = Stats::default();
        normalize(&mut root, 0, &mut stats);
        assert_eq!(
            preorder(&root),
            vec!["总纲", "卷一", "第一章 出发点", "第二章 用 title 属性", "卷二", ""]
        );
        assert_eq!(stats.nodes, 6);
        assert_eq!(stats.max_depth, 3);
        // _note 不导入
        assert!(!preorder(&root).iter().any(|text| text.contains("不导入的备注")));
    }

    #[test]
    fn sniffing_ignores_extension() {
        // FreeMind 内容改名成 .xmind 仍然按内容识别为 freemind
        let path = temp_path("renamed.xmind");
        fs::write(&path, FREEMIND.as_bytes()).unwrap();
        let parsed = parse_file(&path).unwrap();
        assert_eq!(parsed.format, "freemind");
        assert_eq!(parsed.root.text, "项目骨架");

        // OPML 内容改名成 .mm 仍然识别为 opml
        let path = temp_path("renamed.mm");
        fs::write(&path, OPML.as_bytes()).unwrap();
        assert_eq!(parse_file(&path).unwrap().format, "opml");
    }

    #[test]
    fn plain_text_named_opml_is_rejected() {
        let path = temp_path("notes.opml");
        fs::write(&path, "这不是 XML，只是一段纯文本").unwrap();
        let error = parse_file(&path).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message.contains("无法解析")), "{error}");
    }

    #[test]
    fn unknown_xml_root_is_rejected() {
        let path = temp_path("other.opml");
        fs::write(&path, r#"<?xml version="1.0"?><html><body><p>x</p></body></html>"#).unwrap();
        let error = parse_file(&path).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message.contains("无法解析")), "{error}");
    }

    #[test]
    fn truncated_xmind_is_rejected() {
        let path = temp_path("broken.xmind");
        let cut = XMIND_NEW.len() / 2;
        fs::write(&path, &XMIND_NEW[..cut]).unwrap();
        let error = parse_file(&path).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message.contains("无法解析")), "{error}");
    }

    #[test]
    fn empty_file_message() {
        let path = temp_path("empty.opml");
        fs::write(&path, b"").unwrap();
        let error = parse_file(&path).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message == "这个文件是空文件"), "{error}");
    }

    #[test]
    fn oversize_file_is_rejected() {
        let path = temp_path("huge.xmind");
        let file = fs::File::create(&path).unwrap();
        // 稀疏文件：metadata 报 64 MB + 1，但不真的写 64 MB 数据
        file.set_len(FILE_LIMIT + 1).unwrap();
        let error = parse_file(&path).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message == TOO_BIG), "{error}");
    }

    #[test]
    fn missing_file_reports_not_found() {
        let path = std::env::temp_dir().join("tw-mindmap-does-not-exist-170.xmind");
        let error = parse_file(&path).unwrap_err();
        assert!(matches!(error, Error::Missing(message) if message == "要导入的脑图文件"), "{error}");
    }

    #[test]
    fn depth_is_truncated() {
        // 70 层链：MAX_PARSE_DEPTH = 64，第 64 层以下的子树被整段截掉（共 7 个节点）
        let mut xml = String::from("<map><node TEXT=\"第1层\">");
        for level in 2..=70 {
            xml.push_str(&format!("<node TEXT=\"第{level}层\">"));
        }
        xml.push_str("<node TEXT=\"尾巴\"/>");
        for _ in 2..=70 {
            xml.push_str("</node>");
        }
        xml.push_str("</node></map>");

        let mut root = parse_freemind(&xml).unwrap();
        let mut stats = Stats::default();
        normalize(&mut root, 0, &mut stats);
        assert_eq!(stats.max_depth, MAX_PARSE_DEPTH);
        assert_eq!(stats.nodes, MAX_PARSE_DEPTH);
        // 71 个节点里保留 64 个，丢弃 7 个
        assert_eq!(stats.truncated_depth, 71 - MAX_PARSE_DEPTH);
    }

    #[test]
    fn node_limit_is_enforced() {
        // 20001 个平级节点：第 20001 个触发 MAX_PARSE_NODES
        let children: Vec<serde_json::Value> = (0..MAX_PARSE_NODES)
            .map(|index| serde_json::json!({ "title": format!("节点{index}") }))
            .collect();
        let doc = serde_json::json!([{
            "rootTopic": {
                "title": "根",
                "children": { "attached": children },
            }
        }]);
        let error = parse_xmind(&zip_of("content.json", doc.to_string().as_bytes())).unwrap_err();
        assert!(matches!(error, Error::Invalid(message) if message == TOO_MANY), "{error}");
    }

    #[test]
    fn long_texts_are_counted() {
        let root = RawNode {
            text: "一二三四五六七八九十一二三四五六七八九十一".into(), // 21 字
            children: vec![
                RawNode { text: "短".into(), children: vec![] },
                RawNode { text: "一二三四五六七八九十一二三四五六七八九十一".into(), children: vec![] },
            ],
        };
        assert_eq!(count_long_texts(&root, 20), 2);
    }

    /// 计数口径必须是 UTF-16 code unit（与前端 plain.length 一致），
    /// 否则一个 20 个 emoji 的节点会被前端截断、而后端报「未超长」。
    #[test]
    fn long_texts_use_utf16_units() {
        // 10 个 emoji = 20 个 code unit，正好不超；11 个 = 22，超
        let ten = "😀".repeat(10);
        let eleven = "😀".repeat(11);
        let root = RawNode {
            text: ten.clone(),
            children: vec![RawNode { text: eleven.clone(), children: vec![] }],
        };
        assert_eq!(count_long_texts(&root, 20), 1);
        // chars().count() 会把它数成 11 与 12，两种口径在这里会打架
        assert_eq!(eleven.chars().count(), 11);
        assert_eq!(eleven.encode_utf16().count(), 22);
    }

    /// 前端拿到的 JSON 形状必须与契约一致（字段名、嵌套、可选值的 null）
    #[test]
    fn raw_node_serializes_to_contract_shape() {
        let node = RawNode {
            text: "根".into(),
            children: vec![RawNode { text: "子".into(), children: vec![] }],
        };
        let value = serde_json::to_value(&node).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "text": "根", "children": [{ "text": "子", "children": [] }] })
        );
    }

    /// 路由挂在 /projects 前缀之前：不剥前缀也能命中，且返回契约里的字段名
    #[test]
    fn service_route_returns_contract_json() {
        let dir = temp_path("route").parent().unwrap().to_path_buf();
        let service = crate::service::Service::new(dir.join("projects"), dir.join("config")).unwrap();

        let path = dir.join("book.xmind");
        fs::write(&path, XMIND_NEW).unwrap();

        let value = service
            .request("POST", "/mindmap/parse", &serde_json::json!({ "path": path.to_string_lossy() }))
            .unwrap();
        assert_eq!(value["format"], "xmind");
        assert_eq!(value["root"]["text"], "雾港");
        assert_eq!(value["stats"]["nodes"], 6);
        assert_eq!(value["stats"]["maxDepth"], 3);
        assert_eq!(value["stats"]["truncatedDepth"], 0);
        assert_eq!(value["stats"]["textsOver20"], 0);
        assert_eq!(value["stats"]["multiCanvas"], 2);
        assert_eq!(value["layoutHint"], "logicalStructure");

        // 缺 path / 空 path 都按「请选择文件」拒绝（ServiceError 只有 Debug，字段是私有的）
        let error = service.request("POST", "/mindmap/parse", &serde_json::json!({})).unwrap_err();
        let shown = format!("{error:?}");
        assert!(shown.contains("请选择文件") && shown.contains("invalid"), "{shown}");
    }

    /// 手改过的 .mm 里裸 `&` 不能把整份文件判成损坏
    #[test]
    fn dangling_ampersand_is_tolerated() {
        let xml = r#"<map><node TEXT="雨声 & 钟声"><node TEXT="A &amp; B"/></node></map>"#;
        let root = parse_freemind(xml).unwrap();
        assert_eq!(root.text, "雨声 & 钟声");
        assert_eq!(root.children[0].text, "A & B");
    }

    /// 放行裸 `&` 必须是**可见的**，不能静默（lead 裁决）：
    /// 用户下次用别的工具打开这文件发现报错，才不会怀疑我们改坏了他的文件。
    #[test]
    fn lenient_xml_is_reported_to_frontend() {
        // 含裸 & 的文件：lenient_xml = true
        let lenient = temp_path("lenient.mm");
        fs::write(&lenient, r#"<map><node TEXT="雨声 & 钟声"/></map>"#.as_bytes()).unwrap();
        assert!(parse_file(&lenient).unwrap().lenient_xml, "裸 & 应报 lenient_xml=true");

        // 全部合法转义：lenient_xml = false，不该误报
        let strict = temp_path("strict.mm");
        fs::write(&strict, r#"<map><node TEXT="雨声 &amp; 钟声 &#x949f;"/></map>"#.as_bytes()).unwrap();
        assert!(!parse_file(&strict).unwrap().lenient_xml, "合法转义不应报 lenient_xml");

        // 四份 fixture 都不含裸 &，全部应为 false（防止误报）
        for (name, bytes) in [("new", XMIND_NEW), ("old", XMIND_OLD), ("cn", XMIND_CN)] {
            assert!(!parse_xmind(bytes).unwrap().lenient_xml, "{name} 不应报 lenient_xml");
        }
        assert!(!parse_file_from_str_for_test(FREEMIND).lenient_xml, "basic.mm 不应报 lenient_xml");
        assert!(!parse_file_from_str_for_test(OPML).lenient_xml, "basic.opml 不应报 lenient_xml");
    }

    /// 中文文件名 + 中文 zip 条目名 + 中文节点名，全部不能乱码
    /// （Windows 上 zip 条目名的 GBK / UTF-8 flag 之争是个老坑）
    #[test]
    fn chinese_names_survive_the_round_trip() {
        // 1) 中文文件名的路径本身
        let path = temp_path("中文样本.xmind");
        fs::write(&path, XMIND_CN).unwrap();
        let parsed = parse_file(&path).unwrap();
        assert_eq!(parsed.format, "xmind");
        // 2) 节点文字（中文 + 全角标点 + 分隔符）
        assert_eq!(
            preorder(&parsed.root),
            vec![
                "雾都孤儿·重新开始",
                "第一卷 潮汐与灯塔",
                "第一章 起雾的清晨",
                "第二章 「引号」与…省略号",
                "第二卷 沉船、钟声与回声",
                "第三章 雨声 & 钟声",
                "第四章 全角符号：《书名》〈篇名〉",
            ]
        );
        assert_eq!(parsed.nodes, 7);
        assert_eq!(parsed.max_depth, 3);
    }

    /// `has_dangling_amp` 的判定边界（供 lenient_xml 用，别把合法实体误判成裸 &）
    #[test]
    fn dangling_amp_detection_edges() {
        assert!(!has_dangling_amp("没有与号"));
        assert!(!has_dangling_amp("A &amp; B"));
        assert!(!has_dangling_amp("A &lt;B&gt;"));
        assert!(!has_dangling_amp("&#x949f; &#38047; &#X4E00;"));
        assert!(has_dangling_amp("雨声 & 钟声"));
        assert!(has_dangling_amp("A &"));
        assert!(has_dangling_amp("A &unknown_without_semicolon"));
        assert!(has_dangling_amp(r#"<node TEXT="a & b"/>"#));
        // 成对的合法实体不应被判成裸 &
        assert!(!has_dangling_amp("&amp;&lt;&gt;&quot;&apos;"));
    }

    /// 真 zip 炸弹：1 MB 压缩 → ~100 MB 解压。
    /// 必须在**解压过程中**被 ENTRY_LIMIT 截断，而不是先吃满内存再报错。
    #[test]
    fn zip_bomb_is_stopped_during_decompression() {
        // 高度可压缩的载荷：100 MB 的 0 字节，deflate 后约 100 KB
        let bomb_body = vec![0u8; 100 * 1024 * 1024];
        let archive = zip_of("content.json", &bomb_body);
        // 压缩后体积必须远小于解压后，否则这个测试本身就没意义
        assert!(archive.len() < 2 * 1024 * 1024, "炸弹包压缩后应远小于 100 MB，实际 {}", archive.len());

        let error = parse_xmind(&archive).unwrap_err();
        // 必须是被 ENTRY_LIMIT 拦下（TOO_BIG），不是 JSON 解析失败
        assert!(
            matches!(error, Error::Invalid(message) if message == TOO_BIG),
            "应在解压过程中被 64 MB 上限截断，实际：{error}"
        );
    }

    /// 测试辅助：把内存里的 XML 文本当文件解析（不落盘）
    fn parse_file_from_str_for_test(text: &str) -> Parsed {
        let path = temp_path("inline.xml");
        fs::write(&path, text.as_bytes()).unwrap();
        parse_file(&path).unwrap()
    }

    /// IPC 错误的**线上形状**必须与前端 `errText`（`src/errors.ts`）的解析假设一致。
    ///
    /// 这是 `[object Object]` 排查的 Rust 半：`ServiceError` 经 serde 序列化后，
    /// 前端拿到的是 `{ code, message }` 裸对象（Tauri `scripts/core.js:83-89`
    /// 直接 `reject(e)`，不包 Error 实例）。`errText` 取 `.message + （code）`，
    /// 因此用户 toast 显示的是那句中文，不是 `[object Object]`。
    /// CDP 里看到 `[object Object]` 是因为用了 `String(err)`，绕过了 `errText`。
    #[test]
    fn service_error_serializes_to_code_and_message() {
        let service = crate::service::Service::new(
            std::env::temp_dir().join(format!("tw-mm-proj-{}", crate::store::new_id())),
            std::env::temp_dir().join(format!("tw-mm-cfg-{}", crate::store::new_id())),
        )
        .unwrap();

        // 走真实路由触发 INVALID（空文件 → "这个文件是空文件"）
        let empty = temp_path("empty-for-error.opml");
        fs::write(&empty, b"").unwrap();
        let error = service
            .request("POST", "/mindmap/parse", &serde_json::json!({ "path": empty.to_string_lossy() }))
            .unwrap_err();

        let wire = serde_json::to_value(&error).unwrap();
        // 前端 errText 依赖这两个键
        assert_eq!(wire["code"], "invalid", "错误码必须是 invalid，实际 {wire}");
        // 注意：Error::Invalid 的 thiserror 模板是 `"输入无效：{0}"`（store.rs:44），
        // 所以用户看到的是带前缀的完整句子，这正是 `errText` 要显示的内容。
        assert_eq!(wire["message"], "输入无效：这个文件是空文件", "错误文案必须原样送达，实际 {wire}");
        assert!(
            wire["message"].as_str().is_some_and(|text| text.contains("这个文件是空文件")),
            "核心文案不能被吞掉，实际 {wire}"
        );
        // 不能是 null / 数组 / 嵌套结构，否则 errText 取不到 .message
        assert!(wire.as_object().is_some_and(|object| object.len() == 2), "线上形状应为 {{code,message}}，实际 {wire}");
    }

    /// 现场打一个只含单条目的 zip（测试用，不落盘成 fixture）
    fn zip_of(name: &str, body: &[u8]) -> Vec<u8> {
        zip_of_entries(&[(name, body)])
    }

    /// 现场打一个多条目 zip（顺序即写入顺序，用于验证「先认根目录那一个」）
    fn zip_of_entries(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write;
        let mut buffer = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut buffer);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            for (name, body) in entries {
                writer.start_file(*name, options).unwrap();
                writer.write_all(body).unwrap();
            }
            writer.finish().unwrap();
        }
        buffer.into_inner()
    }

    // ───────────── 编码与条目选择（1.8.0 补：无 BOM UTF-16 / 缩略图同名条目） ─────────────

    fn utf16_bytes(text: &str, little_endian: bool) -> Vec<u8> {
        let mut out = Vec::new();
        for unit in text.encode_utf16() {
            if little_endian {
                out.extend_from_slice(&unit.to_le_bytes());
            } else {
                out.extend_from_slice(&unit.to_be_bytes());
            }
        }
        out
    }

    /// 无 BOM 的 UTF-16 不能掉进 GB18030 兜底：那会把整棵树的文字解成乱码，而且不报错。
    #[test]
    fn utf16_without_bom_is_decoded() {
        let text = "<?xml version=\"1.0\" encoding=\"UTF-16\"?><map><node TEXT=\"雾港\"/></map>";
        assert_eq!(decode(&utf16_bytes(text, true)), text);
        assert_eq!(decode(&utf16_bytes(text, false)), text);
        // 真正的 UTF-16 脑图文件要能被完整解析，不只是 decode 对
        let le = utf16_bytes(
            "<?xml version=\"1.0\"?><map version=\"1.0\"><node TEXT=\"雾港\"><node TEXT=\"第一卷\"/></node></map>",
            true,
        );
        let path = temp_path("utf16-no-bom.mm");
        fs::write(&path, &le).unwrap();
        let parsed = parse_file(&path).unwrap();
        assert_eq!(parsed.format, "freemind");
        assert_eq!(preorder(&parsed.root), vec!["雾港", "第一卷"]);
    }

    /// 加了嗅探之后，GB18030 与 UTF-8 的老路子必须一模一样
    #[test]
    fn legacy_encodings_still_decode() {
        let gb = encoding_rs::GB18030.encode("雾港的灯").0.into_owned();
        assert_eq!(decode(&gb), "雾港的灯");
        assert_eq!(decode("雾港的灯".as_bytes()), "雾港的灯");
        // 带 BOM 的 UTF-16 仍走 BOM 分支（BOM 不留在正文里）
        let mut bom = vec![0xFF, 0xFE];
        bom.extend_from_slice(&utf16_bytes("雾港", true));
        assert_eq!(decode(&bom), "雾港");
    }

    /// 包内 Thumbnails/content.json 排在前面时，不许抢走真正的根 content.json
    #[test]
    fn thumbnail_entry_does_not_shadow_the_real_content() {
        let zip = zip_of_entries(&[
            ("Thumbnails/thumbnail.png", b"not-a-png"),
            ("Thumbnails/content.json", b"{\"broken\": true}"),
            ("content.json", r#"[{"rootTopic":{"title":"雾港"}}]"#.as_bytes()),
        ]);
        let parsed = parse_xmind(&zip).unwrap();
        assert_eq!(parsed.format, "xmind");
        assert_eq!(preorder(&parsed.root), vec!["雾港"]);
    }
}