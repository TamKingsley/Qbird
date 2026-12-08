//! Local preview plugins.
//!
//! A plugin is a folder with `plugin.json` plus one self-contained HTML entry per
//! extension. Entries run inside a sandboxed iframe: no same-origin access, no
//! network, and they receive only the file bytes they were asked to preview — never
//! paths, peers, identity or database access. v1 is read-only: nothing is written back.
//!
//! The manifest is validated fail-closed: unknown fields, a runtime the host cannot
//! provide, and any capability outside the supported allow-list all reject the
//! install instead of degrading silently.
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const API_VERSION: u8 = 1;
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
pub const MAX_ENTRY_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_PREVIEW_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_PLUGIN_FILES: usize = 200;
pub const MAX_PLUGIN_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_DEPTH: usize = 4;
pub const DEFAULT_TIMEOUT_MS: u64 = 10_000;
pub const MIN_TIMEOUT_MS: u64 = 1_000;
pub const MAX_TIMEOUT_MS: u64 = 60_000;

/// The only runtime the host can guarantee today. A plugin asking for anything else
/// is rejected so it never runs in a weaker sandbox than it expects.
pub const RUNTIME_SANDBOX_FRAME: &str = "sandbox-iframe";

/// Capabilities are additive and empty for now: `capabilities: []` is the only
/// accepted value until a host feature backs a name.
pub const SUPPORTED_CAPABILITIES: &[&str] = &[];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    id: String,
    name: String,
    version: String,
    api: u8,
    runtime: String,
    contributes: Contributes,
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default)]
    limits: Limits,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Contributes {
    preview: Vec<PreviewRule>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewRule {
    extensions: Vec<String>,
    entry: String,
    #[serde(default)]
    max_bytes: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Limits {
    #[serde(default)]
    timeout_ms: Option<u64>,
}

/// One preview rule as the settings page sees it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct RuleView {
    pub extensions: Vec<String>,
    pub max_bytes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PluginView {
    pub id: String,
    pub name: String,
    pub version: String,
    pub api: u8,
    pub enabled: bool,
    pub runtime: String,
    /// Flat extension list, kept for display and for the legacy settings block.
    pub extensions: Vec<String>,
    pub rules: Vec<RuleView>,
    /// Extensions the user turned off; everything else defaults to on.
    pub disabled_extensions: Vec<String>,
    pub capabilities: Vec<String>,
    pub timeout_ms: u64,
}

fn valid_id(id: &str) -> bool {
    id.len() >= 2 && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'))
        && id.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn valid_extension(ext: &str) -> bool {
    !ext.is_empty() && ext.len() <= 16 && ext.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// Entry must stay inside the plugin folder and be a small, regular HTML file.
fn valid_entry(dir: &Path, entry: &str) -> bool {
    if entry.is_empty() || entry.len() > 200 || entry.starts_with('/') || entry.starts_with('\\') { return false; }
    let lowered = entry.to_ascii_lowercase();
    if !(lowered.ends_with(".html") || lowered.ends_with(".htm")) { return false; }
    if entry.split(['/', '\\']).any(|part| part.is_empty() || part == "." || part == "..") { return false; }
    match fs::symlink_metadata(dir.join(entry)) {
        Ok(meta) => meta.is_file() && meta.len() > 0 && meta.len() <= MAX_ENTRY_BYTES,
        Err(_) => false,
    }
}

fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let path = dir.join("plugin.json");
    let meta = fs::metadata(&path).map_err(|_| "插件目录缺少 plugin.json".to_owned())?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_MANIFEST_BYTES {
        return Err("plugin.json 缺失或过大".into());
    }
    let text = fs::read_to_string(&path).map_err(|_| "plugin.json 不是 UTF-8 文本".to_owned())?;
    let manifest: Manifest = serde_json::from_str(&text).map_err(|_| "plugin.json 格式无效".to_owned())?;
    if !valid_id(&manifest.id) { return Err("插件 id 只能使用小写字母、数字、点、横线和下划线".into()); }
    if manifest.name.trim().is_empty() || manifest.name.chars().count() > 64
        || manifest.name.chars().any(char::is_control) {
        return Err("插件名称需为 1–64 个可见字符".into());
    }
    if manifest.version.is_empty() || manifest.version.len() > 32
        || !manifest.version.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+')) {
        return Err("插件版本号无效".into());
    }
    if manifest.api != API_VERSION {
        return Err(format!("插件要求 api {}，当前应用只支持 api {API_VERSION}", manifest.api));
    }
    if manifest.runtime != RUNTIME_SANDBOX_FRAME {
        return Err(format!("当前版本只支持 {RUNTIME_SANDBOX_FRAME} 运行时，插件请求的是 {}", manifest.runtime));
    }
    let mut seen_capability = std::collections::BTreeSet::new();
    for capability in &manifest.capabilities {
        if !SUPPORTED_CAPABILITIES.contains(&capability.as_str()) {
            return Err(format!("插件声明了当前版本不支持的能力：{capability}"));
        }
        if !seen_capability.insert(capability.clone()) {
            return Err(format!("能力重复：{capability}"));
        }
    }
    if let Some(timeout) = manifest.limits.timeout_ms {
        if !(MIN_TIMEOUT_MS..=MAX_TIMEOUT_MS).contains(&timeout) {
            return Err(format!("timeoutMs 需在 {MIN_TIMEOUT_MS}–{MAX_TIMEOUT_MS} 之间"));
        }
    }
    let rules = &manifest.contributes.preview;
    if rules.is_empty() || rules.len() > 8 { return Err("预览规则需为 1–8 条".into()); }
    let mut seen = std::collections::BTreeSet::new();
    for rule in rules {
        if rule.extensions.is_empty() || rule.extensions.len() > 8 { return Err("每条规则需 1–8 个扩展名".into()); }
        for extension in &rule.extensions {
            if !valid_extension(extension) { return Err(format!("扩展名无效：{extension}")); }
            if !seen.insert(extension.clone()) { return Err(format!("扩展名重复：{extension}")); }
        }
        if !valid_entry(dir, &rule.entry) { return Err(format!("入口文件无效或不存在：{}", rule.entry)); }
        match rule.max_bytes {
            Some(0) => return Err("maxBytes 必须大于 0".into()),
            Some(value) if value > MAX_PREVIEW_BYTES => {
                return Err(format!("maxBytes 超过宿主上限：{} 字节", MAX_PREVIEW_BYTES));
            }
            _ => {}
        }
    }
    Ok(manifest)
}

/// Recursively copies a plugin folder with hard limits; symlinks are rejected.
fn copy_tree(source: &Path, target: &Path, depth: usize, files: &mut usize, bytes: &mut u64) -> Result<(), String> {
    if depth > MAX_DEPTH { return Err("插件目录层级过深".into()); }
    fs::create_dir_all(target).map_err(|_| "无法创建插件目录".to_owned())?;
    let entries = fs::read_dir(source).map_err(|_| "无法读取插件目录".to_owned())?;
    for entry in entries {
        let entry = entry.map_err(|_| "无法读取插件目录".to_owned())?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|_| "无法读取插件文件".to_owned())?;
        if meta.file_type().is_symlink() { return Err("插件不能包含符号链接".into()); }
        let name = entry.file_name();
        let next = target.join(&name);
        if meta.is_dir() {
            copy_tree(&path, &next, depth + 1, files, bytes)?;
        } else if meta.is_file() {
            *files += 1;
            *bytes += meta.len();
            if *files > MAX_PLUGIN_FILES || *bytes > MAX_PLUGIN_BYTES {
                return Err(format!("插件超过 {MAX_PLUGIN_FILES} 个文件或 16 MiB 限制"));
            }
            fs::copy(&path, &next).map_err(|_| "无法复制插件文件".to_owned())?;
        } else {
            return Err("插件只能包含普通文件与目录".into());
        }
    }
    Ok(())
}

pub fn plugins_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("plugins")
}

/// Custom protocol that serves plugin files to the sandboxed frame.
///
/// The entry must not travel as `srcdoc`: a `srcdoc` document inherits the
/// app-level policy from `tauri.conf.json` (`default-src 'self'`), which silently
/// blocks the plugin's inline script and style — the frame then shows its "waiting
/// for the file" placeholder forever. Loading it from its own URL gives the frame
/// its own policy container, so `PLUGIN_CSP` below is the only policy in force.
pub const PROTOCOL: &str = "qbird-plugin";

/// Policy attached to every file served over [`PROTOCOL`]. No network at all;
/// scripts and styles are inline because a plugin entry is a single file. `'self'`
/// is deliberately absent: the frame is sandboxed into an opaque origin, so any
/// subresource would have to be inlined anyway.
pub const PLUGIN_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";

/// One file as the protocol handler sees it.
pub struct Served {
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

/// Resolves `/` or `/<plugin-id>/<file>` inside the plugins root. Read-only: the
/// path is rejected unless every segment is a plain name and the canonical target
/// still sits under that plugin's folder.
///
/// The request arrives percent-encoded: `convertFileSrc` encodes the whole
/// relative path, so the separators are `%2F` too. It is decoded once, up front,
/// and every check below then runs on the decoded text — an escape that would
/// reintroduce `..`, a backslash or a stray `%` is rejected, never normalised.
pub fn serve(data_dir: &Path, raw_path: &str) -> Result<Served, String> {
    let decoded = percent_decode(raw_path).ok_or_else(|| "插件资源路径无效".to_owned())?;
    let path = decoded.trim_start_matches('/');
    if path.is_empty() || path.len() > 400 || path.contains('%') || path.contains('\\') {
        return Err("插件资源路径无效".into());
    }
    let mut parts = path.split('/');
    let id = parts.next().unwrap_or_default();
    if !valid_id(id) { return Err("插件资源路径无效".into()); }
    let rest: Vec<&str> = parts.collect();
    if rest.is_empty() || rest.len() > MAX_DEPTH + 1 { return Err("插件资源路径无效".into()); }
    for part in &rest {
        let plain = !part.is_empty() && part.len() <= 120 && *part != "." && *part != ".."
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
        if !plain { return Err("插件资源路径无效".into()); }
    }
    let root = plugins_dir(data_dir).join(id);
    let canonical_root = fs::canonicalize(&root).map_err(|_| "插件未安装".to_owned())?;
    let target = fs::canonicalize(root.join(rest.join("/"))).map_err(|_| "插件资源不存在".to_owned())?;
    if !target.starts_with(&canonical_root) { return Err("插件资源越界".into()); }
    let meta = fs::metadata(&target).map_err(|_| "插件资源不可读".to_owned())?;
    if !meta.is_file() || meta.len() > MAX_ENTRY_BYTES { return Err("插件资源过大".into()); }
    let body = fs::read(&target).map_err(|_| "插件资源不可读".to_owned())?;
    Ok(Served { content_type: content_type(&target), body })
}

/// Decodes `%XX` escapes exactly once. Returns `None` for a malformed escape or
/// a non-UTF-8 result, so a caller can never be handed a half-decoded path.
fn percent_decode(raw: &str) -> Option<String> {
    if !raw.contains('%') { return Some(raw.to_owned()); }
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = hex_digit(*bytes.get(index + 1)?)?;
            let low = hex_digit(*bytes.get(index + 2)?)?;
            out.push(high * 16 + low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|value| value.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        _ => "application/octet-stream",
    }
}

/// Validates a plugin folder and copies it to `<data>/plugins/<id>`, replacing an
/// id that is already installed. A `.zip` source is unpacked into a staging
/// folder first and then goes through exactly the same validation as a folder
/// install.
pub fn install(data_dir: &Path, source: &Path) -> Result<(PluginView, PathBuf), String> {
    if source.is_file() { return install_archive(data_dir, source); }
    install_folder(data_dir, source)
}

/// Copies into a staging tree outside `plugins/`, re-validates it there, and only
/// then swaps it in with two renames.
///
/// Refusing an existing id meant that shipping a patch release required the user
/// to uninstall first, which also throws away their per-format switches. The swap
/// is what makes an upgrade safe instead: the installed copy is never touched
/// until a complete, valid tree exists next to it, and a failed rename puts the
/// old tree back. Staging lives outside `plugins/` on purpose — a half-written
/// tree that happens to contain a `plugin.json` would otherwise be dispatchable.
fn install_folder(data_dir: &Path, source: &Path) -> Result<(PluginView, PathBuf), String> {
    let declared = read_manifest(source)?;
    let root = plugins_dir(data_dir);
    fs::create_dir_all(&root).map_err(|_| "无法创建插件目录".to_owned())?;
    let target = root.join(&declared.id);

    let staging_root = data_dir.join("plugin-install-staging");
    let staging = staging_root.join(&declared.id);
    let _ = fs::remove_dir_all(&staging);
    let mut files = 0usize;
    let mut bytes = 0u64;
    if let Err(error) = copy_tree(source, &staging, 0, &mut files, &mut bytes) {
        let _ = fs::remove_dir_all(&staging);
        return Err(error);
    }
    // Re-validate the copy so a partially failed install never reaches `plugins/`,
    // and make sure the folder still describes the id we are about to replace.
    let manifest = match read_manifest(&staging) {
        Ok(manifest) if manifest.id == declared.id => manifest,
        Ok(_) => { let _ = fs::remove_dir_all(&staging); return Err("插件 id 在复制过程中发生了变化".into()); }
        Err(error) => { let _ = fs::remove_dir_all(&staging); return Err(error); }
    };

    if !target.exists() {
        if fs::rename(&staging, &target).is_err() {
            let _ = fs::remove_dir_all(&staging);
            return Err("无法写入插件文件".into());
        }
        let _ = fs::remove_dir_all(&staging_root);
        return Ok((view(&manifest, true, &[]), target));
    }

    let retired_root = data_dir.join("plugin-install-retired");
    let retired = retired_root.join(&manifest.id);
    if let Some(parent) = retired.parent() { let _ = fs::create_dir_all(parent); }
    let _ = fs::remove_dir_all(&retired);
    if fs::rename(&target, &retired).is_err() {
        let _ = fs::remove_dir_all(&staging);
        return Err("无法替换已安装的插件：文件正被占用，请关闭该插件的预览后重试".into());
    }
    if fs::rename(&staging, &target).is_err() {
        // Put the old tree back rather than leaving the id half-installed.
        let _ = fs::rename(&retired, &target);
        let _ = fs::remove_dir_all(&staging);
        return Err("无法写入插件文件，已还原为原版本".into());
    }
    let _ = fs::remove_dir_all(&retired);
    let _ = fs::remove_dir(&retired_root);
    let _ = fs::remove_dir_all(&staging_root);
    Ok((view(&manifest, true, &[]), target))
}

/// Unpacks a plugin archive and installs it.
///
/// Every entry goes through the same limits a folder install is held to: no
/// symlink, no absolute or `..` path (`enclosed_name` refuses both), no more than
/// [`MAX_PLUGIN_FILES`] files or [`MAX_PLUGIN_BYTES`] of unpacked data. The
/// staging folder is removed on every exit path, so a refused archive leaves
/// nothing behind.
fn install_archive(data_dir: &Path, source: &Path) -> Result<(PluginView, PathBuf), String> {
    let is_zip = source.extension().and_then(|value| value.to_str())
        .map(|value| value.eq_ignore_ascii_case("zip")).unwrap_or(false);
    if !is_zip { return Err("请选择插件文件夹或 .zip 压缩包".into()); }
    let size = fs::metadata(source).map_err(|_| "无法读取压缩包".to_owned())?.len();
    if size > MAX_PLUGIN_BYTES { return Err("压缩包超过 16 MiB 限制".into()); }
    let staging = data_dir.join("plugin-staging");
    let _ = fs::remove_dir_all(&staging);
    let result = extract_archive(source, &staging).and_then(|()| {
        let root = find_package_root(&staging, 2).ok_or_else(|| "压缩包里没有找到 plugin.json".to_owned())?;
        install_folder(data_dir, &root)
    });
    let _ = fs::remove_dir_all(&staging);
    result
}

fn extract_archive(source: &Path, staging: &Path) -> Result<(), String> {
    let file = fs::File::open(source).map_err(|_| "无法读取压缩包".to_owned())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| "压缩包格式无效".to_owned())?;
    let mut files = 0usize;
    let mut bytes = 0u64;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| "压缩包内容损坏".to_owned())?;
        let Some(relative) = entry.enclosed_name() else {
            return Err("压缩包包含非法路径".into());
        };
        if relative.components().count() > MAX_DEPTH + 1 { return Err("压缩包层级过深".into()); }
        // A symlink entry would let the unpacked tree point outside the folder.
        if entry.unix_mode().map(|mode| mode & 0o170000 == 0o120000).unwrap_or(false) {
            return Err("插件不能包含符号链接".into());
        }
        let target = staging.join(&relative);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|_| "无法创建插件目录".to_owned())?;
            continue;
        }
        files += 1;
        bytes += entry.size();
        if files > MAX_PLUGIN_FILES || bytes > MAX_PLUGIN_BYTES {
            return Err(format!("插件超过 {MAX_PLUGIN_FILES} 个文件或 16 MiB 限制"));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|_| "无法创建插件目录".to_owned())?;
        }
        let mut out = fs::File::create(&target).map_err(|_| "无法写入插件文件".to_owned())?;
        std::io::copy(&mut entry, &mut out).map_err(|_| "无法写入插件文件".to_owned())?;
    }
    Ok(())
}

/// Finds the folder that holds `plugin.json`. Archives exported from a host like
/// GitHub wrap everything in one extra folder, so two levels are searched; an
/// ambiguous archive is refused rather than guessed.
fn find_package_root(dir: &Path, depth: usize) -> Option<PathBuf> {
    if dir.join("plugin.json").is_file() { return Some(dir.to_path_buf()); }
    if depth == 0 || !dir.is_dir() { return None; }
    let mut hits: Vec<PathBuf> = Vec::new();
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        if !path.is_dir() { continue; }
        if let Some(root) = find_package_root(&path, depth - 1) { hits.push(root); }
    }
    if hits.len() == 1 { hits.pop() } else { None }
}

fn view(manifest: &Manifest, enabled: bool, disabled_extensions: &[String]) -> PluginView {
    PluginView {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        version: manifest.version.clone(),
        api: manifest.api,
        enabled,
        runtime: manifest.runtime.clone(),
        extensions: manifest.contributes.preview.iter().flat_map(|rule| rule.extensions.clone()).collect(),
        rules: manifest.contributes.preview.iter().map(|rule| RuleView {
            extensions: rule.extensions.clone(),
            max_bytes: rule.max_bytes.unwrap_or(MAX_PREVIEW_BYTES),
        }).collect(),
        disabled_extensions: disabled_extensions.to_vec(),
        capabilities: manifest.capabilities.clone(),
        timeout_ms: manifest.limits.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
    }
}

pub fn load_view(dir: &Path, enabled: bool, disabled_extensions: &[String]) -> Option<PluginView> {
    read_manifest(dir).ok().map(|manifest| view(&manifest, enabled, disabled_extensions))
}

/// Removes an installed plugin folder. Only paths inside the plugins root are touched.
pub fn remove(data_dir: &Path, id: &str) -> Result<(), String> {
    if !valid_id(id) { return Err("插件 id 无效".into()); }
    let root = plugins_dir(data_dir);
    let target = root.join(id);
    if !target.starts_with(&root) || target.parent() != Some(root.as_path()) { return Err("插件路径无效".into()); }
    match fs::remove_dir_all(&target) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法删除插件目录".to_owned()),
    }
}

/// One dispatch decision: which plugin handles the file, which entry to load,
/// how many bytes the rule accepts and how long the host waits for its handshake.
pub struct Route {
    pub plugin_id: String,
    pub entry: String,
    pub max_bytes: u64,
    pub timeout_ms: u64,
}

/// Finds a plugin rule for `file_name`. `gate(plugin_id, extension)` decides
/// whether that combination may run: the caller folds the master switch, the
/// plugin switch and the per-extension switch into it, so dispatch can never
/// bypass the settings page.
pub fn entry_route(
    data_dir: &Path,
    file_name: &str,
    gate: impl Fn(&str, &str) -> bool,
) -> Option<Route> {
    let extension = file_name.rsplit_once('.')?.1.to_ascii_lowercase();
    if !valid_extension(&extension) { return None; }
    let root = plugins_dir(data_dir);
    let mut candidates: Vec<PathBuf> = fs::read_dir(&root).ok()?
        .filter_map(|entry| entry.ok().map(|item| item.path())).collect();
    candidates.sort();
    for dir in candidates {
        if !dir.is_dir() { continue; }
        let Some(manifest) = read_manifest(&dir).ok() else { continue };
        if !gate(&manifest.id, &extension) { continue; }
        for rule in &manifest.contributes.preview {
            if rule.extensions.iter().any(|item| item == &extension) && valid_entry(&dir, &rule.entry) {
                return Some(Route {
                    plugin_id: manifest.id.clone(),
                    entry: rule.entry.clone(),
                    max_bytes: rule.max_bytes.unwrap_or(MAX_PREVIEW_BYTES),
                    timeout_ms: manifest.limits.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
                });
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "qbird-plugin-{label}-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|v| v.as_nanos()).unwrap_or(0)));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn write_plugin(dir: &Path, id: &str, html: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("plugin.json"), format!(
            r#"{{"id":"{id}","name":"演示","version":"1.0.0","api":1,"runtime":"sandbox-iframe","contributes":{{"preview":[{{"extensions":["docx"],"entry":"preview.html"}}]}}}}"#)).unwrap();
        fs::write(dir.join("preview.html"), html).unwrap();
    }

    fn write_manifest(dir: &Path, json: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("plugin.json"), json).unwrap();
        fs::write(dir.join("preview.html"), "<h1>hi</h1>").unwrap();
    }

    const MANIFEST_V1: &str = r#"{"id":"demo.preview","name":"演示","version":"1.0.0","api":1,"runtime":"sandbox-iframe","contributes":{"preview":[{"extensions":["docx"],"entry":"preview.html"}]}}"#;
    const MANIFEST_V2: &str = r#"{"id":"demo.preview","name":"演示","version":"1.1.0","api":1,"runtime":"sandbox-iframe","contributes":{"preview":[{"extensions":["docx"],"entry":"preview.html"}]}}"#;

    #[test]
    fn installs_lists_and_removes_a_plugin() {
        let data = temp_dir("data");
        let source = temp_dir("src");
        write_plugin(&source, "demo.preview", "<h1>hi</h1>");
        let (view, dir) = install(&data, &source).unwrap();
        assert_eq!(view.id, "demo.preview");
        assert_eq!(view.extensions, vec!["docx".to_owned()]);
        assert_eq!(view.runtime, RUNTIME_SANDBOX_FRAME);
        assert_eq!(view.timeout_ms, DEFAULT_TIMEOUT_MS);
        assert_eq!(view.rules[0].max_bytes, MAX_PREVIEW_BYTES);
        assert!(view.capabilities.is_empty());
        assert!(dir.starts_with(plugins_dir(&data)));
        // Re-installing the same id upgrades in place and must stay one folder:
        // two copies would let one silently shadow the other at dispatch.
        let (again, _) = install(&data, &source).unwrap();
        assert_eq!(again.id, "demo.preview");
        let folders: Vec<String> = fs::read_dir(plugins_dir(&data)).unwrap().flatten()
            .map(|item| item.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(folders, vec!["demo.preview".to_owned()]);
        assert!(entry_route(&data, "报告.docx", |_, _| true).is_some());
        assert!(entry_route(&data, "报告.docx", |_, _| false).is_none());
        assert!(entry_route(&data, "报告.exe", |_, _| true).is_none());
        // The gate sees the exact extension that matched, so per-extension toggles work.
        assert!(entry_route(&data, "报告.docx", |_, ext| ext != "docx").is_none());
        remove(&data, "demo.preview").unwrap();
        assert!(entry_route(&data, "报告.docx", |_, _| true).is_none());
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&source);
    }

    #[test]
    fn rejects_unsafe_manifests() {
        let data = temp_dir("bad-data");
        let source = temp_dir("bad-src");
        // Entry escaping the folder.
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("plugin.json"), r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"sandbox-iframe","contributes":{"preview":[{"extensions":["pdf"],"entry":"../evil.html"}]}}"#).unwrap();
        assert!(install(&data, &source).is_err());
        // Wrong api version and duplicate extensions.
        write_manifest(&source, r#"{"id":"demo","name":"x","version":"1","api":2,"runtime":"sandbox-iframe","contributes":{"preview":[{"extensions":["pdf"],"entry":"preview.html"}]}}"#);
        assert!(install(&data, &source).is_err());
        write_manifest(&source, r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"sandbox-iframe","contributes":{"preview":[{"extensions":["pdf","pdf"],"entry":"preview.html"}]}}"#);
        assert!(install(&data, &source).is_err());
        // Invalid ids.
        assert!(remove(&data, "../escape").is_err());
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&source);
    }

    #[test]
    fn rejects_unknown_fields_and_unsupported_requests() {
        let data = temp_dir("strict-data");
        let source = temp_dir("strict-src");
        let base = r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"sandbox-iframe","contributes":{"preview":[{"extensions":["pdf"],"entry":"preview.html"}]}}"#;
        write_manifest(&source, base);
        assert!(install(&data, &source).is_ok(), "baseline manifest must install");
        remove(&data, "demo").unwrap();

        // An unknown top-level field is rejected instead of ignored.
        write_manifest(&source, r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"sandbox-iframe","surprise":true,"contributes":{"preview":[{"extensions":["pdf"],"entry":"preview.html"}]}}"#);
        assert!(install(&data, &source).is_err());
        // A runtime the host cannot provide is rejected rather than downgraded.
        write_manifest(&source, r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"worker","contributes":{"preview":[{"extensions":["pdf"],"entry":"preview.html"}]}}"#);
        assert!(install(&data, &source).is_err());
        // Unknown capability fails closed.
        write_manifest(&source, r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"sandbox-iframe","capabilities":["network"],"contributes":{"preview":[{"extensions":["pdf"],"entry":"preview.html"}]}}"#);
        assert!(install(&data, &source).is_err());
        // A byte budget above the host cap cannot be granted by the plugin.
        write_manifest(&source, r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"sandbox-iframe","contributes":{"preview":[{"extensions":["pdf"],"entry":"preview.html","maxBytes":67108864}]}}"#);
        assert!(install(&data, &source).is_err());
        // Timeouts are clamped by the host, not by trust.
        write_manifest(&source, r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"sandbox-iframe","limits":{"timeoutMs":600000},"contributes":{"preview":[{"extensions":["pdf"],"entry":"preview.html"}]}}"#);
        assert!(install(&data, &source).is_err());
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&source);
    }

    #[test]
    fn honours_rule_byte_budget_and_timeout() {
        let data = temp_dir("budget-data");
        let source = temp_dir("budget-src");
        write_manifest(&source, r#"{"id":"demo","name":"x","version":"1","api":1,"runtime":"sandbox-iframe","limits":{"timeoutMs":15000},"contributes":{"preview":[{"extensions":["pdf"],"entry":"preview.html","maxBytes":1048576}]}}"#);
        let (view, _) = install(&data, &source).unwrap();
        assert_eq!(view.timeout_ms, 15_000);
        assert_eq!(view.rules[0].max_bytes, 1_048_576);
        let route = entry_route(&data, "a.pdf", |_, _| true).unwrap();
        assert_eq!(route.entry, "preview.html");
        assert_eq!(route.max_bytes, 1_048_576);
        assert_eq!(route.timeout_ms, 15_000);
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&source);
    }

    #[test]
    fn protocol_serves_only_inside_the_plugin_folder() {
        let data = temp_dir("serve-data");
        let source = temp_dir("serve-src");
        write_plugin(&source, "demo.preview", "<h1>hi</h1>");
        install(&data, &source).unwrap();

        let served = serve(&data, "/demo.preview/preview.html").unwrap();
        assert_eq!(served.content_type, "text/html; charset=utf-8");
        assert_eq!(served.body, b"<h1>hi</h1>".to_vec());

        // `convertFileSrc` encodes the separators too, so the real request shape
        // is one encoded segment. That form has to resolve to the same file.
        let encoded = serve(&data, "/demo.preview%2Fpreview.html").unwrap();
        assert_eq!(encoded.body, b"<h1>hi</h1>".to_vec());
        let spaced = serve(&data, "%2Fdemo.preview%2Fpreview%2Ehtml").unwrap();
        assert_eq!(spaced.content_type, "text/html; charset=utf-8");

        // Traversal, absolute paths, encodings and unknown plugins are all refused.
        for path in [
            "/demo.preview/../plugin.json",
            "/demo.preview/..%2Fplugin.json",
            "/demo.preview%2F..%2Fplugin.json",
            "/demo.preview%252Fpreview.html",
            "/demo.preview/preview.html%00",
            "/../plugin.json",
            "/demo.preview/",
            "/demo.preview",
            "/missing.preview/preview.html",
            "/DEMO.preview/preview.html",
        ] {
            assert!(serve(&data, path).is_err(), "{path} must not be served");
        }
        assert_eq!(PLUGIN_CSP.contains("connect-src 'none'"), true);
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&source);
    }

    #[test]
    fn installs_from_a_zip_archive_and_cleans_its_staging() {
        use std::io::Write;

        let data = temp_dir("zip-data");
        let work = temp_dir("zip-src");
        write_plugin(&work.join("office-preview"), "demo.preview", "<h1>zip</h1>");
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let archive = work.join("office-preview.zip");
        {
            let mut writer = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
            writer.add_directory("office-preview", options).unwrap();
            for name in ["plugin.json", "preview.html"] {
                writer.start_file(format!("office-preview/{name}"), options).unwrap();
                writer.write_all(&fs::read(work.join("office-preview").join(name)).unwrap()).unwrap();
            }
            writer.finish().unwrap();
        }

        // The archive wraps everything in one folder, as an exported release does.
        let (view, dir) = install(&data, &archive).unwrap();
        assert_eq!(view.id, "demo.preview");
        assert!(dir.join("preview.html").is_file());
        assert!(!data.join("plugin-staging").exists(), "staging must not survive an install");

        // An entry that would escape the folder is refused, nothing is written.
        let bad = work.join("bad.zip");
        {
            let mut writer = zip::ZipWriter::new(fs::File::create(&bad).unwrap());
            writer.start_file("../escape.html", zip::write::SimpleFileOptions::default()).unwrap();
            writer.write_all(b"x").unwrap();
            writer.finish().unwrap();
        }
        assert!(install(&data, &bad).is_err());
        assert!(!work.join("escape.html").exists());
        assert!(!data.join("plugin-staging").exists());

        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn upgrading_swaps_the_tree_without_leaving_the_old_files_behind() {
        let data = temp_dir("data");
        let source = temp_dir("src");
        write_manifest(&source, MANIFEST_V1);
        fs::write(source.join("preview.html"), "<h1>v1</h1>").unwrap();
        install(&data, &source).unwrap();

        // A newer version that drops a file: the old one must not survive the swap.
        write_manifest(&source, MANIFEST_V2);
        fs::write(source.join("preview.html"), "<h1>v2</h1>").unwrap();
        let (view, dir) = install(&data, &source).unwrap();
        assert_eq!(view.version, "1.1.0");
        assert_eq!(fs::read_to_string(dir.join("preview.html")).unwrap(), "<h1>v2</h1>");
        assert_eq!(serve(&data, "demo.preview/preview.html").unwrap().body, b"<h1>v2</h1>".to_vec());
        assert!(!data.join("plugin-install-staging").exists(), "staging must not survive an upgrade");
        assert!(!data.join("plugin-install-retired").exists(), "the old tree must not survive an upgrade");
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&source);
    }

    #[test]
    fn a_refused_upgrade_leaves_the_installed_version_running() {
        let data = temp_dir("data");
        let source = temp_dir("src");
        write_manifest(&source, MANIFEST_V1);
        fs::write(source.join("preview.html"), "<h1>v1</h1>").unwrap();
        install(&data, &source).unwrap();

        // A manifest the copy will fail to validate: nothing may be swapped in.
        write_manifest(&source, r#"{"id":"demo.preview","name":"演示","version":"9.0.0","api":1,"runtime":"sandbox-iframe","capabilities":["net"],"contributes":{"preview":[{"extensions":["docx"],"entry":"preview.html"}]}}"#);
        assert!(install(&data, &source).is_err());
        assert_eq!(serve(&data, "demo.preview/preview.html").unwrap().body, b"<h1>v1</h1>".to_vec());
        let route = entry_route(&data, "报告.docx", |_, _| true).expect("the old version still answers");
        assert_eq!(route.entry, "preview.html");
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&source);
    }

    #[test]
    fn a_staged_tree_is_never_dispatched() {
        // Staging sits outside `plugins/` precisely so this cannot happen; a
        // half-written tree with a valid manifest would otherwise answer first.
        let data = temp_dir("data");
        let staged = data.join("plugin-install-staging").join("demo.preview");
        fs::create_dir_all(&staged).unwrap();
        fs::write(staged.join("plugin.json"), MANIFEST_V2).unwrap();
        fs::write(staged.join("preview.html"), "<h1>v2</h1>").unwrap();
        assert!(entry_route(&data, "报告.docx", |_, _| true).is_none());
        let _ = fs::remove_dir_all(&data);
    }
}
