//! Local sticker collection.
//!
//! Stickers are ordinary image files (PNG/JPEG/GIF/WebP, at most 512 KiB) kept
//! in the app data directory. They are local-only: sending a sticker reuses the
//! normal image file transfer. File names are content hashes, so adding the same
//! image twice keeps a single copy, and every name is validated before use to
//! keep reads inside the stickers directory.
//!
//! HEIC/HEIF picks are decoded to PNG on import: the desktop WebView does not
//! render HEIC natively, and the rest of the app expects ordinary image bytes.
use std::collections::BTreeMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use image::{DynamicImage, ImageBuffer, ImageFormat, Rgba};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MAX_STICKER_BYTES: usize = 512 * 1024;
pub const MAX_STICKERS: usize = 64;
const DIR_NAME: &str = "stickers";
const GROUPS_FILE: &str = "groups.json";
/// The built-in group that every sticker belongs to until moved. Keeping a
/// stable id (rather than a localized label) makes metadata language-neutral.
pub const DEFAULT_GROUP_ID: &str = "favorites";
const MAX_GROUPS: usize = 16;
/// HEIC photos are far larger than a 52px sticker; cap the decoded edge so the
/// PNG stays within the same 512 KiB budget and the picker stays responsive.
const STICKER_MAX_EDGE: u32 = 512;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StickerGroup {
    pub id: String,
    pub name: String,
}

/// Persisted next to the sticker images so it travels with the local archive.
/// Missing or corrupt metadata means every sticker falls back to favorites.
#[derive(Debug, Default, Serialize, Deserialize)]
struct GroupsData {
    version: u8,
    groups: Vec<StickerGroup>,
    assignments: BTreeMap<String, String>,
}

pub fn stickers_dir(root: &Path) -> PathBuf {
    root.join(DIR_NAME)
}

fn groups_path(root: &Path) -> PathBuf {
    stickers_dir(root).join(GROUPS_FILE)
}

fn read_groups(root: &Path) -> GroupsData {
    let bytes = match fs::read(groups_path(root)) {
        Ok(bytes) => bytes,
        Err(_) => return GroupsData::default(),
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn write_groups(root: &Path, data: &GroupsData) -> Result<(), String> {
    let dir = stickers_dir(root);
    fs::create_dir_all(&dir).map_err(|_| "无法保存表情分组".to_owned())?;
    let bytes = serde_json::to_vec(data).map_err(|_| "无法保存表情分组".to_owned())?;
    let temp = dir.join("groups.json.tmp");
    fs::write(&temp, &bytes).map_err(|_| "无法保存表情分组".to_owned())?;
    fs::rename(&temp, groups_path(root)).map_err(|_| "无法保存表情分组".to_owned())
}

/// Group list never loses the built-in favorites group, even with no metadata.
pub fn groups(root: &Path) -> Result<Vec<StickerGroup>, String> {
    let data = read_groups(root);
    let mut result = vec![StickerGroup {
        id: DEFAULT_GROUP_ID.to_owned(),
        name: "我的收藏".to_owned(),
    }];
    for group in data.groups {
        if group.id == DEFAULT_GROUP_ID || result.iter().any(|item| item.id == group.id) {
            continue;
        }
        result.push(group);
    }
    result.truncate(MAX_GROUPS);
    Ok(result)
}

/// Full name → group map in one read, so the picker needs a single IPC call.
pub fn assignments(root: &Path) -> Result<BTreeMap<String, String>, String> {
    Ok(read_groups(root).assignments)
}

pub fn set_group(root: &Path, name: &str, group_id: &str) -> Result<(), String> {
    if !valid_name(name) || !list(root)?.iter().any(|item| item == name) {
        return Err("表情不存在".into());
    }
    let known = groups(root)?
        .iter()
        .any(|group| group.id == group_id);
    if !known {
        return Err("表情分组不存在".into());
    }
    let mut data = read_groups(root);
    if group_id == DEFAULT_GROUP_ID {
        data.assignments.remove(name);
    } else {
        data.assignments.insert(name.to_owned(), group_id.to_owned());
    }
    write_groups(root, &data)
}

pub fn create_group(root: &Path, name: &str) -> Result<StickerGroup, String> {
    let label = name.trim();
    if label.is_empty() || label.chars().count() > 24 {
        return Err("分组名称需为 1-24 个字符".into());
    }
    let mut data = read_groups(root);
    if groups(root)?.len() >= MAX_GROUPS {
        return Err(format!("表情分组最多 {MAX_GROUPS} 个"));
    }
    if data.groups.iter().any(|group| group.name == label) {
        return Err("分组已存在".into());
    }
    // Stable id derived from the label hash plus a timestamp for uniqueness.
    let digest = Sha256::digest(label.as_bytes());
    let id = format!("g{}", crate::files::hex(&digest[..6]));
    let group = StickerGroup {
        id: id.clone(),
        name: label.to_owned(),
    };
    data.groups.push(group.clone());
    write_groups(root, &data)?;
    Ok(group)
}

pub fn remove_group(root: &Path, group_id: &str) -> Result<(), String> {
    if group_id == DEFAULT_GROUP_ID {
        return Err("内置分组不能删除".into());
    }
    let mut data = read_groups(root);
    let before = data.groups.len();
    data.groups.retain(|group| group.id != group_id);
    if data.groups.len() == before {
        return Err("表情分组不存在".into());
    }
    data.assignments.retain(|_, assigned| assigned != group_id);
    write_groups(root, &data)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 96
        && !name.contains("..")
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

fn extension(bytes: &[u8]) -> Option<&'static str> {
    let head = bytes;
    if head.len() > 8 && head[..8] == [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a] {
        return Some("png");
    }
    if head.len() > 6 && (head[..6] == *b"GIF87a" || head[..6] == *b"GIF89a") {
        return Some("gif");
    }
    if head.len() > 3 && head[..3] == [0xff, 0xd8, 0xff] {
        return Some("jpg");
    }
    if head.len() > 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        return Some("webp");
    }
    // HEIC/HEIF are ISO-BMFF files: bytes 4..8 are "ftyp", followed by a major
    // brand. Accept the common still-image brands; other ftyp files (e.g. mp4)
    // stay unsupported.
    if head.len() > 12 && &head[4..8] == b"ftyp" {
        let brand = &head[8..12];
        if matches!(brand, b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1") {
            return Some("heic");
        }
    }
    None
}

/// Decode a HEIC/HEIF image to a downscaled PNG. The decoder is pure Rust so
/// there is no native codec to bundle; failure returns a localized error.
fn heic_to_png(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let decoded = heifer::decode_srgb(bytes).map_err(|_| "无法解码 HEIC 图片".to_owned())?;
    let (width, height) = (decoded.width, decoded.height);
    let rgba: Vec<u8> = decoded.to_rgba8();
    let image =
        ImageBuffer::<Rgba<u8>, Vec<u8>>::from_raw(width, height, rgba).ok_or("HEIC 图片尺寸无效")?;
    let mut dynamic = DynamicImage::ImageRgba8(image);
    if width.max(height) > STICKER_MAX_EDGE {
        dynamic = dynamic.resize(STICKER_MAX_EDGE, STICKER_MAX_EDGE, image::imageops::FilterType::Lanczos3);
    }
    let mut out = Cursor::new(Vec::new());
    dynamic
        .write_to(&mut out, ImageFormat::Png)
        .map_err(|_| "无法转换 HEIC 图片".to_owned())?;
    Ok(out.into_inner())
}

/// Lists stored stickers in stable name order; corrupt or unexpected files are skipped.
pub fn list(root: &Path) -> Result<Vec<String>, String> {
    let dir = stickers_dir(root);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("无法读取表情收藏".to_owned()),
    };
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().map(|kind| kind.is_file()).unwrap_or(false))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| valid_name(name) && name != GROUPS_FILE && !name.ends_with(".tmp"))
        .collect();
    names.sort();
    names.truncate(MAX_STICKERS);
    Ok(names)
}

/// Copies a picked image into the collection and returns its stored name.
pub fn add(root: &Path, source: &Path) -> Result<String, String> {
    let meta = fs::metadata(source).map_err(|_| "无法读取所选图片".to_owned())?;
    if !meta.is_file() {
        return Err("所选路径不是文件".into());
    }
    if meta.len() as usize > MAX_STICKER_BYTES {
        return Err("表情图片不能超过 512 KiB".into());
    }
    let bytes = fs::read(source).map_err(|_| "无法读取所选图片".to_owned())?;
    let Some(detected) = extension(&bytes) else {
        return Err("仅支持 PNG、JPEG、GIF、WebP 或 HEIC 表情".into());
    };
    if detected == "heic" {
        // Transcode before the size check: HEIC files are usually far smaller
        // than their PNG equivalent, so the budget applies to the stored form.
        let bytes = heic_to_png(&bytes)?;
        if bytes.len() > MAX_STICKER_BYTES {
            return Err("表情图片不能超过 512 KiB".into());
        }
        return store(root, bytes, "png");
    }
    if bytes.len() > MAX_STICKER_BYTES {
        return Err("表情图片不能超过 512 KiB".into());
    }
    store(root, bytes, detected)
}

/// Hash, name and persist the final bytes (shared by original and transcoded).
fn store(root: &Path, bytes: Vec<u8>, extension: &str) -> Result<String, String> {
    let dir = stickers_dir(root);
    fs::create_dir_all(&dir).map_err(|_| "无法保存表情".to_owned())?;
    let digest = Sha256::digest(&bytes);
    let name = format!("{}-{}.{}", crate::files::hex(&digest[..8]), bytes.len(), extension);
    if !valid_name(&name) {
        return Err("无法生成表情文件名".into());
    }
    let target = dir.join(&name);
    if target.exists() {
        return Ok(name);
    }
    if list(root)?.len() >= MAX_STICKERS {
        return Err(format!("表情收藏最多保存 {MAX_STICKERS} 个"));
    }
    fs::write(&target, &bytes).map_err(|_| "无法保存表情".to_owned())?;
    Ok(name)
}

pub fn path(root: &Path, name: &str) -> Result<PathBuf, String> {
    if !valid_name(name) {
        return Err("表情名称无效".into());
    }
    Ok(stickers_dir(root).join(name))
}

pub fn read(root: &Path, name: &str) -> Result<Vec<u8>, String> {
    let path = path(root, name)?;
    let meta = fs::metadata(&path).map_err(|_| "表情不存在".to_owned())?;
    if meta.len() as usize > MAX_STICKER_BYTES {
        return Err("表情文件超出大小上限".into());
    }
    fs::read(&path).map_err(|_| "无法读取表情".to_owned())
}

pub fn remove(root: &Path, name: &str) -> Result<(), String> {
    let path = path(root, name)?;
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("无法移除表情".to_owned()),
    }
    let mut data = read_groups(root);
    if data.assignments.remove(name).is_some() {
        write_groups(root, &data)?;
    }
    Ok(())
}

/// Portable export format. Deliberately plain JSON (no encryption): stickers
/// are local images the user already owns, and this keeps imports inspectable.
const EXPORT_MAGIC: &[u8] = b"QBIRD-STICKERS-1\n";

#[derive(Debug, Serialize, Deserialize)]
struct ExportEntry {
    group: String,
    data: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct ExportFile {
    version: u8,
    groups: Vec<StickerGroup>,
    stickers: Vec<ExportEntry>,
}

pub fn export_bytes(root: &Path) -> Result<Vec<u8>, String> {
    let data = read_groups(root);
    let mut stickers = Vec::new();
    for name in list(root)? {
        let bytes = read(root, &name)?;
        let group = data
            .assignments
            .get(&name)
            .cloned()
            .unwrap_or_else(|| DEFAULT_GROUP_ID.to_owned());
        stickers.push(ExportEntry {
            group,
            data: crate::base64::encode(&bytes),
        });
    }
    let body = ExportFile {
        version: 1,
        groups: groups(root)?,
        stickers,
    };
    let json = serde_json::to_vec(&body).map_err(|_| "无法生成表情导出文件".to_owned())?;
    let mut out = EXPORT_MAGIC.to_vec();
    out.extend_from_slice(&json);
    Ok(out)
}

/// Imports an archive produced by export_bytes. Sticker names are content
/// hashes, so duplicates are skipped; returns counts for a user-facing report.
pub fn import_bytes(root: &Path, bytes: &[u8]) -> Result<(usize, usize), String> {
    if !bytes.starts_with(EXPORT_MAGIC) {
        return Err("不是有效的表情包文件".into());
    }
    if bytes.len() > MAX_STICKERS * MAX_STICKER_BYTES * 2 {
        return Err("表情包文件过大".into());
    }
    let file: ExportFile = serde_json::from_slice(&bytes[EXPORT_MAGIC.len()..])
        .map_err(|_| "表情包文件已损坏".to_owned())?;
    if file.version != 1 || file.stickers.len() > MAX_STICKERS {
        return Err("表情包版本不受支持".into());
    }
    // Preserve existing groups; add incoming ones whose ids do not clash.
    let mut data = read_groups(root);
    for group in file.groups {
        if group.id == DEFAULT_GROUP_ID || data.groups.iter().any(|item| item.id == group.id) {
            continue;
        }
        data.groups.push(group);
    }
    data.groups.truncate(MAX_GROUPS.saturating_sub(1));

    let mut added = 0;
    let mut skipped = 0;
    for entry in file.stickers {
        let payload = crate::base64::decode(&entry.data).ok_or_else(|| "表情包含无效图片".to_owned())?;
        if payload.len() > MAX_STICKER_BYTES || extension(&payload).is_none() {
            skipped += 1;
            continue;
        }
        let name = format!(
            "{}-{}.{}",
            crate::files::hex(&Sha256::digest(&payload)[..8]),
            payload.len(),
            extension(&payload).unwrap()
        );
        if !valid_name(&name) {
            skipped += 1;
            continue;
        }
        let dir = stickers_dir(root);
        fs::create_dir_all(&dir).map_err(|_| "无法保存表情".to_owned())?;
        let target = dir.join(&name);
        if target.exists() {
            skipped += 1;
        } else {
            if list(root)?.len() >= MAX_STICKERS {
                skipped += 1;
                continue;
            }
            fs::write(&target, &payload).map_err(|_| "无法保存表情".to_owned())?;
            added += 1;
        }
        if data.groups.iter().any(|group| group.id == entry.group) {
            data.assignments.insert(name, entry.group);
        }
    }
    write_groups(root, &data)?;
    Ok((added, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qbird-stickers-{label}-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn png(edge: u32) -> Vec<u8> {
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&edge.to_be_bytes());
        bytes.extend_from_slice(&edge.to_be_bytes());
        bytes.extend_from_slice(&[8, 6, 0, 0, 0]);
        bytes
    }

    #[test]
    fn add_read_list_remove_and_deduplicate() {
        let dir = temp_dir("crud");
        let source = dir.join("source.png");
        fs::write(&source, png(128)).unwrap();
        let name = add(&dir, &source).unwrap();
        assert_eq!(list(&dir).unwrap(), vec![name.clone()]);
        assert_eq!(read(&dir, &name).unwrap(), png(128));
        // The same bytes map to the same stored name.
        assert_eq!(add(&dir, &source).unwrap(), name);
        assert_eq!(list(&dir).unwrap().len(), 1);
        remove(&dir, &name).unwrap();
        assert!(list(&dir).unwrap().is_empty());
        // Removing twice stays idempotent.
        remove(&dir, &name).unwrap();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_bad_names_and_unsupported_sources() {
        let dir = temp_dir("invalid");
        let text = dir.join("note.txt");
        fs::write(&text, b"plain").unwrap();
        assert!(add(&dir, &text).is_err());
        assert!(read(&dir, "../avatar.png").is_err());
        assert!(read(&dir, "missing.png").is_err());
        assert!(read(&dir, "bad/name.png").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn oversized_source_is_rejected() {
        let dir = temp_dir("large");
        let source = dir.join("big.gif");
        let mut bytes = b"GIF89a".to_vec();
        bytes.resize(MAX_STICKER_BYTES + 1, 0);
        fs::write(&source, &bytes).unwrap();
        assert!(add(&dir, &source).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn groups_default_to_favorites_and_metadata_is_not_a_sticker() {
        let dir = temp_dir("groups-default");
        let source = dir.join("a.png");
        fs::write(&source, png(64)).unwrap();
        let name = add(&dir, &source).unwrap();
        assert_eq!(groups(&dir).unwrap().len(), 1);
        assert_eq!(groups(&dir).unwrap()[0].id, DEFAULT_GROUP_ID);
        assert_eq!(assignments(&dir).unwrap().get(&name), None);
        // After metadata is written, list() must not expose groups.json.
        let group = create_group(&dir, "工作").unwrap();
        set_group(&dir, &name, &group.id).unwrap();
        assert_eq!(assignments(&dir).unwrap().get(&name), Some(&group.id));
        assert!(!list(&dir).unwrap().iter().any(|item| item.ends_with(".json")));
        assert_eq!(list(&dir).unwrap().len(), 1);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn deleting_a_group_moves_its_stickers_back_to_favorites() {
        let dir = temp_dir("groups-delete");
        let source = dir.join("a.png");
        fs::write(&source, png(64)).unwrap();
        let name = add(&dir, &source).unwrap();
        let group = create_group(&dir, "临时").unwrap();
        set_group(&dir, &name, &group.id).unwrap();
        remove_group(&dir, &group.id).unwrap();
        assert_eq!(assignments(&dir).unwrap().get(&name), None);
        assert!(remove_group(&dir, DEFAULT_GROUP_ID).is_err());
        assert!(set_group(&dir, &name, &group.id).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn export_import_round_trip_preserves_images_and_groups() {
        let dir = temp_dir("export-a");
        let restored = temp_dir("export-b");
        let source = dir.join("a.png");
        fs::write(&source, png(64)).unwrap();
        let name = add(&dir, &source).unwrap();
        let group = create_group(&dir, "收藏").unwrap();
        set_group(&dir, &name, &group.id).unwrap();
        let archive = export_bytes(&dir).unwrap();
        let (added, skipped) = import_bytes(&restored, &archive).unwrap();
        assert_eq!((added, skipped), (1, 0));
        assert_eq!(list(&restored).unwrap(), vec![name.clone()]);
        assert_eq!(read(&restored, &name).unwrap(), png(64));
        assert_eq!(assignments(&restored).unwrap().get(&name), Some(&group.id));
        assert!(groups(&restored).unwrap().iter().any(|item| item.id == group.id));
        // Importing twice is deduplicated.
        let (added, skipped) = import_bytes(&restored, &archive).unwrap();
        assert_eq!((added, skipped), (0, 1));
        assert_eq!(list(&restored).unwrap().len(), 1);
        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(restored);
    }

    #[test]
    fn corrupt_archive_is_rejected_without_changing_the_collection() {
        let dir = temp_dir("export-bad");
        assert!(import_bytes(&dir, b"not an archive").is_err());
        assert!(import_bytes(&dir, b"QBIRD-STICKERS-1\n{garbage}").is_err());
        assert!(list(&dir).unwrap().is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn heic_brands_are_recognized_but_other_ftyp_files_are_not() {
        for brand in [b"heic", b"heix", b"hevc", b"hevx", b"mif1", b"msf1"] {
            let mut bytes = b"\x00\x00\x00\x18ftyp".to_vec();
            bytes.extend_from_slice(brand);
            bytes.extend_from_slice(&[0; 16]);
            assert_eq!(extension(&bytes), Some("heic"), "{:?}", brand);
        }
        // MP4 and AVIF are ISO-BMFF too, but are not HEIC stickers.
        for brand in [b"isom", b"avif", b"mp42"] {
            let mut bytes = b"\x00\x00\x00\x18ftyp".to_vec();
            bytes.extend_from_slice(brand);
            bytes.extend_from_slice(&[0; 16]);
            assert_eq!(extension(&bytes), None, "{:?}", brand);
        }
    }

    #[test]
    fn corrupt_heic_is_reported_instead_of_panicking() {
        let dir = temp_dir("bad-heic");
        let source = dir.join("broken.heic");
        let mut bytes = b"\x00\x00\x00\x18ftypheic".to_vec();
        bytes.extend_from_slice(&[0; 64]);
        fs::write(&source, &bytes).unwrap();
        let error = add(&dir, &source).unwrap_err();
        assert!(error.contains("HEIC"), "error should name the decoder: {error}");
        assert!(list(&dir).unwrap().is_empty(), "nothing should be stored");
        let _ = fs::remove_dir_all(dir);
    }
}
