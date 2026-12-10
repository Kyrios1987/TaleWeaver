// 作品库位置：默认值解析（含可写性实测与自动回退）、持久化指针、迁移。
//
// 背景（2026-12-06 实测）：本机「文档」已知文件夹被 OneDrive 重定向
// （`C:\Users\1\OneDrive\文档`，带 ReparsePoint，且继承 `Everyone: DeleteSubdirectoriesAndFiles = Deny`）。
// 该目录下 Rust 进程**完全不可写**——建子目录、写文件一律返回 `NotFound (os error 2)`，
// 而 `read_dir` 正常，因此不能靠「目录存在」判断可用性，必须实测写入。
//
// 策略（用户 2026-12-06 定）：
//   1. 指针文件里记了用户选定的位置 → 直接用（用户显式选择，不擅自改）。
//   2. 否则按候选顺序逐个**实测可写性**，取第一个可写的。
//   3. 迁移 = 复制到新位置并校验 → 成功后删除原库（用户定：移动）。
//
// 指针文件放在应用配置目录（AppData），与作品库物理分离，避免库不可写时指针也写不进去。

use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// 本体之外、可选用可不装的三个插件（文档 01 第 4 节）。
/// 键与前端图标栏的 key 一一对应；没记过的插件默认启用。
pub const PLUGIN_IDS: [&str; 3] = ["reference", "ai", "naming"];

#[derive(Serialize, Deserialize, Default)]
pub struct Settings {
    /// 用户显式选定的作品库位置（None = 用默认解析结果）
    #[serde(default)]
    pub library: Option<String>,
    /// 插件启用状态：键为插件 id，值为是否启用（缺省 = 启用）
    #[serde(default)]
    pub plugins: BTreeMap<String, bool>,
}

fn settings_file(config_dir: &Path) -> PathBuf {
    config_dir.join("settings.json")
}

/// 坏掉的 settings.json 会先复制到这里再降级，便于人工找回被清掉的库位置。
fn broken_settings_file(config_dir: &Path) -> PathBuf {
    config_dir.join("settings.json.broken")
}

pub fn load_settings(config_dir: &Path) -> Settings {
    let path = settings_file(config_dir);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => return Settings::default(),
    };
    match serde_json::from_str(&raw) {
        Ok(settings) => settings,
        Err(_) => {
            // 文件坏了（半截写入 / 手改出错 / 磁盘异常）：留一份原文再降级。
            //
            // 不能就这么静默返回默认值——`library` 存的是「作品库在哪」，
            // 一丢用户就看见空书架，以为书没了，其实书好好地躺在自定义位置。
            let _ = fs::copy(&path, broken_settings_file(config_dir));
            Settings::default()
        }
    }
}

pub fn save_settings(config_dir: &Path, settings: &Settings) -> io::Result<()> {
    fs::create_dir_all(config_dir)?;
    let body = serde_json::to_string_pretty(settings)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    // 先写临时文件再 rename（同目录，NTFS 上整文件替换是原子的）：
    // 直接 fs::write 中途断电/崩溃会留下半截 JSON，而这份文件存着「作品库在哪」。
    let temporary = config_dir.join("settings.json.tmp");
    fs::write(&temporary, body)?;
    fs::rename(&temporary, settings_file(config_dir))
}

/// 三个插件当前的启用状态（未记录的默认启用）。
pub fn plugin_states(config_dir: &Path) -> BTreeMap<String, bool> {
    let saved = load_settings(config_dir).plugins;
    PLUGIN_IDS
        .iter()
        .map(|id| (id.to_string(), saved.get(*id).copied().unwrap_or(true)))
        .collect()
}

/// 启用 / 停用一个插件；只改状态，不动作品库数据，也不卸载已安装的插件包。
pub fn set_plugin_state(config_dir: &Path, id: &str, enabled: bool) -> io::Result<BTreeMap<String, bool>> {
    if !PLUGIN_IDS.contains(&id) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "未知的插件"));
    }
    let mut settings = load_settings(config_dir);
    settings.plugins.insert(id.to_owned(), enabled);
    save_settings(config_dir, &settings)?;
    Ok(plugin_states(config_dir))
}

/// 实测目录是否真正可写。
///
/// 只看「目录存在」不够：OneDrive 重定向目录下 read_dir 正常，但任何写入都被拒。
/// 这里实际建一个临时子目录并写一个文件，成功后再清理。
pub fn is_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".tw-probe-{}", Uuid::new_v4()));
    let ok = (|| -> io::Result<()> {
        fs::create_dir(&probe)?;
        fs::write(probe.join("probe"), b"ok")?;
        Ok(())
    })()
    .is_ok();
    let _ = fs::remove_dir_all(&probe);
    ok
}

/// 解析作品库位置：优先用户选定，其次逐个候选实测可写性。
pub fn resolve(config_dir: &Path, candidates: &[PathBuf]) -> PathBuf {
    let settings = load_settings(config_dir);
    if let Some(saved) = settings.library.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(saved);
    }
    for candidate in candidates {
        if is_writable(candidate) {
            return candidate.clone();
        }
    }
    // 全部候选都不可写：仍返回第一个，交由上层报错（错误信息会带路径）
    candidates
        .first()
        .cloned()
        .unwrap_or_else(|| PathBuf::from("TaleWeaver"))
}

fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_symlink() {
            // 库内不应有符号链接；遇到就跳过，避免把链接目标整份复制进来
            continue;
        } else {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// 校验复制结果：逐文件比对大小，避免「删了原库但复制不完整」。
fn verify_tree(from: &Path, to: &Path) -> io::Result<()> {
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            verify_tree(&entry.path(), &target)?;
        } else if kind.is_symlink() {
            continue;
        } else {
            let source_size = entry.metadata()?.len();
            let copied_size = fs::metadata(&target)
                .map_err(|_| io::Error::new(io::ErrorKind::NotFound, "复制后缺少文件"))?
                .len();
            if source_size != copied_size {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "复制后文件大小不一致"));
            }
            // 读一遍开头，确认不是空壳
            let mut head = [0u8; 1];
            let mut file = fs::File::open(&target)?;
            let _ = file.read(&mut head)?;
        }
    }
    Ok(())
}

/// 迁移作品库：复制 → 校验 → 删除原库 → 更新指针。
///
/// 删除原库放在校验之后，任何一步失败都保留原库不动（不会丢数据）。
pub fn migrate(config_dir: &Path, from: &Path, to: &Path) -> io::Result<()> {
    if from == to {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "新旧位置相同"));
    }
    // 目标不能在原库内部，否则会自我复制
    if to.starts_with(from) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "新位置不能在当前作品库内部"));
    }
    if !is_writable(to) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "新位置不可写"));
    }
    if to.exists() && fs::read_dir(to)?.next().is_some() {
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, "新位置不是空目录"));
    }
    copy_tree(from, to)?;
    verify_tree(from, to)?;
    fs::remove_dir_all(from)?;
    remember_library(config_dir, to)?;
    Ok(())
}

/// 只改指针、不迁数据（用于「指向一个已有库」）。
pub fn point_to(config_dir: &Path, to: &Path) -> io::Result<()> {
    if !is_writable(to) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "该位置不可写"));
    }
    remember_library(config_dir, to)
}

/// 记下新的库位置，保留其它设置项（插件启用状态等）不动。
fn remember_library(config_dir: &Path, to: &Path) -> io::Result<()> {
    let mut settings = load_settings(config_dir);
    settings.library = Some(to.to_string_lossy().into_owned());
    save_settings(config_dir, &settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tw-library-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn settings_write_replaces_atomically_and_leaves_no_temp_behind() {
        let dir = scratch();
        let settings = Settings {
            library: Some(r"D:\书库".into()),
            plugins: BTreeMap::from([("ai".to_string(), false)]),
        };
        save_settings(&dir, &settings).unwrap();
        assert!(!dir.join("settings.json.tmp").exists(), "临时文件必须已经 rename 掉");
        let back = load_settings(&dir);
        assert_eq!(back.library.as_deref(), Some(r"D:\书库"));
        assert_eq!(back.plugins.get("ai"), Some(&false));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupted_settings_are_kept_where_a_human_can_find_them() {
        let dir = scratch();
        // 半截写入的样子
        fs::write(settings_file(&dir), r#"{ "library": "D:\\书库","#.as_bytes()).unwrap();
        let settings = load_settings(&dir);
        assert!(settings.library.is_none(), "坏文件只能降级成默认，不能猜内容");
        let kept = fs::read_to_string(broken_settings_file(&dir)).expect("坏文件要留一份");
        assert!(kept.contains("书库"), "留的是原文，不是空文件");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_skips_candidates_that_cannot_be_written() {
        let dir = scratch();
        let good = dir.join("good");
        // 父级是个文件 → create_dir_all 必然失败，模拟「文档目录被重定向后不可写」
        let blocker = dir.join("blocker");
        fs::write(&blocker, b"x").unwrap();
        let bad = blocker.join("inside");
        assert_eq!(resolve(&dir, &[bad, good.clone()]), good);
        let _ = fs::remove_dir_all(&dir);
    }
}
