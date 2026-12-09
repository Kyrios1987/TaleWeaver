use super::*;

const ID: &str = "reference-library";
const MAX_BYTES: usize = 6 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Plugin {
    format: String,
    schema_version: u32,
    api_version: u32,
    id: String,
    name: String,
    version: i64,
    packs: Vec<Value>,
}

pub(super) fn valid_pack_id(id: &str) -> bool {
    id.len() <= 64 && id.as_bytes().first().is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".-".contains(&byte))
}

fn label(value: &Value, limit: usize) -> bool {
    value.as_str().is_some_and(|text| !text.trim().is_empty() && text.chars().count() <= limit)
}

fn validate_pack(value: &Value) -> Result<()> {
    let invalid = Error::Invalid("插件内有格式无效的资料包");
    let entries = value["entries"].as_array().filter(|rows| (1..=10000).contains(&rows.len())).ok_or(invalid)?;
    if value["format"] != 1 || !value["id"].as_str().is_some_and(valid_pack_id) || !label(&value["name"], 100)
        || !label(&value["group"], 100) || !value["version"].as_i64().is_some_and(|version| version > 0) {
        return Err(Error::Invalid("插件内有格式无效的资料包"));
    }
    let mut ids = HashSet::new();
    for entry in entries {
        let aliases_ok = entry["aliases"].as_array().is_some_and(|aliases| aliases.len() <= 50
            && aliases.iter().all(|alias| alias.as_str().is_some_and(|name| name.chars().count() <= 180)));
        let details_ok = [("description", 16000), ("source", 500), ("region", 180), ("period", 180)]
            .into_iter().all(|(key, limit)| entry.get(key).is_none_or(|value| value.as_str().is_some_and(|s| s.chars().count() <= limit)));
        if !label(&entry["id"], 120) || !ids.insert(entry["id"].as_str().unwrap_or_default())
            || !label(&entry["name"], 180) || !label(&entry["category"], 180) || !aliases_ok || !details_ok {
            return Err(Error::Invalid("插件资料条目无效，或条目编号重复"));
        }
    }
    Ok(())
}

fn installed(db: &Connection) -> Result<Option<Plugin>> {
    let content: Option<String> = db.query_row("SELECT content FROM installed_plugins WHERE id = ?1", [ID], |row| row.get(0)).optional()?;
    Ok(content.map(|value| serde_json::from_str(&value)).transpose()?)
}

pub(super) fn reference_packs(db: &Connection) -> Result<Option<Vec<Value>>> {
    Ok(installed(db)?.map(|plugin| plugin.packs))
}

pub fn installed_plugins(projects: &Path) -> Result<Value> {
    let db = library_db(projects)?;
    Ok(json!(installed(&db)?.into_iter().map(|plugin| json!({
        "id":plugin.id,"name":plugin.name,"version":plugin.version,"packCount":plugin.packs.len(),
    })).collect::<Vec<_>>()))
}

pub fn change_reference_plugin(projects: &Path, expected: Option<i64>, value: &Value) -> Result<Value> {
    let mut db = library_db(projects)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current: Option<i64> = tx.query_row("SELECT version FROM installed_plugins WHERE id = ?1", [ID], |row| row.get(0)).optional()?;
    if current != expected { return Err(Error::Stale); }
    if value.is_null() {
        tx.execute("DELETE FROM installed_plugins WHERE id = ?1", [ID])?;
    } else {
        let candidate: Plugin = serde_json::from_value(value.clone()).map_err(|_| Error::Invalid("无法识别插件清单"))?;
        if candidate.id != ID || candidate.format != "taleweaver-plugin" || candidate.schema_version != 1
            || candidate.api_version != 1 || !label(&value["name"], 100) || !(1..=100).contains(&candidate.packs.len()) {
            return Err(Error::Invalid("插件格式或 API 版本不受支持"));
        }
        if candidate.version <= current.unwrap_or(0) { return Err(Error::Invalid("请选择较新版本的插件")); }
        let content = serde_json::to_string(&candidate)?;
        if content.len() > MAX_BYTES { return Err(Error::Invalid("插件安装包最多 6 MB")); }
        let mut seen = HashSet::new();
        for pack in &candidate.packs {
            validate_pack(pack)?;
            let id = pack["id"].as_str().unwrap_or_default();
            if !seen.insert(id) { return Err(Error::Invalid("插件内资料包标识重复")); }
            if tx.prepare("SELECT 1 FROM reference_packs WHERE id = ?1")?.exists([id])? {
                return Err(Error::Invalid("插件资料包与已导入的资料包标识冲突"));
            }
        }
        tx.execute("INSERT INTO installed_plugins VALUES (?1, ?2, ?3)
            ON CONFLICT(id) DO UPDATE SET version = excluded.version, content = excluded.content", params![ID, candidate.version, content])?;
    }
    tx.commit()?;
    installed_plugins(projects)
}
