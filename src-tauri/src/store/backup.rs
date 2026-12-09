use super::*;
use std::collections::BTreeMap;

#[derive(Serialize, Deserialize)]
struct Index {
    version: u32,
    project_hash: String,
    database_hash: String,
    #[serde(default)]
    snapshots: BTreeMap<String, String>,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    /// 1.3.0（T04b）：assets/ 图片清单（文件名 → SHA256）。
    /// serde(default)：1.3.0 之前的备份 / .twbook 没有该字段，按空清单兼容导入。
    #[serde(default)]
    assets: BTreeMap<String, String>,
}

#[derive(Serialize)]
pub struct SnapshotSummary {
    id: String,
    label: String,
    created_at: String,
}

#[derive(Serialize)]
pub struct BackupSummary {
    pub title: String,
    pub path: PathBuf,
    pub documents: i64,
    pub revisions: i64,
}

fn directory(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() { return Err(Error::Invalid("请输入完整的文件夹路径")); }
    let resolved = fs::canonicalize(path)?;
    if !resolved.is_dir() { return Err(Error::Invalid("请选择文件夹")); }
    Ok(resolved)
}

fn copy_synced(source: &Path, target: &Path) -> Result<()> {
    let mut input = fs::File::open(source)?;
    let mut output = OpenOptions::new().write(true).create_new(true).open(target)?;
    io::copy(&mut input, &mut output)?;
    output.sync_all()?;
    Ok(())
}

fn object_hashes(db: &Connection) -> Result<Vec<String>> {
    let mut query = db.prepare("SELECT hash FROM content_objects ORDER BY hash")?;
    Ok(query.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?)
}

fn open_copy(path: &Path) -> Result<Connection> {
    open_database(&path.join("database/project.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)
}

fn read_index(path: &Path) -> Result<Index> {
    Ok(serde_json::from_slice(&fs::read(path.join("backup.json"))?)?)
}

fn checked_manifest(path: &Path, index: &Index) -> Result<Manifest> {
    if index.version != 1 { return Err(Error::Unsupported); }
    let raw = fs::read(path.join("project.json"))?;
    if digest(&raw) != index.project_hash || digest(&fs::read(path.join("database/project.db"))?) != index.database_hash {
        return Err(Error::Corrupt);
    }
    Ok(serde_json::from_slice(&raw)?)
}

fn verify(path: &Path) -> Result<(Manifest, BackupSummary)> {
    verify_copy(path, true)
}

fn verify_copy(path: &Path, allow_snapshots: bool) -> Result<(Manifest, BackupSummary)> {
    let index = read_index(path)?;
    let manifest = checked_manifest(path, &index)?;
    if !allow_snapshots && !index.snapshots.is_empty() { return Err(Error::Corrupt); }
    let db = open_copy(path)?;
    let version: usize = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > MIGRATIONS.len() || manifest.format_version != 1 { return Err(Error::Unsupported); }
    if db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))? != "ok"
        || db.prepare("PRAGMA foreign_key_check")?.exists([])? {
        return Err(Error::Corrupt);
    }
    let matches: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM project_info
        WHERE id = ?1 AND project_type = ?2 AND format_version = ?3)",
        params![manifest.project_id, manifest.project_type.as_str(), manifest.format_version], |row| row.get(0))?;
    if !matches { return Err(Error::Corrupt); }
    for hash in object_hashes(&db)? {
        read_content(path, &hash).map_err(|_| Error::Corrupt)?;
    }
    // 1.3.0（T04b）：assets 图片按清单逐一校验哈希；名字非法 / 文件缺失 / 被改都算损坏
    for (name, hash) in &index.assets {
        if !valid_asset_name(name) { return Err(Error::Corrupt); }
        let bytes = fs::read(path.join("assets").join(name)).map_err(|_| Error::Corrupt)?;
        if digest(&bytes) != *hash { return Err(Error::Corrupt); }
    }
    for (id, hash) in index.snapshots {
        let child = checked_snapshot(path, &id, &hash)?;
        verify_copy(&child, false)?;
    }
    let summary = BackupSummary {
        title: manifest.title.clone(),
        path: path.to_path_buf(),
        documents: db.query_row("SELECT count(*) FROM documents", [], |row| row.get(0))?,
        revisions: db.query_row("SELECT count(*) FROM revisions", [], |row| row.get(0))?,
    };
    Ok((manifest, summary))
}

fn checked_snapshot(path: &Path, id: &str, hash: &str) -> Result<PathBuf> {
    if !valid_id(id) { return Err(Error::Corrupt); }
    let child = path.join("snapshots").join(id);
    if digest(&fs::read(child.join("backup.json"))?) != hash { return Err(Error::Corrupt); }
    Ok(child)
}

fn copy_backup(source: &Path, target: &Path, allow_snapshots: bool) -> Result<()> {
    fs::create_dir(target.join("database"))?;
    fs::create_dir_all(target.join("history/objects"))?;
    for file in ["backup.json", "project.json", "database/project.db"] {
        copy_synced(&source.join(file), &target.join(file))?;
    }
    let index = read_index(target)?;
    checked_manifest(target, &index)?;
    if !allow_snapshots && !index.snapshots.is_empty() { return Err(Error::Corrupt); }
    let db = open_copy(target)?;
    for hash in object_hashes(&db)? {
        let bytes = read_content(source, &hash)?;
        publish(target, &hash, &bytes, &|_| {})?;
    }
    // 1.3.0（T04b）：assets/ 图片按 Index 清单复制（旧包清单为空，天然兼容）
    if !index.assets.is_empty() {
        fs::create_dir_all(target.join("assets"))?;
        for (name, hash) in &index.assets {
            if !valid_asset_name(name) { return Err(Error::Corrupt); }
            let bytes = fs::read(source.join("assets").join(name)).map_err(|_| Error::Corrupt)?;
            if digest(&bytes) != *hash { return Err(Error::Corrupt); }
            copy_synced(&source.join("assets").join(name), &target.join("assets").join(name))?;
        }
    }
    for (id, hash) in index.snapshots {
        let child = checked_snapshot(source, &id, &hash)?;
        let destination = target.join("snapshots").join(id);
        fs::create_dir_all(&destination)?;
        copy_backup(&child, &destination, false)?;
    }
    Ok(())
}

fn staging(parent: &Path, id: &str, action: impl FnOnce(&Path) -> Result<()>) -> Result<()> {
    let temporary = parent.join(format!(".{id}.taleweaver-stage"));
    fs::create_dir(&temporary)?;
    let result = action(&temporary);
    if result.is_err() { let _ = fs::remove_dir_all(&temporary); }
    result
}

impl Project {
    pub fn export_backup(&self, parent: &Path) -> Result<BackupSummary> {
        let parent = directory(parent)?;
        if parent.starts_with(fs::canonicalize(&self.root)?) {
            return Err(Error::Invalid("请选择作品目录之外的备份位置"));
        }
        self.export_copy(&parent, &new_id(), None)
    }

    pub fn snapshots(&self) -> Result<Vec<SnapshotSummary>> {
        let parent = self.root.join("snapshots");
        let mut summaries = Vec::new();
        if !parent.try_exists()? { return Ok(summaries); }
        for entry in fs::read_dir(parent)? {
            let entry = entry?;
            let id = entry.file_name().to_string_lossy().into_owned();
            if !valid_id(&id) || !entry.file_type()?.is_dir() { continue; }
            let index = read_index(&entry.path())?;
            summaries.push(SnapshotSummary {
                id,
                label: index.label.ok_or(Error::Corrupt)?,
                created_at: index.created_at.ok_or(Error::Corrupt)?,
            });
        }
        summaries.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(summaries)
    }

    pub fn take_snapshot(&self, label: &str) -> Result<Vec<SnapshotSummary>> {
        let parent = self.root.join("snapshots");
        fs::create_dir_all(&parent)?;
        self.export_copy(&parent, &new_id(), Some(label))?;
        self.snapshots()
    }

    fn export_copy(&self, parent: &Path, id: &str, label: Option<&str>) -> Result<BackupSummary> {
        let target = if label.is_some() { parent.join(id) } else { parent.join(format!("TaleWeaver-{id}")) };
        let snapshot_list = if label.is_none() { self.snapshots()? } else { Vec::new() };
        let mut summary = None;
        staging(parent, id, |temporary| {
            fs::create_dir(temporary.join("database"))?;
            fs::create_dir_all(temporary.join("history/objects"))?;
            let db_path = temporary.join("database/project.db");
            let mut target_db = open_database(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE)?;
            {
                let backup = rusqlite::backup::Backup::new(&self.db, &mut target_db)?;
                backup.run_to_completion(256, std::time::Duration::from_millis(5), None)?;
            }
            drop(target_db);
            fs::OpenOptions::new().write(true).open(&db_path)?.sync_all()?;
            let copy = open_copy(temporary)?;
            for hash in object_hashes(&copy)? {
                let bytes = read_content(&self.root, &hash)?;
                publish(temporary, &hash, &bytes, &|_| {})?;
            }
            drop(copy);
            let project_file = temporary.join("project.json");
            copy_synced(&self.root.join("project.json"), &project_file)?;
            // 1.3.0（T04b）：assets/ 整目录随包携带（分镜图 / 封面图），逐文件登记哈希
            let mut assets = BTreeMap::new();
            let assets_source = self.root.join("assets");
            if assets_source.try_exists()? {
                fs::create_dir(temporary.join("assets"))?;
                for entry in fs::read_dir(&assets_source)? {
                    let entry = entry?;
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !entry.file_type()?.is_file() || !valid_asset_name(&name) { continue; }
                    copy_synced(&entry.path(), &temporary.join("assets").join(&name))?;
                    assets.insert(name, digest(&fs::read(entry.path())?));
                }
            }
            let mut snapshots = BTreeMap::new();
            for snapshot in snapshot_list {
                let source = self.root.join("snapshots").join(&snapshot.id);
                let destination = temporary.join("snapshots").join(&snapshot.id);
                fs::create_dir_all(&destination)?;
                copy_backup(&source, &destination, false)?;
                snapshots.insert(snapshot.id, digest(&fs::read(destination.join("backup.json"))?));
            }
            let index = Index {
                version: 1,
                project_hash: digest(&fs::read(project_file)?),
                database_hash: digest(&fs::read(db_path)?),
                snapshots,
                label: label.map(str::to_owned),
                created_at: Some(now()),
                assets,
            };
            let mut file = OpenOptions::new().write(true).create_new(true).open(temporary.join("backup.json"))?;
            file.write_all(&serde_json::to_vec_pretty(&index)?)?;
            file.sync_all()?;
            drop(file);
            let (_, mut verified) = verify(temporary)?;
            fs::rename(temporary, &target)?;
            verified.path = target.clone();
            summary = Some(verified);
            Ok(())
        })?;
        summary.ok_or(Error::Corrupt)
    }
}

pub fn inspect_backup(path: &Path) -> Result<BackupSummary> {
    Ok(verify(&directory(path)?)?.1)
}

pub fn restore_backup(projects: &Path, path: &Path) -> Result<ProjectSummary> {
    restore_copy(projects, &directory(path)?)
}

/// 校验一个已确认是目录的备份（单文件包解压后也走这里）。
pub(super) fn verify_directory(path: &Path) -> Result<BackupSummary> {
    Ok(verify(path)?.1)
}

/// 从一个已确认是目录的备份恢复成新作品（单文件包解压后也走这里）。
pub(super) fn restore_directory(projects: &Path, path: &Path) -> Result<ProjectSummary> {
    restore_copy(projects, path)
}

fn restore_copy(projects: &Path, path: &Path) -> Result<ProjectSummary> {
    let id = new_id();
    let mut restored = None;
    staging(projects, &id, |temporary| {
        copy_backup(path, temporary, true)?;
        let (mut manifest, _) = verify(temporary)?;
        fs::remove_file(temporary.join("backup.json"))?;
        manifest.project_id.clone_from(&id);
        manifest.title = format!("{}（恢复副本）", manifest.title);
        let mut file = fs::File::create(temporary.join("project.json"))?;
        file.write_all(&serde_json::to_vec(&manifest)?)?;
        file.sync_all()?;
        drop(file);
        let db = connect(temporary, false)?;
        db.execute("UPDATE project_info SET id = ?1", [&id])?;
        drop(db);
        fs::rename(temporary, projects.join(&id))?;
        restored = Some(summarize(id.clone(), manifest, project_totals(&projects.join(&id))));
        Ok(())
    })?;
    restored.ok_or(Error::Corrupt)
}
