//! Short-lived discovery hints only. Neither a cached name nor a cached digest
//! authorizes a file, establishes a match or grants ownership of a root.
use super::{
    file_digest, is_link_or_reparse, ordinary_media_part, original_extension, ExpectedCopyContent,
};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

const LIMIT: usize = 100_000;
const WINDOW: Duration = Duration::from_secs(10);

#[derive(PartialEq, Eq)]
struct Stamp(u64, u64, u64, i64, i64, i64, i64);

fn stamp(info: &fs::Metadata) -> Option<Stamp> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if info.ino() != 0 && info.ctime_nsec() != 0 && !is_link_or_reparse(info) {
            return Some(Stamp(
                info.dev(),
                info.ino(),
                info.len(),
                info.mtime(),
                info.mtime_nsec(),
                info.ctime(),
                info.ctime_nsec(),
            ));
        }
    }
    let _ = info;
    None
}

// Mounted and cloud-managed trees can replay metadata. Stay on the fresh
// enumeration path even if their timestamps appear to have fine resolution.
fn cacheable(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    if path.starts_with("/Volumes")
        || path
            .ancestors()
            .any(|p| p.ends_with("Library/CloudStorage") || p.ends_with("Library/Mobile Documents"))
    {
        return false;
    }
    let _ = path;
    cfg!(unix)
}

fn dir_stamp(path: &Path) -> Option<Stamp> {
    if !cacheable(path) {
        return None;
    }
    let info = fs::symlink_metadata(path).ok()?;
    if !info.is_dir() {
        return None;
    }
    stamp(&info)
}

#[derive(Default)]
struct Listing {
    count: usize,
    children: Vec<PathBuf>,
    files: HashMap<String, Vec<PathBuf>>,
}

#[derive(Default)]
struct Cache {
    entries: usize,
    directories: HashMap<(PathBuf, bool), (Stamp, Instant, Arc<Listing>)>,
    rejected: HashMap<PathBuf, (Stamp, Instant, String)>,
}

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);

#[cfg(test)]
thread_local! {
    static SCANS: std::cell::Cell<usize> = const {std::cell::Cell::new(0)};
    static HASHES: std::cell::Cell<usize> = const {std::cell::Cell::new(0)};
}

fn checkpoint(cancelled: &impl Fn() -> Result<bool, String>, items: usize) -> Result<(), String> {
    if cancelled()? {
        return Err("文件操作已取消".into());
    }
    crate::file_job::checkpoint(0, items as u64)
}

fn listing(
    directory: &Path,
    global: bool,
    budget: usize,
    cancelled: &impl Fn() -> Result<bool, String>,
) -> Result<Arc<Listing>, String> {
    const TOO_LARGE: &str = "素材目录超过核对上限";
    let key = (directory.to_path_buf(), global);
    let before = dir_stamp(directory);
    let hit = before.as_ref().and_then(|version| {
        let cache = CACHE.lock().ok()?;
        let (stored, time, names) = cache.directories.get(&key)?;
        (version == stored && time.elapsed() < WINDOW).then(|| names.clone())
    });
    if let Some(names) = hit {
        if names.count > budget {
            return Err(TOO_LARGE.into());
        }
        checkpoint(cancelled, names.count)?;
        return Ok(names);
    }
    #[cfg(test)]
    SCANS.set(SCANS.get() + 1);
    let entries = fs::read_dir(directory).map_err(|_| "无法读取素材目录")?;
    let mut names = Listing::default();
    for entry in entries {
        checkpoint(cancelled, 1)?;
        names.count += 1;
        if names.count > budget {
            return Err(TOO_LARGE.into());
        }
        let entry = entry.map_err(|_| "无法核对素材目录条目")?;
        let name = entry.file_name();
        if !name
            .to_str()
            .is_some_and(|s| ordinary_media_part(s, global))
        {
            continue;
        }
        let path = PathBuf::from(name);
        #[cfg(unix)]
        let kind = entry.file_type();
        #[cfg(not(unix))]
        let kind = match entry.metadata() {
            Ok(info) if is_link_or_reparse(&info) => continue,
            other => other.map(|m| m.file_type()),
        };
        let kind = match kind {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            other => other.map_err(|_| "无法检查素材条目")?,
        };
        if kind.is_dir() {
            names.children.push(path);
        } else if kind.is_file() {
            let ext = original_extension(path.extension().and_then(|s| s.to_str()).unwrap_or(""));
            names.files.entry(ext).or_default().push(path);
        }
    }
    names.children.sort_unstable_by(|a, b| b.cmp(a));
    for group in names.files.values_mut() {
        group.sort_unstable();
    }
    let names = Arc::new(names);
    if let Some(version) = before {
        if dir_stamp(directory).as_ref() != Some(&version) {
            return Err("素材目录已变化，请重新导入".into());
        }
        if let Ok(mut cache) = CACHE.lock() {
            if let Some((_, _, old)) = cache.directories.remove(&key) {
                cache.entries -= old.count;
            }
            if cache.entries + names.count > LIMIT || cache.directories.len() >= 2048 {
                cache.directories.clear();
                cache.entries = 0;
            }
            cache.entries += names.count;
            cache
                .directories
                .insert(key, (version, Instant::now(), names.clone()));
        }
    }
    Ok(names)
}

fn matches(
    path: &Path,
    info: &fs::Metadata,
    proof: &ExpectedCopyContent,
    cancelled: &impl Fn() -> Result<bool, String>,
) -> Result<bool, String> {
    let before = stamp(info).filter(|_| cacheable(path));
    if let (Some(version), Ok(cache)) = (&before, CACHE.lock()) {
        if let Some((stored, time, digest)) = cache.rejected.get(path) {
            if stored == version && time.elapsed() < WINDOW && digest != &proof.sha256 {
                return Ok(false);
            }
        }
    }
    #[cfg(test)]
    HASHES.set(HASHES.get() + 1);
    let digest = file_digest(path, cancelled)?;
    if let Some(version) = before {
        if fs::symlink_metadata(path)
            .ok()
            .as_ref()
            .and_then(stamp)
            .as_ref()
            != Some(&version)
        {
            return Err("素材原件已变化，请重新导入".into());
        }
        if digest != proof.sha256 && path.as_os_str().len() <= 4096 {
            if let Ok(mut cache) = CACHE.lock() {
                if cache.rejected.len() >= 4096 {
                    cache.rejected.clear();
                }
                cache
                    .rejected
                    .insert(path.into(), (version, Instant::now(), digest));
            }
            return Ok(false);
        }
    }
    Ok(digest == proof.sha256)
}

pub(super) fn find_original(
    root: &Path,
    global: bool,
    extension: &str,
    proof: &ExpectedCopyContent,
    authorize: impl Fn(&Path, bool) -> Result<(), String>,
    cancelled: impl Fn() -> Result<bool, String>,
) -> Result<Option<String>, String> {
    let extension = original_extension(extension);
    let mut pending = vec![root.to_path_buf()];
    let mut budget = LIMIT;
    while let Some(directory) = pending.pop() {
        checkpoint(&cancelled, 0)?;
        authorize(&directory, true)?;
        if directory != root
            && directory
                .join(".ai-canvas-native-project.json")
                .try_exists()
                .map_err(|_| "无法核对素材目录归属")?
        {
            continue;
        }
        let names = listing(&directory, global, budget, &cancelled)?;
        budget -= names.count;
        for name in names.files.get(&extension).into_iter().flatten() {
            checkpoint(&cancelled, 0)?;
            let path = directory.join(name);
            // Size can change without touching the directory's timestamps.
            let info = match fs::symlink_metadata(&path) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                other => other.map_err(|_| "无法检查素材条目")?,
            };
            if !info.is_file() || is_link_or_reparse(&info) || info.len() != proof.bytes {
                continue;
            }
            authorize(&path, false)?;
            if !matches(&path, &info, proof, &cancelled)? {
                continue;
            }
            authorize(&path, false)?;
            let relative = path.strip_prefix(root).map_err(|_| "素材不在目标目录")?;
            return Ok(Some(
                relative.to_str().ok_or("素材路径无效")?.replace('\\', "/"),
            ));
        }
        pending.extend(names.children.iter().map(|name| directory.join(name)));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_directory;
    use super::*;
    use sha2::{Digest, Sha256};

    #[cfg(target_os = "macos")]
    #[test]
    fn external_roots_bypass_directory_and_digest_hints() {
        for root in [
            "/Volumes/media",
            "/Users/test/Library/CloudStorage/account/file",
            "/Users/test/Library/Mobile Documents/project",
        ] {
            assert!(!cacheable(Path::new(root)));
        }
    }

    #[test]
    fn batch_index_rechecks_matches_and_rebuilds_only_changed_directories() {
        let root = test_directory("original-index");
        for n in 0..10 {
            let dir = root.join(format!("g{n}"));
            fs::create_dir(&dir).unwrap();
            for i in 0..100 {
                let ext = if i % 10 == 0 { "JPEG" } else { "mp4" };
                fs::write(dir.join(format!("{i}.{ext}")), b"aaaa").unwrap();
            }
        }
        let proof = ExpectedCopyContent {
            bytes: 4,
            sha256: format!("{:x}", Sha256::digest(b"bbbb")),
        };
        let lookup = || {
            SCANS.set(0);
            HASHES.set(0);
            let start = Instant::now();
            let result =
                find_original(&root, false, "jpg", &proof, |_, _| Ok(()), || Ok(false)).unwrap();
            println!(
                "directories={} hashes={} time={:?}",
                SCANS.get(),
                HASHES.get(),
                start.elapsed()
            );
            result
        };
        assert_eq!(lookup(), None);
        assert_eq!((SCANS.get(), HASHES.get()), (11, 100));
        assert_eq!(lookup(), None);
        #[cfg(target_os = "macos")]
        if dir_stamp(&root).is_some() {
            assert!(SCANS.get() <= 1 && HASHES.get() < 5);
        }
        let changed = root.join("g9/90.JPEG");
        let original = changed.metadata().unwrap().modified().unwrap();
        fs::write(&changed, b"bbbb").unwrap();
        fs::File::options()
            .write(true)
            .open(&changed)
            .unwrap()
            .set_modified(original)
            .unwrap();
        assert_eq!(lookup().as_deref(), Some("g9/90.JPEG"));
        assert_eq!(lookup().as_deref(), Some("g9/90.JPEG"));
        assert!(HASHES.get() >= 1);
        fs::write(root.join("g3/new.jpg"), b"bbbb").unwrap();
        assert_eq!(lookup().as_deref(), Some("g3/new.jpg"));
        fs::write(root.join("g3/.ai-canvas-native-project.json"), "{}").unwrap();
        assert_eq!(lookup().as_deref(), Some("g9/90.JPEG"));
        fs::remove_file(changed).unwrap();
        assert_eq!(lookup(), None);
        assert!(find_original(
            &root,
            false,
            "jpg",
            &proof,
            |_, _| Err("denied".into()),
            || Ok(false)
        )
        .is_err());
        assert!(find_original(&root, false, "jpg", &proof, |_, _| Ok(()), || Ok(true)).is_err());
        assert!(listing(&root, false, 9, &|| Ok(false)).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
