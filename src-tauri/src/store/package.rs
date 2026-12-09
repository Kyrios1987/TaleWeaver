// 整本作品单文件包（*.twbook）：把备份文件夹压成单个 zip，便于存档、发人、拖进网盘。
//
// 做法：先用现有 export_backup 在临时目录生成并校验备份文件夹，再把该文件夹的内容压成单文件；
// 导入时解压到临时目录，走同一套校验与恢复流程。因此「文件夹形态的备份」和「单文件包」两种都能导入。
//
// 安全：解压只认 enclosed_name（zip 库已挡住绝对路径与 `..`），并限制总解压体积。

use std::{
    fs::{self, OpenOptions},
    io,
    path::{Path, PathBuf},
};

use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

use super::{Error, Project, ProjectSummary, Result, backup, new_id};

/// 单个包解压后的体积上限（防压缩炸弹）。整本作品远小于此。
const UNPACK_LIMIT: u64 = 2 * 1024 * 1024 * 1024;

/// 把用户给的路径解析成「已存在的目录 + 文件名」。父目录必须已存在。
fn canonical_file(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() { return Err(Error::Invalid("请输入完整的文件路径")); }
    let name = path.file_name().ok_or(Error::Invalid("请输入文件名"))?;
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).ok_or(Error::Invalid("请选择保存位置"))?;
    Ok(plain_path(&fs::canonicalize(parent)?.join(name)))
}

/// 去掉 Windows 长路径前缀（`\\?\`），否则界面与提示里会出现用户看不懂的写法。
fn plain_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") { return PathBuf::from(format!(r"\\{rest}")); }
    if let Some(rest) = text.strip_prefix(r"\\?\") { return PathBuf::from(rest); }
    path.to_path_buf()
}

/// 把目录树压进 zip（条目名用 `/` 分隔，跨平台可读）。
fn pack_tree(zip: &mut ZipWriter<fs::File>, root: &Path, prefix: &str, options: SimpleFileOptions) -> Result<()> {
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let relative = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
        let kind = entry.file_type()?;
        if kind.is_dir() {
            pack_tree(zip, &entry.path(), &relative, options)?;
        } else if !kind.is_symlink() {
            // 库内不应有符号链接；遇到就跳过
            zip.start_file(relative, options).map_err(|_| Error::Corrupt)?;
            io::copy(&mut fs::File::open(entry.path())?, zip)?;
        }
    }
    Ok(())
}

/// 解压到 target（target 必须已存在且为空）。
fn unpack(file: &Path, target: &Path) -> Result<()> {
    let reader = fs::File::open(file).map_err(|_| Error::Missing("要导入的作品包"))?;
    let mut archive = ZipArchive::new(reader).map_err(|_| Error::Corrupt)?;
    let mut total = 0u64;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| Error::Corrupt)?;
        let relative = entry.enclosed_name().ok_or(Error::Corrupt)?;
        let destination = target.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&destination)?;
            continue;
        }
        total = total.saturating_add(entry.size());
        if total > UNPACK_LIMIT { return Err(Error::Corrupt); }
        if let Some(parent) = destination.parent() { fs::create_dir_all(parent)?; }
        let mut out = OpenOptions::new().create_new(true).write(true).open(&destination)?;
        io::copy(&mut entry, &mut out)?;
        out.sync_all()?;
    }
    Ok(())
}

/// 解压到系统临时目录后执行 action，结束后清理。
fn with_unpacked<T>(file: &Path, action: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let stage = std::env::temp_dir().join(format!("{}.taleweaver-unpack", new_id()));
    fs::create_dir(&stage)?;
    let outcome = (|| -> Result<T> {
        unpack(file, &stage)?;
        action(&stage)
    })();
    let _ = fs::remove_dir_all(&stage);
    outcome
}

impl Project {
    /// 导出整本作品为单文件包（作品目录之外的目标文件；已有同名文件会被覆盖，
    /// 覆盖动作由用户在保存对话框里确认）。
    pub fn export_package(&self, file: &Path) -> Result<super::BackupSummary> {
        let file = canonical_file(file)?;
        if file.is_dir() { return Err(Error::Invalid("请选择文件而不是文件夹")); }
        let parent = file.parent().ok_or(Error::Invalid("请选择保存位置"))?.to_path_buf();
        if parent.starts_with(fs::canonicalize(&self.root)?) {
            return Err(Error::Invalid("请选择作品目录之外的保存位置"));
        }
        let stage = parent.join(format!(".{}.taleweaver-pack", new_id()));
        fs::create_dir(&stage)?;
        let outcome = (|| -> Result<super::BackupSummary> {
            // 复用现有备份流程：生成文件夹并做完整校验（含历史版本与快照）
            let folder = self.export_backup(&stage)?.path;
            let temporary = parent.join(format!(".{}.taleweaver-tmp", new_id()));
            let packed = (|| -> Result<()> {
                let out = OpenOptions::new().create_new(true).write(true).open(&temporary)?;
                let mut zip = ZipWriter::new(out);
                pack_tree(&mut zip, &folder, "", SimpleFileOptions::default())?;
                zip.finish().map_err(|_| Error::Corrupt)?.sync_all()?;
                Ok(())
            })();
            if let Err(error) = packed {
                let _ = fs::remove_file(&temporary);
                return Err(error);
            }
            // 压缩完再解回来验一遍：包本身能过完整校验才落盘
            match inspect_package(&temporary) {
                Ok(mut summary) => {
                    fs::rename(&temporary, &file)?;
                    summary.path = file.clone();
                    Ok(summary)
                }
                Err(error) => {
                    let _ = fs::remove_file(&temporary);
                    Err(error)
                }
            }
        })();
        let _ = fs::remove_dir_all(&stage);
        outcome
    }
}

/// 校验作品包（单文件或备份文件夹），返回书名与章节/版本数。
pub fn inspect_package(path: &Path) -> Result<super::BackupSummary> {
    let path = canonical_file(path)?;
    if path.is_dir() { return backup::verify_directory(&path); }
    with_unpacked(&path, backup::verify_directory)
}

/// 导入作品包（单文件或备份文件夹）：在作品库里恢复成一本独立的新作品，不覆盖现有作品。
pub fn restore_package(projects: &Path, path: &Path) -> Result<ProjectSummary> {
    let path = canonical_file(path)?;
    if path.is_dir() { return backup::restore_directory(projects, &path); }
    with_unpacked(&path, |dir| backup::restore_directory(projects, dir))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{ProjectType, create};
    use serde_json::json;

    #[test]
    fn single_file_package_round_trips_with_its_content() {
        let base = std::env::temp_dir().join(format!("taleweaver-pack-{}", new_id()));
        let projects = base.join("library");
        fs::create_dir_all(&projects).unwrap();
        let summary = create(&projects, ProjectType::Novel, "打包测试".into()).unwrap();
        let document = {
            let mut project = Project::open(&projects, &summary.id).unwrap();
            let details = project.details().unwrap();
            let document = details["documents"][0]["id"].as_str().unwrap().to_owned();
            project.save(&document, 0, &new_id(), &json!({
                "schema_version": 1, "document_id": document,
                "nodes": [{ "id": "n1", "type": "paragraph", "content": [{ "text": "包里的正文" }] }],
            })).unwrap();
            document
        };

        let file = base.join("out.twbook");
        let exported = Project::open(&projects, &summary.id).unwrap().export_package(&file).unwrap();
        assert!(file.is_file(), "应当生成单文件包");
        assert_eq!(exported.path, file);
        assert_eq!(inspect_package(&file).unwrap().title, "打包测试");

        // 导入：变成一本独立的新作品，正文原样带回来
        let restored = restore_package(&projects, &file).unwrap();
        assert_ne!(restored.id, summary.id);
        let copy = Project::open(&projects, &restored.id).unwrap();
        let details = copy.details().unwrap();
        assert_eq!(details["documents"].as_array().unwrap().len(), 1);
        let work = copy.working(details["documents"][0]["id"].as_str().unwrap()).unwrap();
        assert_eq!(work.document["nodes"][0]["content"][0]["text"], "包里的正文");
        // 原作品原样不动（导入是新增一本，不是覆盖）
        let original = Project::open(&projects, &summary.id).unwrap();
        assert_eq!(original.working(&document).unwrap().document["nodes"][0]["content"][0]["text"], "包里的正文");

        // 同一位置再导出一次：覆盖旧包，内容以新包为准
        let again = Project::open(&projects, &summary.id).unwrap().export_package(&file).unwrap();
        assert_eq!(again.path, file);
        assert_eq!(inspect_package(&file).unwrap().title, "打包测试");

        let _ = fs::remove_dir_all(&base);
    }

    /// 造一张真实可解码的小 PNG（分镜图往返用）
    fn tiny_png(path: &Path) {
        let img = image::RgbImage::from_pixel(4, 3, image::Rgb([200, 60, 30]));
        img.save_with_format(path, image::ImageFormat::Png).unwrap();
    }

    #[test]
    fn package_round_trips_storyboard_assets() {
        let base = std::env::temp_dir().join(format!("taleweaver-pack-{}", new_id()));
        let projects = base.join("library");
        fs::create_dir_all(&projects).unwrap();
        let summary = create(&projects, ProjectType::Animation, "分镜打包".into()).unwrap();
        let source_png = base.join("shot.png");
        tiny_png(&source_png);
        let asset = crate::store::import_asset(&projects, &summary.id, &source_png).unwrap();
        let document = {
            let mut project = Project::open(&projects, &summary.id).unwrap();
            let details = project.details().unwrap();
            let document = details["documents"][0]["id"].as_str().unwrap().to_owned();
            project.save(&document, 0, &new_id(), &json!({
                "schema_version": 1, "document_id": document,
                "nodes": [
                    { "id": "picture", "type": "storyboard_picture", "attrs": { "asset": asset }, "content": [] },
                    { "id": "c1", "type": "paragraph", "content": [{ "text": "镜头说明" }] },
                    { "id": "duration", "type": "storyboard_duration", "attrs": { "in": "00:03", "out": "00:07" }, "content": [] }
                ],
            })).unwrap();
            document
        };

        // 单文件包：assets/ 随包携带，导入后图片字节原样带回
        let file = base.join("storyboard.twbook");
        Project::open(&projects, &summary.id).unwrap().export_package(&file).unwrap();
        let restored = restore_package(&projects, &file).unwrap();
        assert_ne!(restored.id, summary.id);
        let restored_asset = projects.join(&restored.id).join("assets").join(&asset);
        assert!(restored_asset.is_file(), "导入后分镜图文件应存在");
        assert_eq!(fs::read(&restored_asset).unwrap(), fs::read(&source_png).unwrap(), "图片字节应原样带回");
        let copy = Project::open(&projects, &restored.id).unwrap();
        let work = copy.working(&document).unwrap();
        assert_eq!(work.document["nodes"][0]["attrs"]["asset"], json!(asset));

        // 文件夹备份形态同样携带 assets（快照子备份走 copy_backup 递归，同样覆盖）
        let backup = Project::open(&projects, &summary.id).unwrap().export_backup(&base).unwrap();
        assert!(backup.path.join("assets").join(&asset).is_file(), "备份目录应含分镜图");
        let from_folder = restore_package(&projects, &backup.path).unwrap();
        assert!(projects.join(&from_folder.id).join("assets").join(&asset).is_file());

        // 图片被改：校验必须拒绝（哈希清单生效）
        fs::write(backup.path.join("assets").join(&asset), b"damaged").unwrap();
        assert!(inspect_package(&backup.path).is_err(), "被改的图应过不了校验");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn legacy_package_without_assets_field_still_imports() {
        let base = std::env::temp_dir().join(format!("taleweaver-pack-{}", new_id()));
        let projects = base.join("library");
        fs::create_dir_all(&projects).unwrap();
        let summary = create(&projects, ProjectType::Novel, "旧包兼容".into()).unwrap();
        let file = base.join("legacy.twbook");
        Project::open(&projects, &summary.id).unwrap().export_package(&file).unwrap();

        // 模拟 1.3.0 之前的包：把 backup.json 里的 assets 字段整个删掉再重压
        let legacy = base.join("legacy-rewritten.twbook");
        {
            let mut archive = ZipArchive::new(fs::File::open(&file).unwrap()).unwrap();
            let mut zip = ZipWriter::new(fs::File::create(&legacy).unwrap());
            for i in 0..archive.len() {
                let mut entry = archive.by_index(i).unwrap();
                let name = entry.name().unwrap().into_owned();
                let mut bytes = Vec::new();
                io::Read::read_to_end(&mut entry, &mut bytes).unwrap();
                if name == "backup.json" {
                    let mut index: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    index.as_object_mut().unwrap().remove("assets");
                    bytes = serde_json::to_vec_pretty(&index).unwrap();
                }
                zip.start_file(name, SimpleFileOptions::default()).unwrap();
                io::Write::write_all(&mut zip, &bytes).unwrap();
            }
            zip.finish().unwrap();
        }
        assert!(inspect_package(&legacy).is_ok(), "旧格式包（无 assets 字段）应可校验");
        let restored = restore_package(&projects, &legacy).unwrap();
        assert_ne!(restored.id, summary.id);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn damaged_or_hostile_packages_are_rejected() {
        use std::io::Write;

        let base = std::env::temp_dir().join(format!("taleweaver-pack-{}", new_id()));
        let projects = base.join("library");
        fs::create_dir_all(&projects).unwrap();
        let summary = create(&projects, ProjectType::Novel, "损坏测试".into()).unwrap();

        // 截断的包：读不出目录，必须拒绝
        let file = base.join("broken.twbook");
        Project::open(&projects, &summary.id).unwrap().export_package(&file).unwrap();
        let bytes = fs::read(&file).unwrap();
        fs::write(&file, &bytes[..bytes.len() / 2]).unwrap();
        assert!(restore_package(&projects, &file).is_err());
        assert!(inspect_package(&file).is_err());

        // 越界路径（zip slip）：必须拒绝，且不能把文件写到目标目录之外
        let hostile = base.join("hostile.twbook");
        {
            let mut zip = ZipWriter::new(fs::File::create(&hostile).unwrap());
            zip.start_file("../escaped.txt", SimpleFileOptions::default()).unwrap();
            zip.write_all(b"x").unwrap();
            zip.finish().unwrap();
        }
        assert!(restore_package(&projects, &hostile).is_err());
        assert!(!base.join("escaped.txt").exists());

        let _ = fs::remove_dir_all(&base);
    }
}
