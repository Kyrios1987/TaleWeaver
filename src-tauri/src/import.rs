// 外部文稿导入：把已经写好的稿子（txt / md / docx）读进 TaleWeaver。
//
// 拆章规则（用户 2026-12-07 定）：按章节标题行自动拆——行首形如「第X章 / 第X回 / 第X节 /
// 第一章 / Chapter N」的短行视为章节标题；一个都没命中时整篇当一章。
// 去向两个：新建作品（书名默认取文件名）、追加到现有作品（可指定卷 / 集）。
//
// 导入只写正文段落，写作辅助标记（高亮 / 伏笔 / 角色等）一律不带入。

use std::{
    fs,
    io::Read,
    path::Path,
};

use serde_json::{Value, json};
use zip::ZipArchive;

use crate::store::{self, Error, Project, ProjectType, Result, new_id};

/// 一章：标题 + 正文段落（空行已去掉）
pub struct Chapter {
    pub title: String,
    pub paragraphs: Vec<String>,
}

/// 文稿体积上限
const TEXT_LIMIT: u64 = 64 * 1024 * 1024;

fn is_cn_digit(c: char) -> bool {
    matches!(c, '零' | '〇' | '一' | '二' | '三' | '四' | '五' | '六' | '七' | '八' | '九' | '十' | '百' | '千' | '万' | '两')
}

fn is_number_char(c: char) -> bool {
    is_cn_digit(c) || c.is_ascii_digit()
}

/// 章节单位字
const UNITS: [char; 12] = ['章', '回', '节', '幕', '场', '集', '镜', '篇', '卷', '折', '出', '话'];

/// 单位字之后允许的分隔符（标题常写成「第一章 起点」「第一章：起点」）
fn is_separator(c: char) -> bool {
    c.is_whitespace() || matches!(c, '：' | ':' | '-' | '—' | '·' | '|' | '｜' | '《' | '》' | '「' | '」' | '“' | '”' | '"' | '、' | '，' | '.' | '．')
}

/// 去掉 markdown 标题符号与首尾空白
fn strip_decoration(line: &str) -> &str {
    line.trim_start_matches(|c: char| c == '#' || c.is_whitespace())
}

/// 这一行是不是章节标题
///
/// 判据（宁可漏判也不误判正文）：
/// 1. 整行要短（≤ 40 字），且不含句末标点（。？！；…）——正文句几乎必有；
/// 2. 行首是「第 + 数字 + 章/回/节/幕/场/集/镜/篇/卷」或英文 Chapter/Part + 数字；
/// 3. 单位字（或数字）之后：行尾、分隔符 → 是标题；紧跟汉字（无空白）→ 只有整行很短（≤ 15 字）
///    才当标题，这样「第三章的事以后再说吧」这类正文短句不会误判。
pub fn is_chapter_heading(line: &str) -> bool {
    let trimmed = line.trim();
    let length = trimmed.chars().count();
    if trimmed.is_empty() || length > 40 { return false; }
    if trimmed.contains(['。', '？', '！', '；', '…']) { return false; }
    let text = strip_decoration(trimmed);
    if text.is_empty() { return false; }
    let short = length <= 15;

    // 第X章 / 第X回 / 第X节 / 第一章 …（X 可为中文数字或阿拉伯数字）
    if let Some(rest) = text.strip_prefix('第') {
        let digits: String = rest.chars().take_while(|c| is_number_char(*c) || *c == ' ').collect();
        if !digits.trim().is_empty() {
            let after = rest[digits.len()..].trim_start();
            if let Some(unit) = after.chars().next().filter(|c| UNITS.contains(c)) {
                let raw = &after[unit.len_utf8()..];
                let spaced = raw.chars().next().is_some_and(char::is_whitespace);
                return match raw.trim_start().chars().next() {
                    None => true,
                    Some(c) if is_separator(c) => true,
                    Some(_) => spaced || short,
                };
            }
        }
    }

    // Chapter 12 / Part 3
    let lower = text.to_ascii_lowercase();
    for word in ["chapter", "part"] {
        if let Some(rest) = lower.strip_prefix(word) {
            let rest = rest.trim_start();
            let number: String = rest.chars().take_while(char::is_ascii_digit).collect();
            if number.is_empty() { continue; }
            let raw = &rest[number.len()..];
            let spaced = raw.chars().next().is_some_and(char::is_whitespace);
            return match raw.trim_start().chars().next() {
                None => true,
                Some(c) if is_separator(c) || c.is_ascii_punctuation() => true,
                Some(_) => spaced || short,
            };
        }
    }
    false
}

/// 标题行 → 章节名（去掉 markdown 的 # 与首尾空白）
fn heading_title(line: &str) -> String {
    strip_decoration(line.trim()).trim().to_owned()
}

/// 按章节标题行拆章。第一个标题之前的内容（若有）单独成「序言」；
/// 一个标题都没命中时整篇当一章，标题用 fallback_title。
pub fn split_chapters(lines: &[String], fallback_title: &str) -> Vec<Chapter> {
    let mut chapters: Vec<Chapter> = Vec::new();
    let mut preface: Vec<String> = Vec::new();
    let mut current: Option<Chapter> = None;

    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() { continue; }
        if is_chapter_heading(trimmed) {
            if let Some(done) = current.take() {
                chapters.push(done);
            } else if !preface.is_empty() {
                chapters.push(Chapter { title: "序言".into(), paragraphs: std::mem::take(&mut preface) });
            }
            current = Some(Chapter { title: heading_title(trimmed), paragraphs: Vec::new() });
        } else if let Some(chapter) = current.as_mut() {
            chapter.paragraphs.push(trimmed.to_owned());
        } else {
            preface.push(trimmed.to_owned());
        }
    }
    if let Some(done) = current.take() { chapters.push(done); }
    if chapters.is_empty() {
        chapters.push(Chapter { title: fallback_title.to_owned(), paragraphs: preface });
    }
    chapters
}

/// 按 BOM / UTF-8 / GB18030 猜编码解码（中文 Windows 记事本常见 GBK）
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
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => encoding_rs::GB18030.decode(bytes).0.into_owned(),
    }
}

fn read_lines(text: &str) -> Vec<String> {
    text.split('\n').map(|line| line.trim_end_matches('\r').to_owned()).collect()
}

fn unescape(text: &str) -> String {
    if !text.contains('&') { return text.to_owned(); }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        let Some(end) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        let entity = &tail[1..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X"))
                .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                .or_else(|| entity.strip_prefix('#').and_then(|dec| dec.parse::<u32>().ok()))
                .and_then(char::from_u32),
        };
        match decoded {
            Some(c) => out.push(c),
            None => {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    out
}

/// 删掉 <name …>…</name> 整块（用于剔除修订删除内容与域代码）
fn remove_blocks(xml: &str, name: &str) -> String {
    let open = format!("<{name}");
    let close = format!("</{name}>");
    let mut out = String::new();
    let mut rest = xml;
    while let Some(start) = rest.find(&open) {
        let after = &rest[start + open.len()..];
        if !(after.starts_with('>') || after.starts_with(' ') || after.starts_with('/')) {
            out.push_str(&rest[..start + open.len()]);
            rest = after;
            continue;
        }
        out.push_str(&rest[..start]);
        match rest[start..].find(&close) {
            Some(end) => rest = &rest[start + end + close.len()..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

/// 一段 <w:p> 的文本：<w:t> 取字，<w:br>/<w:cr> 记换行，<w:tab> 记制表符
fn paragraph_text(body: &str) -> String {
    let cleaned = remove_blocks(&remove_blocks(body, "w:del"), "w:instrText");
    let mut out = String::new();
    let mut rest = cleaned.as_str();
    while let Some(at) = rest.find('<') {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        let Some(close) = tail.find('>') else { break };
        let tag = &tail[1..close];
        rest = &tail[close + 1..];
        if tag == "w:br" || tag == "w:br/" || tag.starts_with("w:br ") || tag == "w:cr" || tag == "w:cr/" {
            out.push('\n');
        } else if tag == "w:tab" || tag == "w:tab/" {
            out.push('\t');
        }
    }
    out.push_str(rest);
    unescape(&out)
}

/// 从 document.xml 提取段落文本（<w:p> 为一段）
fn extract_paragraphs(xml: &str) -> Vec<String> {
    let mut paragraphs = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<w:p") {
        let after = &rest[start + 4..];
        // 只认 <w:p> / <w:p …> / <w:p/>，跳过 <w:pPr> 之类
        if !(after.starts_with('>') || after.starts_with(' ') || after.starts_with('/')) {
            rest = after;
            continue;
        }
        let Some(open_end) = rest[start..].find('>') else { break };
        if rest[start..start + open_end].ends_with('/') {
            // <w:p/> 空段落
            rest = &rest[start + open_end + 1..];
            continue;
        }
        let Some(end) = rest[start..].find("</w:p>") else { break };
        paragraphs.push(paragraph_text(&rest[start + open_end + 1..start + end]));
        rest = &rest[start + end + 6..];
    }
    paragraphs
}

fn docx_lines(path: &Path) -> Result<Vec<String>> {
    let file = fs::File::open(path).map_err(|_| Error::Missing("要导入的文稿"))?;
    let mut archive = ZipArchive::new(file).map_err(|_| Error::Invalid("这个 docx 文件无法读取"))?;
    let mut xml = String::new();
    archive
        .by_name("word/document.xml")
        .map_err(|_| Error::Invalid("这个 docx 缺少正文"))?
        .read_to_string(&mut xml)
        .map_err(|_| Error::Invalid("这个 docx 的正文无法读取"))?;
    Ok(extract_paragraphs(&xml).iter().flat_map(|p| read_lines(p)).collect())
}

fn file_stem(path: &Path) -> String {
    path.file_stem().and_then(|s| s.to_str()).map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or("导入的文稿").to_owned()
}

/// 读外部文稿并拆章
pub fn read_manuscript(path: &Path) -> Result<Vec<Chapter>> {
    let size = fs::metadata(path).map_err(|_| Error::Missing("要导入的文稿"))?.len();
    if size == 0 { return Err(Error::Invalid("这个文稿是空文件")); }
    if size > TEXT_LIMIT { return Err(Error::Invalid("文稿超过 64 MB 上限")); }
    let extension = path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).unwrap_or_default();
    let stem = file_stem(path);
    let lines = match extension.as_str() {
        "txt" | "md" | "markdown" => {
            let bytes = fs::read(path).map_err(|_| Error::Missing("要导入的文稿"))?;
            read_lines(&decode(&bytes))
        }
        "docx" => docx_lines(path)?,
        _ => return Err(Error::Invalid("只支持 txt / md / docx 文稿")),
    };
    let chapters = split_chapters(&lines, &stem);
    if chapters.iter().all(|chapter| chapter.paragraphs.is_empty()) {
        return Err(Error::Invalid("这个文稿里没有可导入的正文"));
    }
    Ok(chapters)
}

fn count_words(paragraphs: &[String]) -> i64 {
    paragraphs.iter()
        .map(|p| p.chars().filter(|c| !c.is_whitespace() && *c != '\u{feff}').count() as i64)
        .sum()
}

/// 把一章正文写进指定文稿（新建文稿的初始版本号为 0）
fn write_chapter(project: &mut Project, document: &str, chapter: &Chapter) -> Result<i64> {
    let value = json!({
        "schema_version": 1,
        "document_id": document,
        "nodes": chapter.paragraphs.iter().enumerate()
            .map(|(index, text)| json!({
                "id": format!("n{}", index + 1),
                "type": "paragraph",
                "content": [{ "text": text }],
            }))
            .collect::<Vec<_>>(),
    });
    project.save(document, 0, &new_id(), &value)?;
    Ok(count_words(&chapter.paragraphs))
}

/// 导入为一本新作品（书名默认取文件名）
pub fn import_as_project(projects: &Path, path: &Path, kind: ProjectType, title: Option<&str>) -> Result<Value> {
    let chapters = read_manuscript(path)?;
    let name = title.map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned)
        .unwrap_or_else(|| file_stem(path));
    let summary = store::create_with(projects, kind, name.clone(), &Value::Null)?;
    let mut project = Project::open(projects, &summary.id)?;
    let details = project.details()?;
    // 新建作品自带首篇与首个分组：第一章直接写进首篇，其余逐篇追加
    let first = details["documents"][0]["id"].as_str().ok_or(Error::Corrupt)?.to_owned();
    let group = details["groups"][0]["id"].as_str().map(str::to_owned);
    let mut words = 0i64;
    for (index, chapter) in chapters.iter().enumerate() {
        let document = if index == 0 {
            project.update_document(&first, &chapter.title, group.as_deref())?;
            first.clone()
        } else {
            project.add_document(chapter.title.clone(), group.as_deref())?.id
        };
        words += write_chapter(&mut project, &document, chapter)?;
    }
    Ok(json!({ "project": summary.id, "title": name, "chapters": chapters.len(), "words": words }))
}

/// 追加到现有作品（group 为空时放进第一个卷 / 集）
pub fn import_into_project(projects: &Path, id: &str, path: &Path, group: Option<&str>) -> Result<Value> {
    let chapters = read_manuscript(path)?;
    let mut project = Project::open(projects, id)?;
    let group = match group.map(str::trim).filter(|g| !g.is_empty()) {
        Some(g) => Some(g.to_owned()),
        None => project.details()?["groups"][0]["id"].as_str().map(str::to_owned),
    };
    let mut words = 0i64;
    let mut first = None;
    for chapter in &chapters {
        let document = project.add_document(chapter.title.clone(), group.as_deref())?.id;
        words += write_chapter(&mut project, &document, chapter)?;
        if first.is_none() { first = Some(document); }
    }
    Ok(json!({
        "chapters": chapters.len(),
        "words": words,
        "firstDocument": first,
        "groupId": group,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(text: &str) -> Vec<String> { read_lines(text) }

    #[test]
    fn headings_are_recognized() {
        for heading in [
            "第一章 起点", "第1章", "第十二回 夜访", "第三节", "第一卷", "第二集",
            "## 第三章 归途", "  第一幕  ", "Chapter 12", "chapter 3 标题", "PART 2",
            "第一章：起点", "第一章起点", "第一章 起点与归途的长长标题也不该漏掉",
        ] {
            assert!(is_chapter_heading(heading), "{heading}");
        }
        for body in [
            "", "   ", "他翻到第三章那页，停了下来。", "第三章的事以后再说吧，我先走了。",
            "第一，写作要慢。", "Chapter", "第三章里发生了一件很突然的事情让人措手不及",
            "这是一个很长的句子，里面提到了第一章但是整行超过了四十个字符所以不算标题行",
        ] {
            assert!(!is_chapter_heading(body), "{body}");
        }
    }

    #[test]
    fn splits_by_heading_and_keeps_preface() {
        let text = "楔子内容\r\n第一章 起点\r\n正文一\r\n\r\n正文二\r\n第二章 归途\r\n正文三\r\n";
        let chapters = split_chapters(&lines(text), "书名");
        assert_eq!(chapters.len(), 3);
        assert_eq!(chapters[0].title, "序言");
        assert_eq!(chapters[0].paragraphs, vec!["楔子内容"]);
        assert_eq!(chapters[1].title, "第一章 起点");
        assert_eq!(chapters[1].paragraphs, vec!["正文一", "正文二"]);
        assert_eq!(chapters[2].title, "第二章 归途");
    }

    #[test]
    fn falls_back_to_single_chapter() {
        let chapters = split_chapters(&lines("只有正文\n没有标题\n"), "我的稿子");
        assert_eq!(chapters.len(), 1);
        assert_eq!(chapters[0].title, "我的稿子");
        assert_eq!(chapters[0].paragraphs.len(), 2);
    }

    #[test]
    fn decodes_gbk_and_entities() {
        assert_eq!(decode(&[0xE4, 0xB8, 0x80]), "一");
        // GBK 编码的「中文」
        assert_eq!(decode(&[0xD6, 0xD0, 0xCE, 0xC4]), "中文");
        assert_eq!(unescape("a&amp;b&lt;c&#65;&#x42;"), "a&b<cAB");
    }

    #[test]
    fn reads_docx_paragraphs() {
        let xml = "<w:body><w:p><w:r><w:t>第一章 起点</w:t></w:r></w:p>\
            <w:p><w:r><w:t xml:space=\"preserve\">正文</w:t></w:r><w:r><w:br/><w:t>第二行</w:t></w:r></w:p>\
            <w:p/><w:p><w:r><w:del><w:delText>删掉的</w:delText></w:del><w:t>保留</w:t></w:r></w:p></w:body>";
        let paragraphs = extract_paragraphs(xml);
        assert_eq!(paragraphs[0], "第一章 起点");
        assert_eq!(paragraphs[1], "正文\n第二行");
        assert_eq!(paragraphs[2], "保留");
    }
}
