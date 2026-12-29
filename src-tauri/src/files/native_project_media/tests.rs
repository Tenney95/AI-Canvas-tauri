use super::*;
const PROJECT: &str = "p2-12345678-1234-4123-8123-123456789abc";

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
mod agent_files {
    use super::{fixture, fs, Path, PathAccess, Sha256, Digest, PROJECT};
    use super::agent_workspace::{execute, WorkspaceReference, WorkspaceRequest, WorkspaceResult};
    use serde_json::{json, Value};

    const RESULT: &str = "result-01234567-89ab-4cde-bfed-cba987654321";
    const CANVAS: &str = "c2-01234567-89ab-4cde-bfed-cba987654321";
    const EPISODE: &str = "e2-01234567-89ab-4cde-bfed-cba987654321";
    const INPUT: &str = "agent-teams/team_1/input";

    fn reference(prefix: &str, data: &str) -> Value {
        let hash = format!("{:x}", Sha256::digest(data.as_bytes()));
        json!({"relativePath":format!(".agent-workspace/{prefix}-{hash}.json"), "sha256":hash, "bytes":data.len()})
    }

    fn team() -> Value {
        json!({"version":1, "runId":"team_1", "kind":"input", "parentArtifactIds":[], "text":"{\"主题\":\"海边\"}"})
    }

    fn result() -> Value {
        json!({"version":1, "taskId":"t_1", "projectId":CANVAS, "conversationId":"对话一", "id":RESULT,
            "toolId":"canvas_read", "text":"项目内容", "resultContext":{"executionContext":{"kind":"canvas",
            "schemaVersion":2, "modelGeneration":1, "projectId":PROJECT, "projectEpoch":3,
            "canvasId":CANVAS, "canvasRevision":2, "canvasEpoch":4, "episodeId":EPISODE}}})
    }

    fn access(root: &Path, raw: &Value, data: Option<&str>) -> Result<WorkspaceResult, String> {
        let reference = serde_json::from_value(raw.clone()).unwrap();
        let request = match data {
            Some(data) => WorkspaceRequest::Write { data: data.into() },
            None => WorkspaceRequest::Read {},
        };
        execute(root, PROJECT, &reference, request, |_,_| Ok(()))
    }

    #[test]
    fn workspace_roundtrips_only_immutable_team_artifacts() {
        let root = fixture();
        for kind in ["input", "outline", "draft", "review", "decision", "revision", "original", "reader-verdict"] {
            let mut doc = team();
            doc["kind"] = json!(kind);
            if kind == "reader-verdict" {
                doc["roleId"] = json!("reader");
                doc["stageId"] = json!("reader-1");
                doc["text"] = json!("1");
            }
            if kind == "original" { doc["text"] = json!(""); }
            let data = doc.to_string();
            let raw = reference(&format!("agent-teams/team_1/{kind}"), &data);
            let target = root.join(raw["relativePath"].as_str().unwrap());
            assert!(access(&root, &raw, None).is_err());
            assert!(!target.exists());
            assert_eq!(access(&root, &raw, Some(&data)), Ok(WorkspaceResult::Created(true)));
            assert_eq!(access(&root, &raw, Some(&data)), Ok(WorkspaceResult::Created(false)));
            assert_eq!(access(&root, &raw, None), Ok(WorkspaceResult::Data(data.clone())));
            let occupant = "x".repeat(data.len());
            fs::write(&target, &occupant).unwrap();
            assert!(access(&root, &raw, Some(&data)).is_err());
            assert!(access(&root, &raw, None).is_err());
            assert_eq!(fs::read_to_string(&target).unwrap(), occupant);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn workspace_checks_task_file_hash_size_and_document_before_creating_directories() {
        let root = fixture();
        let data = team().to_string();
        for prefix in ["agent-teams/../input", "agent-results/team_1/input", "agent-teams/team_1/draft",
            "agent-teams/team_1/depth/input", "agent-teams/team_1/bogus", "agent-teams/team_2/input",
            "agent-teams/con/input", "agent-teams/one\\two/input", "agent-teams//input", "agent-teams/./input",
            "agent-teams/a:1/input", "agent-teams/team_1/reader-verdict", "agent-private/team_1/input"] {
            assert!(access(&root, &reference(prefix, &data), Some(&data)).is_err(), "{prefix}");
        }
        for invalid in ["", "hash", "[]", "{}", "{", "{\"kind\":\"input\",\"runId\":\"team_1\"}"] {
            assert!(access(&root, &reference(INPUT, invalid), Some(invalid)).is_err());
        }
        let mut raw = reference(INPUT, &data);
        let valid = raw["relativePath"].as_str().unwrap().to_owned();
        for name in [format!("/{valid}"), format!("{valid}/"), valid.to_uppercase(), valid.replace(".agent-workspace/",""),
            valid.replace(".json",".txt"), valid.replace(".json",".json/../other.json")] {
            raw["relativePath"] = json!(name);
            assert!(access(&root, &raw, Some(&data)).is_err());
        }
        let mut raw = reference(INPUT, &data);
        assert!(access(&root, &raw, Some(&data.replace("海边","海上"))).is_err());
        raw["sha256"] = json!("a".repeat(64));
        assert!(access(&root, &raw, Some(&data)).is_err());
        let mut raw = reference(INPUT, &data);
        raw["bytes"] = json!(data.len() + 1);
        assert!(access(&root, &raw, Some(&data)).is_err());
        raw["path"] = json!("elsewhere");
        assert!(serde_json::from_value::<WorkspaceReference>(raw).is_err());
        for invalid in [json!({"action":"read","data":"x"}), json!({"action":"write","data":"x","overwrite":true}),
            json!({"action":"delete"}), json!({"action":"write","data":[1]})] {
            assert!(serde_json::from_value::<WorkspaceRequest>(invalid).is_err());
        }
        for (key, value) in [("runId", json!("other")), ("version", json!(2)), ("parentArtifactIds", json!([1])),
            ("roleId", json!("reader")), ("text", json!(" ")), ("extra", json!("other"))] {
            let mut doc = team();
            doc[key] = value;
            let invalid = doc.to_string();
            assert!(access(&root, &reference(INPUT, &invalid), Some(&invalid)).is_err());
        }
        assert!(!root.join(".agent-workspace").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn workspace_context_checks_result_document_and_preserves_legacy_read_only_binding() {
        let root = fixture();
        let prefix = format!("agent-results/t_1/{RESULT}");
        for (key, value) in [("taskId",json!("t_2")), ("id", json!("other")), ("projectId",json!("other")),
            ("toolId", json!("")), ("resultContext",json!({})), ("extra",json!(false))] {
            let mut doc = result();
            doc[key] = value;
            let invalid = doc.to_string();
            assert!(access(&root, &reference(&prefix, &invalid), Some(&invalid)).is_err());
        }
        let mut doc = result();
        doc["resultContext"]["executionContext"]["projectId"] = json!("p2-00000000-0000-4000-8000-000000000000");
        let invalid = doc.to_string();
        assert!(access(&root, &reference(&prefix, &invalid), Some(&invalid)).is_err());
        assert!(!root.join(".agent-workspace").exists());
        for id in [PROJECT, CANVAS, EPISODE] {
            let mut doc = result();
            doc["projectId"] = json!(id);
            let data = doc.to_string();
            let raw = reference(&prefix, &data);
            assert_eq!(access(&root, &raw, Some(&data)), Ok(WorkspaceResult::Created(true)));
            assert_eq!(access(&root, &raw, None), Ok(WorkspaceResult::Data(data)));
        }
        let mut doc = result();
        doc["executionContext"] = doc.as_object_mut().unwrap().remove("resultContext").unwrap()["executionContext"].clone();
        let legacy = doc.to_string();
        let raw = reference(&prefix, &legacy);
        assert!(access(&root, &raw, Some(&legacy)).is_err());
        fs::write(root.join(raw["relativePath"].as_str().unwrap()), &legacy).unwrap();
        assert_eq!(access(&root, &raw, None), Ok(WorkspaceResult::Data(legacy)));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn workspace_byte_limits_and_ownership_are_checked_at_publish_and_readback() {
        use std::cell::Cell;
        let root = fixture();
        for (prefix, mut doc, limit) in [(INPUT.to_owned(), team(), 1024*1024),
            (format!("agent-results/t_1/{RESULT}"), result(), 2*1024*1024)] {
            doc["text"] = json!("");
            doc["text"] = json!("x".repeat(limit - doc.to_string().len()));
            let data = doc.to_string();
            assert_eq!(data.len(), limit);
            let oversized = format!("{data} ");
            assert!(access(&root, &reference(&prefix, &oversized), Some(&oversized)).is_err());
            let raw = reference(&prefix, &data);
            let target = root.join(raw["relativePath"].as_str().unwrap());
            let r: WorkspaceReference = serde_json::from_value(raw.clone()).unwrap();
            let write = || WorkspaceRequest::Write {data:data.clone()};
            assert!(execute(&root, "other", &r, write(), |_,_| Ok(())).is_err());
            assert!(execute(&root, PROJECT, &r, write(), |_,_| Err("revoked".into())).is_err());
            let hits = Cell::new(0);
            assert!(execute(&root, PROJECT, &r, write(), |path, access| {
                if path == target && access == PathAccess::Write {
                    hits.set(hits.get() + 1);
                    if hits.get() == 2 { return Err("revoked".into()); }
                }
                Ok(())
            }).is_err());
            assert_eq!(hits.get(), 2);
            assert_eq!(fs::read_dir(target.parent().unwrap()).unwrap().count(), 0);
            assert_eq!(access(&root, &raw, Some(&data)), Ok(WorkspaceResult::Created(true)));
            let reads = Cell::new(0);
            assert!(execute(&root, PROJECT, &r, WorkspaceRequest::Read {}, |path, access| {
                if path == target && access == PathAccess::Read {
                    reads.set(reads.get() + 1);
                    if reads.get() == 2 { return Err("revoked".into()); }
                }
                Ok(())
            }).is_err());
            assert_eq!(reads.get(), 2);
            assert_eq!(access(&root, &raw, None), Ok(WorkspaceResult::Data(data)));
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn workspace_publish_does_not_replace_a_concurrent_writer() {
        let root = fixture();
        let data = team().to_string();
        let raw = reference(INPUT, &data);
        let target = root.join(raw["relativePath"].as_str().unwrap());
        let r = serde_json::from_value(raw).unwrap();
        let request = WorkspaceRequest::Write {data};
        assert!(execute(&root, PROJECT, &r, request, |path,_| {
            if path == target && fs::read_dir(target.parent().unwrap()).unwrap().next().is_some() && !target.exists() {
                fs::write(&target, "other").unwrap();
            }
            Ok(())
        }).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "other");
        assert_eq!(fs::read_dir(target.parent().unwrap()).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn workspace_rejects_directory_links_file_links_and_multiple_hard_links() {
        use std::os::unix::fs::symlink;
        let root = fixture();
        let outside = root.join("other");
        let data = team().to_string();
        let raw = reference(INPUT, &data);
        let target = root.join(raw["relativePath"].as_str().unwrap());
        let reject = || {
            assert!(access(&root, &raw, Some(&data)).is_err());
            assert!(access(&root, &raw, None).is_err());
        };
        fs::create_dir(&outside).unwrap();
        let mut dir = root.clone();
        for name in [".agent-workspace", "agent-teams", "team_1"] {
            dir.push(name);
            symlink(&outside, &dir).unwrap();
            reject();
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
            fs::remove_file(&dir).unwrap();
            fs::create_dir(&dir).unwrap();
        }
        let file = outside.join("source");
        fs::write(&file, &data).unwrap();
        symlink(&file, &target).unwrap();
        reject();
        fs::remove_file(&target).unwrap();
        fs::hard_link(&file, &target).unwrap();
        reject();
        assert_eq!(fs::read_to_string(&file).unwrap(), data);
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn svg_native_media_uses_original_digest_extension_and_existing_image_budget() {
    let bytes = b"<svg width='320' height='200'><path d='M0 0h1'/></svg>";
    assert_eq!(media_format("image/svg+xml"), Some(("svg", 32 * 1024 * 1024)));
    assert_eq!(crate::file_transfer::validate_svg_image_bytes(bytes).unwrap(), (320, 200));
    let sha256 = format!("{:x}", Sha256::digest(bytes));
    let mut reference = NativeMediaReference { relative_path: format!("media/{sha256}.svg"), sha256,
        bytes: bytes.len() as u64, mime_type: "image/svg+xml".into() };
    assert!(validate_media_reference(&reference).unwrap().ends_with(".svg"));
    reference.relative_path = reference.relative_path.replace(".svg", ".png");
    assert!(validate_media_reference(&reference).is_err());
    reference.relative_path = format!("media/{}.svg", reference.sha256);
    reference.bytes = 32 * 1024 * 1024 + 1;
    assert!(validate_media_reference(&reference).is_err());
}

#[test]
fn search_roots_require_main_registration_and_exact_window() {
    let allowed = HashSet::from([PROJECT.to_string()]);
    assert!(search_root_allowed("asset-search", PROJECT, &allowed));
    assert!(!search_root_allowed("main", PROJECT, &allowed));
    assert!(!search_root_allowed("asset-search", PROJECT, &HashSet::new()));
    assert!(!search_root_allowed("asset-search", "../outside", &allowed));
    assert!(!root_caller_allowed("asset-search", true, true));
    assert!(!root_caller_allowed("asset-search", false, false));
    assert!(!root_caller_allowed("chat-assistant", false, true));
}

#[test]
fn editor_root_requires_the_current_exact_lease() {
    let lease = VideoEditorLease { project_id: PROJECT.into(), canvas_id: "canvas".into(), session_id: "session".into() };
    assert!(editor_root_allowed("video-editor", PROJECT, "canvas", "session", Some(&lease)));
    assert!(!editor_root_allowed("main", PROJECT, "canvas", "session", Some(&lease)));
    assert!(!editor_root_allowed("video-editor", PROJECT, "other", "session", Some(&lease)));
    assert!(!editor_root_allowed("video-editor", PROJECT, "canvas", "old", Some(&lease)));
    assert!(!editor_root_allowed("video-editor", PROJECT, "canvas", "session", None));
    assert!(!root_caller_allowed("video-editor", true, true));
    assert!(!root_caller_allowed("video-editor", false, false));
}

fn fixture() -> PathBuf {
    let root = std::env::temp_dir().join(format!("native-media-{}-{:?}", std::process::id(), std::thread::current().id()));
    fs::create_dir(&root).unwrap(); root.canonicalize().unwrap()
}

#[test]
fn windows_media_concurrent_autosave_and_group_lookups_share_the_same_root() {
    let root = fixture();
    let base = root.join("base");
    let registry = root.join("registry");
    fs::create_dir(&base).unwrap();
    fs::create_dir(&registry).unwrap();
    let expected = bind_root(&base, &registry, PROJECT, true, Some("自动保存")).unwrap();

    // 自动保存与分组同步会同时查询作品根。先收齐结果，再断言，避免一方失败后另一方卡在屏障。
    let start = std::sync::Barrier::new(2);
    let lookup = || (0..16).map(|_| {
        start.wait();
        bind_root(&base, &registry, PROJECT, false, None)
    }).collect::<Vec<_>>();
    let results = std::thread::scope(|scope| {
        let group = scope.spawn(lookup);
        let mut saves = lookup();
        saves.extend(group.join().unwrap());
        saves
    });
    let manual = bind_root(&base, &registry, PROJECT, false, None);
    fs::remove_dir_all(root).unwrap();

    assert_eq!(manual.as_ref(), Ok(&expected));
    for result in results {
        assert_eq!(result.as_ref(), Ok(&expected));
    }
}

#[test]
fn windows_media_unrelated_projects_can_resolve_roots_independently() {
    const OTHER: &str = "p2-87654321-1234-4123-8123-123456789abc";
    let root = fixture();
    let base = root.join("base");
    let registry = root.join("registry");
    fs::create_dir(&base).unwrap();
    fs::create_dir(&registry).unwrap();
    let expected = bind_root(&base, &registry, OTHER, true, Some("另一项目")).unwrap();

    let gate = binding_gate(&registry, PROJECT).unwrap();
    let _held = gate.lock().unwrap();
    assert!(Arc::ptr_eq(&gate, &binding_gate(&registry, PROJECT).unwrap()));
    assert!(binding_gate(&registry, OTHER).unwrap().try_lock().is_ok());
    assert_eq!(bind_root(&base, &registry, OTHER, false, None).unwrap(), expected);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn windows_media_project_recycle_requires_exact_root_and_rejects_protected_aliases() {
    let root = canonicalize_simplified(&fixture()).unwrap();
    let base = root.join("base");
    let registry = root.join("registry");
    let other = root.join("other");
    for path in [&base, &registry, &other] { fs::create_dir(path).unwrap(); }
    let target = bind_root(&base, &registry, PROJECT, true, Some("回收验证")).unwrap();
    let expected = target.to_str().unwrap();
    let child = target.join("images");
    fs::create_dir(&child).unwrap();
    with_bound_root(&base, &registry, PROJECT, false, None, |owned| {
        assert!(check_recycle_root(&owned, &owned, expected).is_ok());
        assert!(check_recycle_root(&owned, &other, expected).is_err());
        assert!(check_recycle_root(&owned, &owned, child.to_str().unwrap()).is_err());
        assert!(check_protected_recycle_roots(&owned, &[other.clone()]).is_ok());
        assert!(check_protected_recycle_roots(&owned, &[base.clone()]).is_err());
        assert!(check_protected_recycle_roots(&owned, &[child.clone()]).is_err());
        #[cfg(unix)]
        {
            let alias = other.join("asset-alias");
            std::os::unix::fs::symlink(&child, &alias).unwrap();
            assert!(check_protected_recycle_roots(&owned, &[alias]).is_err());
        }
        // 归属锁覆盖最终动作，其他原生绑定读取不能在核对及回收之间进入。
        assert!(bind_root(&base, &registry, PROJECT, false, None).is_err());
        Ok(())
    }).unwrap();
    assert!(target.is_dir());
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
fn windows_media_reference(bytes: &[u8]) -> (String, NativeMediaReference) {
    let sha256 = format!("{:x}", Sha256::digest(bytes));
    let name = format!("{sha256}.png");
    let reference = NativeMediaReference {
        relative_path: format!("media/{name}"), sha256, bytes: bytes.len() as u64, mime_type: "image/png".into(),
    };
    (name, reference)
}

#[cfg(windows)]
#[test]
fn windows_media_publishes_into_an_empty_directory_with_production_leases() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{FILE_ADD_FILE, FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE};
    let root = crate::path_policy::simplify_verbatim(fixture());
    let media = root.join("media");
    fs::create_dir(&media).unwrap();
    let mut leases = Vec::new();
    for ancestor in media.ancestors().collect::<Vec<_>>().into_iter().rev().filter(|path| !path.as_os_str().is_empty()) {
        leases.push(lease_directory(ancestor, false).unwrap());
    }
    let bytes = b"first mask in an empty media directory";
    let (name, reference) = windows_media_reference(bytes);
    write_windows_media_file(&media, leases.last_mut().unwrap(), &name, &reference, bytes, || Ok(())).unwrap();
    assert_eq!(read_media_file(&media.join(&name), &reference).unwrap().as_slice(), bytes);
    assert_eq!(fs::read_dir(&media).unwrap().count(), 1);
    // Publication must restore the no-write lease before closing the staging file.
    assert!(OpenOptions::new().access_mode(FILE_ADD_FILE.0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
        .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0).open(&media).is_err());
    assert!(fs::rename(&media, root.join("replaced-media")).is_err());
    write_windows_media_file(&media, leases.last_mut().unwrap(), &name, &reference, bytes, || Ok(())).unwrap();
    assert_eq!(fs::read_dir(&media).unwrap().count(), 1);
    drop(leases);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_media_recovers_a_verified_short_write_and_reuses_the_published_copy() {
    let media = fixture();
    let mut media_lease = lease_directory(&media, false).unwrap();
    let bytes = b"full native image bytes";
    let (name, reference) = windows_media_reference(bytes);
    let old = &bytes[..5];
    fs::write(media.join(&name), old).unwrap();
    let pending = media.join(".native-media-interrupted.pending");
    fs::write(&pending, b"interrupted stage").unwrap();

    write_windows_media_file(&media, &mut media_lease, &name, &reference, bytes, || Ok(())).unwrap();
    assert_eq!(read_media_file(&media.join(&name), &reference).unwrap().as_slice(), bytes);
    assert_eq!(fs::read(&pending).unwrap().as_slice(), b"interrupted stage");
    let files: Vec<_> = fs::read_dir(&media).unwrap().map(|entry| entry.unwrap().path()).collect();
    let recovered = files.iter().find(|path| *path != &pending && path.extension().is_some_and(|ext| ext == "pending")).unwrap();
    assert_eq!(fs::read(recovered).unwrap().as_slice(), old);
    assert_eq!(files.len(), 3);

    write_windows_media_file(&media, &mut media_lease, &name, &reference, bytes, || Ok(())).unwrap();
    assert_eq!(fs::read_dir(&media).unwrap().count(), files.len());
    drop(media_lease);
    fs::remove_dir_all(media).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_media_preserves_a_destination_with_unrelated_bytes() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{FILE_ADD_FILE, FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE};
    let media = fixture();
    let mut media_lease = lease_directory(&media, false).unwrap();
    let bytes = b"expected content";
    let (name, reference) = windows_media_reference(bytes);
    let original = b"unrelated";
    let target = media.join(&name);
    fs::write(&target, original).unwrap();

    assert!(write_windows_media_file(&media, &mut media_lease, &name, &reference, bytes, || Ok(())).is_err());
    assert!(OpenOptions::new().access_mode(FILE_ADD_FILE.0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
        .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0).open(&media).is_err());
    assert_eq!(fs::read(&target).unwrap().as_slice(), original);
    let paths: Vec<_> = fs::read_dir(&media).unwrap().map(|entry| entry.unwrap().path()).collect();
    assert_eq!(paths.len(), 2);
    let staged = paths.iter().find(|path| *path != &target).unwrap();
    assert_eq!(fs::read(staged).unwrap().as_slice(), bytes);
    drop(media_lease);
    fs::remove_dir_all(media).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_media_binding_change_cannot_publish_or_move_existing_bytes() {
    let media = fixture();
    let mut media_lease = lease_directory(&media, false).unwrap();
    let bytes = b"expected content";
    let (name, reference) = windows_media_reference(bytes);
    let target = media.join(&name);
    fs::write(&target, &bytes[..4]).unwrap();

    let result = write_windows_media_file(&media, &mut media_lease, &name, &reference, bytes, || Err(ERROR.into()));
    assert!(result.is_err());
    assert_eq!(fs::read(&target).unwrap().as_slice(), &bytes[..4]);
    drop(media_lease);
    fs::remove_dir_all(media).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_media_reuses_one_verified_stage_after_repeated_failures_and_resumes_a_prefix() {
    let media = fixture();
    let bytes = b"resumable native image bytes";
    let (name, reference) = windows_media_reference(bytes);
    let staging = media.join(format!(".native-media-{name}.pending"));
    let legacy = media.join(format!(".native-media-{}.pending", "a".repeat(64)));
    fs::write(&staging, &bytes[..6]).unwrap();
    fs::write(&legacy, b"legacy recovery material").unwrap();
    let mut media_lease = lease_directory(&media, false).unwrap();
    for _ in 0..3 {
        assert!(write_windows_media_file(&media, &mut media_lease, &name, &reference, bytes, || Err(ERROR.into())).is_err());
        assert_eq!(fs::read(&staging).unwrap().as_slice(), bytes);
        assert_eq!(fs::read_dir(&media).unwrap().count(), 2);
    }
    write_windows_media_file(&media, &mut media_lease, &name, &reference, bytes, || Ok(())).unwrap();
    assert_eq!(fs::read(media.join(&name)).unwrap().as_slice(), bytes);
    assert!(!staging.exists());
    assert_eq!(fs::read(&legacy).unwrap(), b"legacy recovery material");
    assert_eq!(fs::read_dir(&media).unwrap().count(), 2);
    drop(media_lease); fs::remove_dir_all(media).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_media_never_replaces_unrelated_long_locked_or_hard_link_staging_files() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = fixture();
    let bytes = b"expected native media";
    let (name, reference) = windows_media_reference(bytes);
    for scenario in ["unrelated", "long", "locked", "hard-link"] {
        let media = root.join(scenario); fs::create_dir(&media).unwrap();
        let staging = media.join(format!(".native-media-{name}.pending"));
        let original = match scenario {
            "unrelated" => b"different".to_vec(), "long" => vec![1; bytes.len() + 1], _ => bytes[..4].to_vec(),
        };
        fs::write(&staging, &original).unwrap();
        let outside = root.join("source-original");
        if scenario == "hard-link" { fs::hard_link(&staging, &outside).unwrap(); }
        let locked = (scenario == "locked").then(|| OpenOptions::new().read(true).write(true).share_mode(0).open(&staging).unwrap());
        let mut media_lease = lease_directory(&media, false).unwrap();
        for _ in 0..2 {
            assert!(write_windows_media_file(&media, &mut media_lease, &name, &reference, bytes, || Ok(())).is_err());
            assert_eq!(fs::read_dir(&media).unwrap().count(), 1);
        }
        drop(locked);
        assert_eq!(fs::read(&staging).unwrap(), original);
        assert!(!media.join(&name).exists());
        if scenario == "hard-link" { assert_eq!(fs::read(&outside).unwrap(), original); fs::remove_file(outside).unwrap(); }
        drop(media_lease);
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn existing_unbound_directory_and_changed_root_are_never_claimed() {
    let root = fixture(); let base = root.join("base"); let other = root.join("other"); let registry = root.join("registry");
    for dir in [&base, &other, &registry] { fs::create_dir(dir).unwrap(); }
    fs::create_dir(base.join(format!("project-{PROJECT}"))).unwrap();
    assert!(bind_root(&base, &registry, PROJECT, true, None).is_err());
    assert!(fs::read_dir(base.join(format!("project-{PROJECT}"))).unwrap().next().is_none());
    let owned = bind_root(&other, &registry, PROJECT, true, None).unwrap();
    assert_eq!(bind_root(&other, &registry, PROJECT, false, None).unwrap(), owned);
    assert_eq!(bind_root(&other, &registry, PROJECT, true, Some("改名不会搬走旧目录")).unwrap(), owned);
    assert!(bind_root(&base, &registry, PROJECT, false, None).is_err());
    fs::remove_file(owned.join(".ai-canvas-native-project.json")).unwrap();
    assert!(bind_root(&other, &registry, PROJECT, false, None).is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn invalid_identity_or_unbound_root_is_rejected() {
    let root = fixture(); let base = root.join("base"); let registry = root.join("registry");
    fs::create_dir(&base).unwrap(); fs::create_dir(&registry).unwrap();
    assert!(bind_root(&base, &registry, "../elsewhere", true, Some("项目")).is_err());
    assert!(bind_root(&base, &registry, PROJECT, false, None).is_err());
    assert!(!valid_id("r2-12345678-1234-1123-8123-123456789abc", "r2"));
    assert!(valid_id("r2-12345678-1234-4123-8123-123456789abc", "r2"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn readable_names_are_safe_bounded_utf8_components_with_the_original_uuid_suffix() {
    assert_eq!(named_folder(PROJECT, " .. 新项目结构测试 .. "), "新项目结构测试-12345678");
    assert_eq!(sanitize_project_name("a/b\\c:d*e?f\"g<h>i|j"), "a_b_c_d_e_f_g_h_i_j");
    assert_eq!(sanitize_project_name("\0\r\n . \t"), "project");
    for name in ["CON", "con.txt", "PRN.data", "AUX", "NUL", "COM9", "LPT¹.txt", "CONIN$"] {
        assert!(sanitize_project_name(name).starts_with('_'));
    }
    let truncated_device = format!("CON{}X", " ".repeat(MAX_PROJECT_NAME_BYTES));
    assert_eq!(sanitize_project_name(&truncated_device), "_CON");
    assert_eq!(sanitize_project_name(&sanitize_project_name(&truncated_device)), "_CON");
    let name = "新🎬".repeat(100);
    let cleaned = sanitize_project_name(&name);
    assert!(cleaned.len() <= MAX_PROJECT_NAME_BYTES);
    assert!(name.starts_with(&cleaned));
    assert!(cleaned.len() + name[cleaned.len()..].chars().next().unwrap().len_utf8() > MAX_PROJECT_NAME_BYTES);
    let binding = Binding { version: 2, project_id: PROJECT.into(), folder: named_folder(PROJECT, &name),
        base_sha256: "hash".into(), creation_nonce: Some("a".repeat(64)) };
    assert!(valid_binding(&binding, PROJECT, "hash"));
    assert_eq!(binding.folder.len(), cleaned.len() + 9);
    assert!(!matches_binding(&binding, PROJECT, &format!("project-{PROJECT}"), "hash"));
}

#[test]
fn readable_binding_rejects_paths_wrong_suffixes_unsafe_names_and_unknown_versions() {
    let mut binding = Binding { version: 2, project_id: PROJECT.into(), folder: named_folder(PROJECT, "项目"),
        base_sha256: "hash".into(), creation_nonce: Some("a".repeat(64)) };
    for folder in ["../项目-12345678", "/项目-12345678", "C:项目-12345678", "a/b-12345678", "a\\b-12345678",
        "CON.txt-12345678", ".项目-12345678", "项目 -12345678", "项目-87654321", "-12345678"] {
        binding.folder = folder.into(); assert!(!valid_binding(&binding, PROJECT, "hash"), "{folder}");
    }
    binding.folder = named_folder(PROJECT, "项目");
    binding.version = 3; assert!(!valid_binding(&binding, PROJECT, "hash"));
    binding.version = 1; assert!(!valid_binding(&binding, PROJECT, "hash"));
    binding.version = 2; assert!(!valid_binding(&binding, PROJECT, "other-base"));
    assert!(!valid_binding(&binding, "../project", "hash"));
    binding.folder = format!("{}-12345678", "a".repeat(MAX_PROJECT_NAME_BYTES + 1));
    assert!(!valid_binding(&binding, PROJECT, "hash"));
    binding.folder = named_folder(PROJECT, "项目");
    for nonce in [None, Some("a".repeat(63)), Some("A".repeat(64)), Some("g".repeat(64))] {
        binding.creation_nonce = nonce; assert!(!valid_binding(&binding, PROJECT, "hash"));
    }
    binding.version = 1; binding.folder = format!("project-{PROJECT}");
    binding.creation_nonce = Some("a".repeat(64)); assert!(!valid_binding(&binding, PROJECT, "hash"));
    binding.creation_nonce = None; assert!(valid_binding(&binding, PROJECT, "hash"));
    assert!(serde_json::to_value(&binding).unwrap().get("creationNonce").is_none());
}

#[test]
fn new_named_roots_keep_their_binding_across_restarts_and_display_renames() {
    const SECOND: &str = "p2-87654321-1234-4123-8123-123456789abc";
    const SAME_SHORT_ID: &str = "p2-12345678-4321-4321-8321-abcdef123456";
    let root = fixture(); let base = root.join("base"); let registry = root.join("registry");
    fs::create_dir(&base).unwrap(); fs::create_dir(&registry).unwrap();
    let first = bind_root(&base, &registry, PROJECT, true, Some("新项目结构测试")).unwrap();
    assert_eq!(first, base.join("新项目结构测试-12345678"));
    fs::write(first.join("keep.txt"), b"original").unwrap();
    assert_eq!(bind_root(&base, &registry, PROJECT, false, None).unwrap(), first);
    assert_eq!(bind_root(&base, &registry, PROJECT, true, None).unwrap(), first);
    assert_eq!(bind_root(&base, &registry, PROJECT, true, Some("显示名称已变化")).unwrap(), first);
    assert!(!base.join(named_folder(PROJECT, "显示名称已变化")).exists());
    assert!(!base.join(format!("project-{PROJECT}")).exists());
    assert_eq!(fs::read(first.join("keep.txt")).unwrap(), b"original");
    let entry = read_binding(&registry.join(format!("{PROJECT}.json"))).unwrap().unwrap();
    assert_eq!(entry.version, 2);
    assert_eq!(entry.creation_nonce.as_ref().unwrap().len(), 64);
    assert_eq!(read_binding(&registry.join(format!("{PROJECT}.lock"))).unwrap().as_ref(), Some(&entry));
    assert!(!matches_binding(&entry, PROJECT, &format!("project-{PROJECT}"), &base_hash(&base).unwrap()));
    assert_eq!(read_binding(&first.join(".ai-canvas-native-project.json")).unwrap(), Some(entry));
    let second = bind_root(&base, &registry, SECOND, true, Some("新项目结构测试")).unwrap();
    assert_eq!(second, base.join("新项目结构测试-87654321"));
    assert_ne!(first, second);
    assert!(bind_root(&base, &registry, SAME_SHORT_ID, true, Some("新项目结构测试")).is_err());
    assert!(!registry.join(format!("{SAME_SHORT_ID}.json")).exists());
    assert_eq!(fs::read(first.join("keep.txt")).unwrap(), b"original");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn occupied_named_roots_and_unbound_legacy_roots_are_not_taken_over() {
    let root = fixture(); let base = root.join("base"); let registry = root.join("registry");
    fs::create_dir(&base).unwrap(); fs::create_dir(&registry).unwrap();
    let occupied = base.join(named_folder(PROJECT, "同名项目"));
    fs::create_dir(&occupied).unwrap(); fs::write(occupied.join("keep.txt"), b"unowned").unwrap();
    assert!(bind_root(&base, &registry, PROJECT, true, Some("同名项目")).is_err());
    assert_eq!(fs::read(occupied.join("keep.txt")).unwrap(), b"unowned");
    assert!(!occupied.join(".ai-canvas-native-project.json").exists());
    assert!(!registry.join(format!("{PROJECT}.json")).exists());
    assert!(fs::read(registry.join(format!("{PROJECT}.lock"))).unwrap().is_empty());
    let old = base.join(format!("project-{PROJECT}")); fs::create_dir(&old).unwrap();
    fs::write(old.join("keep.txt"), b"legacy-failure-evidence").unwrap();
    assert!(bind_root(&base, &registry, PROJECT, true, Some("另一名称")).is_err());
    assert!(!base.join(named_folder(PROJECT, "另一名称")).exists());
    assert_eq!(fs::read(old.join("keep.txt")).unwrap(), b"legacy-failure-evidence");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn another_profiles_same_project_and_folder_cannot_publish_its_private_binding_over_the_original_root() {
    let root = fixture(); let base = root.join("base");
    let first_registry = root.join("profile-a"); let other_registry = root.join("profile-b");
    for directory in [&base, &first_registry, &other_registry] { fs::create_dir(directory).unwrap(); }
    let first_intent = Binding { version: 2, project_id: PROJECT.into(), folder: named_folder(PROJECT, "同一个项目"),
        base_sha256: base_hash(&base).unwrap(), creation_nonce: Some("a".repeat(64)) };
    let other_intent = Binding { version: 2, project_id: PROJECT.into(), folder: first_intent.folder.clone(),
        base_sha256: first_intent.base_sha256.clone(), creation_nonce: Some("b".repeat(64)) };
    write_binding(&first_registry.join(format!("{PROJECT}.lock")), &first_intent).unwrap();
    write_binding(&other_registry.join(format!("{PROJECT}.lock")), &other_intent).unwrap();
    let target = bind_root(&base, &first_registry, PROJECT, true, Some("后续名称无权改变意图")).unwrap();
    fs::write(target.join("keep.txt"), b"original-profile").unwrap();
    assert!(bind_root(&base, &other_registry, PROJECT, true, Some("同一个项目")).is_err());
    assert!(!other_registry.join(format!("{PROJECT}.json")).exists());
    assert_eq!(read_binding(&other_registry.join(format!("{PROJECT}.lock"))).unwrap(), Some(other_intent));
    assert_eq!(read_binding(&target.join(".ai-canvas-native-project.json")).unwrap(), Some(first_intent));
    assert_eq!(fs::read(target.join("keep.txt")).unwrap(), b"original-profile");
    assert_eq!(bind_root(&base, &first_registry, PROJECT, false, None).unwrap(), target);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn legacy_intent_without_creation_nonce_never_adopts_an_existing_directory() {
    let root = fixture();
    for exists in [false, true] {
        let stage = root.join(if exists { "occupied" } else { "uncreated" }); fs::create_dir(&stage).unwrap();
        let base = stage.join("base"); let registry = stage.join("registry");
        fs::create_dir(&base).unwrap(); fs::create_dir(&registry).unwrap();
        let binding = Binding { version: 1, project_id: PROJECT.into(), folder: format!("project-{PROJECT}"),
            base_sha256: base_hash(&base).unwrap(), creation_nonce: None };
        write_binding(&registry.join(format!("{PROJECT}.lock")), &binding).unwrap();
        let target = base.join(&binding.folder);
        if exists {
            fs::create_dir(&target).unwrap(); write_binding(&target.join(".ai-canvas-native-project.json"), &binding).unwrap();
            assert!(bind_root(&base, &registry, PROJECT, true, Some("不能绕过旧目录")).is_err());
            assert!(!registry.join(format!("{PROJECT}.json")).exists());
        } else {
            assert_eq!(bind_root(&base, &registry, PROJECT, true, Some("旧意图仍使用原目录")).unwrap(), target);
            assert_eq!(read_binding(&registry.join(format!("{PROJECT}.json"))).unwrap(), Some(binding));
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn durable_creation_intent_recovers_only_the_original_folder_before_or_after_root_marker() {
    let root = fixture();
    for ready in [false, true] {
        let stage = root.join(if ready { "root-ready" } else { "intent-only" });
        fs::create_dir(&stage).unwrap();
        let base = stage.join("base"); let registry = stage.join("registry");
        fs::create_dir(&base).unwrap(); fs::create_dir(&registry).unwrap();
        let binding = Binding { version: 2, project_id: PROJECT.into(), folder: named_folder(PROJECT, "冻结的原始项目名"),
            base_sha256: base_hash(&base).unwrap(), creation_nonce: Some("a".repeat(64)) };
        write_binding(&registry.join(format!("{PROJECT}.lock")), &binding).unwrap();
        let target = base.join(&binding.folder);
        if ready {
            fs::create_dir(&target).unwrap(); write_binding(&target.join(".ai-canvas-native-project.json"), &binding).unwrap();
            fs::write(target.join("keep.txt"), b"original").unwrap();
        }
        assert_eq!(bind_root(&base, &registry, PROJECT, true, Some("重启后改名")).unwrap(), target);
        assert!(!base.join(named_folder(PROJECT, "重启后改名")).exists());
        assert_eq!(read_binding(&registry.join(format!("{PROJECT}.json"))).unwrap(), Some(binding));
        assert_eq!(bind_root(&base, &registry, PROJECT, false, None).unwrap(), target);
        if ready { assert_eq!(fs::read(target.join("keep.txt")).unwrap(), b"original"); }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn incomplete_or_mismatched_creation_evidence_cannot_be_bypassed_by_another_name() {
    let root = fixture();
    for failure in ["partial-intent", "wrong-intent", "missing-marker", "wrong-marker"] {
        let stage = root.join(failure); fs::create_dir(&stage).unwrap();
        let base = stage.join("base"); let registry = stage.join("registry");
        fs::create_dir(&base).unwrap(); fs::create_dir(&registry).unwrap();
        let binding = Binding { version: 2, project_id: PROJECT.into(), folder: named_folder(PROJECT, "首次名称"),
            base_sha256: base_hash(&base).unwrap(), creation_nonce: Some("a".repeat(64)) };
        let lock = registry.join(format!("{PROJECT}.lock"));
        if failure == "partial-intent" { fs::write(&lock, b"{\"version\":2,").unwrap(); }
        else if failure == "wrong-intent" {
            write_binding(&lock, &Binding { base_sha256: "other-base".into(), ..binding }).unwrap();
        } else {
            write_binding(&lock, &binding).unwrap();
            let target = base.join(&binding.folder); fs::create_dir(&target).unwrap();
            fs::write(target.join("keep.txt"), b"failure-evidence").unwrap();
            if failure == "wrong-marker" { write_binding(&target.join(".ai-canvas-native-project.json"),
                &Binding { version: 1, ..binding }).unwrap(); }
        }
        let original_intent = fs::read(&lock).unwrap();
        assert!(bind_root(&base, &registry, PROJECT, true, Some("改名也不能另建")).is_err());
        assert!(!registry.join(format!("{PROJECT}.json")).exists());
        assert!(!base.join(named_folder(PROJECT, "改名也不能另建")).exists());
        assert_eq!(fs::read(lock).unwrap(), original_intent);
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn media_references_never_accept_paths_or_unmapped_formats() {
    let hash = "a".repeat(64);
    let mut reference = NativeMediaReference { relative_path: format!("media/{hash}.png"), sha256: hash, bytes: 1, mime_type: "image/png".into() };
    assert!(validate_media_reference(&reference).is_ok());
    reference.relative_path = "../elsewhere.png".into();
    assert!(validate_media_reference(&reference).is_err());
    reference.relative_path = format!("media/{}.png", reference.sha256);
    reference.mime_type = "image/unknown".into();
    assert!(validate_media_reference(&reference).is_err());
    reference.mime_type = "image/png".into();
    reference.bytes = 32 * 1024 * 1024 + 1;
    assert!(validate_media_reference(&reference).is_err());
}

#[cfg(any(target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
mod unix_media {
    use super::*;
    use std::os::unix::fs::symlink;

    fn setup() -> (PathBuf, PathBuf) {
        let root = fixture();
        let base = root.join("base"); let registry = root.join("registry");
        fs::create_dir(&base).unwrap(); fs::create_dir(&registry).unwrap();
        let project = bind_root(&base, &registry, PROJECT, true, Some("蒙板素材")).unwrap();
        (root, project)
    }

    fn prepare_attachment(root: &Path, relative: &str) -> NodeTrashProof {
        let request = serde_json::from_str(r#"{"action":"prepare"}"#).unwrap();
        let response =
            unix_io::recycle_node_file(root, PROJECT, relative, request, || Ok(())).unwrap();
        let json = serde_json::to_value(&response).unwrap();
        assert_eq!(json["status"], "prepared");
        assert!(json["proof"]["stagedName"]
            .as_str()
            .unwrap()
            .starts_with("native-node-"));
        serde_json::from_value(json["proof"].clone()).unwrap()
    }

    #[test]
    fn node_attachment_round_trip_keeps_collision_and_allows_retry() {
        use NodeTrashRequest::{Restore, Stage};
        let root = fixture();
        fs::create_dir(root.join("镜头 1")).unwrap();
        let path = "镜头 1/河畔.PNG";
        let original = root.join(path);
        fs::write(&original, b"original").unwrap();
        let proof = prepare_attachment(&root, path);
        let staged = root.join(".trash").join(&proof.staged_name);
        assert_eq!(proof.bytes, 8);
        assert_eq!(proof.sha256, format!("{:x}", Sha256::digest(b"original")));
        assert!(!root.join(".trash").exists());
        let run =
            |request| unix_io::recycle_node_file(&root, PROJECT, path, request, || Ok(())).unwrap();
        let restore = || Restore {
            proof: proof.clone(),
        };
        assert!(matches!(run(restore()), NodeTrashResult::Untracked));
        assert!(!root.join(".trash").exists());
        assert!(matches!(
            run(Stage {
                proof: proof.clone()
            }),
            NodeTrashResult::Staged
        ));
        assert!(!original.exists());
        fs::write(&original, b"occupied").unwrap();
        assert!(matches!(run(restore()), NodeTrashResult::Occupied));
        assert_eq!(fs::read(&original).unwrap(), b"occupied");
        assert_eq!(fs::read(&staged).unwrap(), b"original");
        fs::remove_file(&original).unwrap();
        assert!(matches!(run(restore()), NodeTrashResult::Restored));
        assert!(!staged.exists());
        assert_eq!(fs::read(&original).unwrap(), b"original");
        assert!(matches!(run(restore()), NodeTrashResult::Untracked));
        assert_ne!(
            proof.staged_name,
            prepare_attachment(&root, path).staged_name
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn node_attachment_rejects_changed_source_receipt_and_recovery_destination() {
        use NodeTrashRequest::{Restore, Stage};
        let root = fixture();
        let path = "note.png";
        let original = root.join(path);
        fs::write(&original, b"photo").unwrap();
        let proof = prepare_attachment(&root, path);
        let staged = root.join(".trash").join(&proof.staged_name);
        let stage =
            |proof| unix_io::recycle_node_file(&root, PROJECT, path, Stage { proof }, || Ok(()));
        for name in [
            "../outside",
            ".trash/file",
            "native-image-12345678-1234-4123-8123-123456789abc.png",
        ] {
            assert!(stage(NodeTrashProof {
                staged_name: name.into(),
                ..proof.clone()
            })
            .is_err());
        }
        assert!(stage(NodeTrashProof {
            bytes: 6,
            ..proof.clone()
        })
        .is_err());
        assert!(stage(NodeTrashProof {
            sha256: "0".repeat(64),
            ..proof.clone()
        })
        .is_err());
        assert!(!root.join(".trash").exists());
        fs::write(&original, b"other").unwrap();
        assert!(stage(proof.clone()).is_err());
        assert_eq!(fs::read(&original).unwrap(), b"other");
        fs::write(&original, b"photo").unwrap();
        stage(proof.clone()).unwrap();
        let restore = |owner, relative| {
            unix_io::recycle_node_file(
                &root,
                owner,
                relative,
                Restore {
                    proof: proof.clone(),
                },
                || Ok(()),
            )
        };
        assert!(restore(PROJECT, "other.png").is_err());
        assert!(restore("p2-00000000-1111-4222-8333-123456789abc", path).is_err());
        assert!(!root.join("other.png").exists());
        assert_eq!(fs::read(&staged).unwrap(), b"photo");
        fs::write(&staged, b"other").unwrap();
        assert!(restore(PROJECT, path).is_err());
        assert!(!original.exists());
        assert_eq!(fs::read(&staged).unwrap(), b"other");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn node_attachment_rejects_links_directories_and_lost_project_ownership() {
        let root = fixture();
        let original = root.join("note.png");
        fs::write(&original, b"photo").unwrap();
        symlink(&original, root.join("link.png")).unwrap();
        symlink(&root, root.join("Group")).unwrap();
        fs::create_dir(root.join("folder.png")).unwrap();
        let prepare = |path| {
            unix_io::recycle_node_file(
                &root,
                PROJECT,
                path,
                NodeTrashRequest::Prepare {},
                || Ok(()),
            )
        };
        for path in ["link.png", "Group/note.png", "folder.png"] {
            assert!(prepare(path).is_err());
        }
        let hard = root.join("hard.png");
        fs::hard_link(&original, &hard).unwrap();
        assert!(prepare("hard.png").is_err());
        fs::remove_file(hard).unwrap();
        let proof = prepare_attachment(&root, "note.png");
        let request = || NodeTrashRequest::Stage {
            proof: proof.clone(),
        };
        let calls = std::cell::Cell::new(0);
        assert!(
            unix_io::recycle_node_file(&root, PROJECT, "note.png", request(), || {
                calls.set(calls.get() + 1);
                if calls.get() > 2 {
                    return Err(ERROR.into());
                }
                Ok(())
            })
            .is_err()
        );
        assert_eq!(calls.get(), 3);
        fs::rename(root.join(".trash"), root.join("outside")).unwrap();
        symlink(root.join("outside"), root.join(".trash")).unwrap();
        assert!(
            unix_io::recycle_node_file(&root, PROJECT, "note.png", request(), || Ok(())).is_err()
        );
        assert_eq!(fs::read(&original).unwrap(), b"photo");
        assert!(!root.join("outside").join(&proof.staged_name).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn native_named_image_rejects_linked_entries_and_busy_sources() {
        let root = fixture();
        let group = root.join("Group");
        let source = root.join("Picture.png");
        let external = root.join("outside");
        fs::create_dir(&external).unwrap();
        let bytes = b"single file";
        let hash = format!("{:x}", Sha256::digest(bytes));
        let attempt = || move_verified_named_image(&root, "move", "Picture.png", "Group/Picture.png",
            bytes.len() as u64, &hash, || Ok(()));
        fs::write(&source, bytes).unwrap();
        symlink(&external, &group).unwrap();
        assert!(attempt().is_err());
        assert!(!external.join("Picture.png").exists());
        fs::remove_file(&group).unwrap();
        fs::create_dir(&group).unwrap();
        let occupied = group.join("Picture.png");
        let missing = external.join("missing");
        symlink(&missing, &occupied).unwrap();
        assert!(attempt().is_err());
        assert_eq!(fs::read_link(&occupied).unwrap(), missing);
        assert!(!missing.exists());
        fs::remove_file(&occupied).unwrap();
        let alias = external.join("alias.png");
        fs::rename(&source, &alias).unwrap();
        symlink(&alias, &source).unwrap();
        assert!(attempt().is_err());
        fs::remove_file(&source).unwrap();
        fs::hard_link(&alias, &source).unwrap();
        assert!(attempt().is_err());
        fs::remove_file(&alias).unwrap();
        let locked = fs::File::open(&source).unwrap();
        FileExt::try_lock_exclusive(&locked).unwrap();
        assert!(attempt().is_err());
        drop(locked);
        assert_eq!(fs::read(&source).unwrap(), bytes);
        assert!(!group.join("Picture.png").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn native_named_image_rechecks_source_and_directory_handles_at_commit() {
        let root = fixture();
        let group = root.join("Group");
        let old = root.join("previous");
        let source = root.join("Picture.png");
        let bytes = b"same contents on distinct inodes";
        let hash = format!("{:x}", Sha256::digest(bytes));
        let size = bytes.len() as u64;
        fs::create_dir(&group).unwrap();
        fs::write(&source, bytes).unwrap();
        assert!(move_verified_named_image(&root, "move", "Picture.png", "Group/Picture.png", size, &hash, || {
            fs::rename(&source, root.join("first.png")).unwrap();
            fs::write(&source, bytes).unwrap();
            Ok(())
        }).is_err());
        assert_eq!(fs::read(root.join("first.png")).unwrap(), bytes);
        assert_eq!(fs::read(&source).unwrap(), bytes);
        assert!(move_verified_named_image(&root, "move", "Picture.png", "Group/Picture.png", size, &hash, || {
            fs::rename(&group, &old).unwrap();
            fs::create_dir(&group).unwrap();
            Ok(())
        }).is_err());
        assert!(!group.join("Picture.png").exists());
        assert!(!old.join("Picture.png").exists());
        assert_eq!(fs::read(&source).unwrap(), bytes);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn native_named_image_trash_is_private_and_inspection_does_not_create_or_move() {
        use std::os::unix::fs::MetadataExt;
        let root = fixture();
        let staged = ".trash/native-image-12345678-9012-4567-8901-234567890123.png";
        let folder = root.join(".trash");
        let bytes = b"named image";
        let size = bytes.len() as u64;
        let check = || unix_io::inspect_named_trash(&root, staged, size, || Ok(()));
        assert!(!check().unwrap());
        assert!(unix_io::prepare_named_trash(&root, || Err("changed".into())).is_err());
        assert!(!folder.exists());
        unix_io::prepare_named_trash(&root, || Ok(())).unwrap();
        unix_io::prepare_named_trash(&root, || Ok(())).unwrap();
        assert_eq!(fs::metadata(&folder).unwrap().mode() & 0o077, 0);
        assert!(!check().unwrap());
        let path = root.join(staged);
        fs::write(&path, bytes).unwrap();
        assert!(check().unwrap());
        assert!(unix_io::inspect_named_trash(&root, staged, size + 1, || Ok(())).is_err());
        assert!(unix_io::inspect_named_trash(&root, staged, size, || Err("changed".into())).is_err());
        assert!(unix_io::inspect_named_trash(&root, staged, size, || {
            fs::rename(&path, root.join("previous.png")).unwrap();
            fs::write(&path, bytes).unwrap();
            Ok(())
        }).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read(root.join("previous.png")).unwrap(), bytes);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn native_named_image_trash_refuses_symlinked_folder_and_file_and_multiple_links() {
        let root = fixture();
        let other = root.join("other");
        fs::create_dir(&other).unwrap();
        let folder = root.join(".trash");
        let staged = ".trash/native-video-12345678-9012-4567-8901-234567890123.mp4";
        let check = || unix_io::inspect_named_trash(&root, staged, 1, || Ok(()));
        symlink(&other, &folder).unwrap();
        assert!(unix_io::prepare_named_trash(&root, || Ok(())).is_err());
        assert!(check().is_err());
        assert_eq!(fs::read_dir(&other).unwrap().count(), 0);
        fs::remove_file(&folder).unwrap();
        unix_io::prepare_named_trash(&root, || Ok(())).unwrap();
        let path = root.join(staged);
        let original = other.join("movie.mp4");
        fs::write(&original, b"x").unwrap();
        symlink(&original, &path).unwrap();
        assert!(check().is_err());
        fs::remove_file(&path).unwrap();
        fs::hard_link(&original, &path).unwrap();
        assert!(check().is_err());
        assert_eq!(fs::read(&original).unwrap(), b"x");
        fs::remove_dir_all(root).unwrap();
    }

    fn mask() -> (Vec<u8>, NativeMediaReference, String) {
        let image = image::DynamicImage::ImageRgba8(image::RgbaImage::new(2, 2));
        let mut output = std::io::Cursor::new(Vec::new());
        image.write_to(&mut output, image::ImageFormat::Png).unwrap();
        let bytes = output.into_inner();
        let sha256 = format!("{:x}", Sha256::digest(&bytes));
        let reference = NativeMediaReference { relative_path: format!("media/{sha256}.png"), sha256,
            bytes: bytes.len() as u64, mime_type: "image/png".into() };
        let name = validate_media_reference(&reference).unwrap();
        (bytes, reference, name)
    }

    fn folder_manifest(updated_at: u64) -> crate::project_store::manifest::ProjectManifest {
        crate::project_store::manifest::ProjectManifest::new(
            PROJECT.into(), "媒体交付".into(), "standalone", updated_at, false,
        ).unwrap()
    }

    #[test]
    fn manifest_replacement_waits_for_media_verification_only_in_the_same_project() {
        use crate::project_store::manifest::{read_manifest, write_manifest_atomic};
        use std::sync::mpsc::{channel, RecvTimeoutError};
        use std::time::Duration;

        let root = fixture();
        let project = root.join("active");
        let other = root.join("other");
        fs::create_dir(&project).unwrap();
        fs::create_dir(&other).unwrap();
        let before = folder_manifest(1_700_000_000_000);
        let next = folder_manifest(before.updated_at + 1);
        write_manifest_atomic(&project, &before).unwrap();
        let (bytes, reference, name) = mask();
        std::thread::scope(|scope| {
            let (started, ready) = channel();
            let (completed, written) = channel();
            let active = &project;
            let separate = &other;
            let replacement = &next;
            unix_io::with_verified_directory(active, true, || Ok(()), |dir| {
                scope.spawn(move || {
                    write_manifest_atomic(separate, replacement).unwrap();
                    started.send(()).unwrap();
                    write_manifest_atomic(&active.join("."), replacement).unwrap();
                    completed.send(()).unwrap();
                });
                ready.recv_timeout(Duration::from_secs(5)).unwrap();
                assert_eq!(read_manifest(separate).unwrap().as_ref(), Some(replacement));
                assert_eq!(written.recv_timeout(Duration::from_millis(150)), Err(RecvTimeoutError::Timeout));
                assert_eq!(read_manifest(active).unwrap().as_ref(), Some(&before));
                dir.write(&name, &reference, &bytes)?;
                assert_eq!(dir.read(&name, &reference)?, bytes);
                Ok(())
            }).unwrap();
            written.recv_timeout(Duration::from_secs(5)).unwrap();
        });
        assert_eq!(read_manifest(&project).unwrap(), Some(next));
        let saved = unix_io::with_verified_directory(&project, false, || Ok(()), |dir| {
            dir.read(&name, &reference)
        }).unwrap();
        assert_eq!(saved, bytes);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn media_rejects_external_manifest_replacement_even_with_identical_contents() {
        use crate::project_store::manifest::{manifest_path, write_manifest_atomic};
        let project = fixture();
        let manifest = folder_manifest(1_700_000_000_000);
        write_manifest_atomic(&project, &manifest).unwrap();
        let result = unix_io::with_verified_directory(&project, true, || Ok(()), |_| {
            let path = manifest_path(&project);
            let external = project.join("new-manifest");
            fs::copy(&path, &external).unwrap();
            fs::rename(external, path).unwrap();
            Ok(())
        });
        assert!(result.is_err());
        // 失败后正常保存可继续进行，不沿用失效的归属证明。
        write_manifest_atomic(&project, &manifest).unwrap();
        unix_io::with_verified_directory(&project, false, || Ok(()), |_| Ok(())).unwrap();
        fs::remove_dir_all(project).unwrap();
    }

    #[test]
    fn mask_publication_is_exclusive_round_trips_and_reuses_valid_content_after_reopen() {
        let (root, project) = setup();
        let (bytes, reference, name) = mask();
        let directory = unix_io::Directory::open(&project, true).unwrap();
        directory.write(&name, &reference, &bytes).unwrap();
        assert_eq!(directory.read(&name, &reference).unwrap(), bytes);
        directory.write(&name, &reference, &bytes).unwrap();
        assert_eq!(fs::read_dir(project.join("media")).unwrap().count(), 1);
        drop(directory);
        assert_eq!(bind_root(&root.join("base"), &root.join("registry"), PROJECT, false, None).unwrap(), project);
        let reopened = unix_io::Directory::open(&project, false).unwrap();
        assert_eq!(reopened.read(&name, &reference).unwrap(), bytes);
        drop(reopened); fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn malformed_existing_content_is_preserved_and_never_overwritten() {
        let (root, project) = setup();
        let (bytes, reference, name) = mask();
        let directory = unix_io::Directory::open(&project, true).unwrap();
        let target = project.join("media").join(&name);
        for invalid in [b"short".to_vec(), vec![0; bytes.len()]] {
            fs::write(&target, &invalid).unwrap();
            assert!(directory.read(&name, &reference).is_err());
            assert!(directory.write(&name, &reference, &bytes).is_err());
            assert_eq!(fs::read(&target).unwrap(), invalid);
        }
        drop(directory); fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn incomplete_staging_is_reused_without_poisoning_the_final_content_filename() {
        let (root, project) = setup();
        let bytes = format!("\"{}\"", "0123456789".repeat(8192)).into_bytes();
        let sha256 = format!("{:x}", Sha256::digest(&bytes));
        let name = format!("{sha256}.json");
        let reference = NativeMediaReference { relative_path: format!("media/{name}"), sha256,
            bytes: bytes.len() as u64, mime_type: "application/json".into() };
        let prefix = &bytes[..70 * 1024 + 1];
        let directory = unix_io::Directory::open(&project, true).unwrap();
        assert!(directory.write(&name, &reference, prefix).is_err());
        assert!(!project.join("media").join(&name).exists());
        let staging = fs::read_dir(project.join("media")).unwrap().next().unwrap().unwrap().path();
        assert!(staging.file_name().unwrap().to_str().unwrap().starts_with(".native-media-"));
        assert_eq!(fs::read(&staging).unwrap(), prefix);
        assert!(directory.write(&name, &reference, prefix).is_err());
        assert_eq!(fs::read_dir(project.join("media")).unwrap().count(), 1);
        let mut changed = prefix.to_vec();
        *changed.last_mut().unwrap() ^= 1;
        fs::write(&staging, &changed).unwrap();
        assert!(directory.write(&name, &reference, &bytes).is_err());
        assert_eq!(fs::read(&staging).unwrap(), changed);
        assert!(!project.join("media").join(&name).exists());
        fs::write(&staging, prefix).unwrap();
        directory.write(&name, &reference, &bytes).unwrap();
        assert_eq!(directory.read(&name, &reference).unwrap(), bytes);
        assert!(!staging.exists());
        assert_eq!(fs::read_dir(project.join("media")).unwrap().count(), 1);
        drop(directory); fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn complete_staging_survives_reopen_and_legacy_random_material_is_retained() {
        let (root, project) = setup();
        let (bytes, reference, name) = mask();
        let directory = unix_io::Directory::open(&project, true).unwrap();
        let staging = project.join("media").join(format!(".native-media-{name}.pending"));
        let legacy = project.join("media").join(format!(".native-media-{}.pending", "a".repeat(64)));
        fs::write(&staging, &bytes).unwrap(); fs::write(&legacy, b"legacy recovery").unwrap();
        drop(directory);
        let reopened = unix_io::Directory::open(&project, false).unwrap();
        reopened.write(&name, &reference, &bytes).unwrap();
        assert_eq!(reopened.read(&name, &reference).unwrap(), bytes);
        assert!(!staging.exists());
        assert_eq!(fs::read(&legacy).unwrap(), b"legacy recovery");
        assert_eq!(fs::read_dir(project.join("media")).unwrap().count(), 2);
        drop(reopened); fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unrelated_long_locked_and_linked_stages_are_preserved_without_new_files() {
        let (root, project) = setup();
        let (bytes, reference, name) = mask();
        let directory = unix_io::Directory::open(&project, true).unwrap();
        let staging = project.join("media").join(format!(".native-media-{name}.pending"));
        for invalid in [b"unrelated".to_vec(), vec![0; bytes.len() + 1]] {
            fs::write(&staging, &invalid).unwrap();
            for _ in 0..2 { assert!(directory.write(&name, &reference, &bytes).is_err()); }
            assert_eq!(fs::read(&staging).unwrap(), invalid);
            assert_eq!(fs::read_dir(project.join("media")).unwrap().count(), 1);
        }
        fs::write(&staging, &bytes[..8]).unwrap();
        let locked = OpenOptions::new().read(true).write(true).open(&staging).unwrap();
        FileExt::try_lock_exclusive(&locked).unwrap();
        assert!(directory.write(&name, &reference, &bytes).is_err());
        assert_eq!(fs::read(&staging).unwrap(), bytes[..8]);
        drop(locked); fs::remove_file(&staging).unwrap();
        let outside = root.join("original.png"); fs::write(&outside, &bytes[..8]).unwrap();
        for hard_link in [false, true] {
            if hard_link { fs::hard_link(&outside, &staging).unwrap(); } else { symlink(&outside, &staging).unwrap(); }
            assert!(directory.write(&name, &reference, &bytes).is_err());
            assert_eq!(fs::read(&outside).unwrap(), bytes[..8]);
            assert_eq!(fs::read_dir(project.join("media")).unwrap().count(), 1);
            fs::remove_file(&staging).unwrap();
        }
        assert!(!project.join("media").join(name).exists());
        drop(directory); fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn symbolic_media_directories_and_symbolic_ancestors_are_rejected() {
        let (root, project) = setup();
        let outside = root.join("outside"); fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), b"original").unwrap();
        symlink(&outside, project.join("media")).unwrap();
        assert!(unix_io::Directory::open(&project, true).is_err());
        assert_eq!(fs::read(outside.join("keep.txt")).unwrap(), b"original");
        fs::remove_file(project.join("media")).unwrap();
        let alias = root.join("alias"); symlink(project.parent().unwrap(), &alias).unwrap();
        assert!(unix_io::Directory::open(&alias.join(project.file_name().unwrap()), true).is_err());
        assert!(!project.join("media").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn symbolic_and_hard_link_media_files_cannot_escape_the_project_boundary() {
        let (root, project) = setup();
        let (bytes, reference, name) = mask();
        let directory = unix_io::Directory::open(&project, true).unwrap();
        let outside = root.join("original.png"); fs::write(&outside, &bytes).unwrap();
        let target = project.join("media").join(&name);
        symlink(&outside, &target).unwrap();
        assert!(directory.read(&name, &reference).is_err());
        assert!(directory.write(&name, &reference, &bytes).is_err());
        fs::remove_file(&target).unwrap(); fs::hard_link(&outside, &target).unwrap();
        assert!(directory.read(&name, &reference).is_err());
        assert!(directory.write(&name, &reference, &bytes).is_err());
        assert_eq!(fs::read(outside).unwrap(), bytes);
        drop(directory); fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replaced_root_or_media_directories_never_redirect_an_opened_operation() {
        let (root, project) = setup();
        let (bytes, reference, name) = mask();
        let directory = unix_io::Directory::open(&project, true).unwrap();
        let moved = project.with_file_name("original-root"); fs::rename(&project, &moved).unwrap();
        fs::create_dir(&project).unwrap(); fs::create_dir(project.join("media")).unwrap();
        fs::copy(moved.join(".ai-canvas-native-project.json"), project.join(".ai-canvas-native-project.json")).unwrap();
        assert!(directory.write(&name, &reference, &bytes).is_err());
        assert!(!moved.join("media").join(&name).exists());
        assert!(!project.join("media").join(&name).exists());
        drop(directory);

        let directory = unix_io::Directory::open(&project, true).unwrap();
        let original_media = project.join("original-media"); fs::rename(project.join("media"), &original_media).unwrap();
        fs::create_dir(project.join("media")).unwrap();
        assert!(directory.write(&name, &reference, &bytes).is_err());
        assert!(!original_media.join(&name).exists());
        assert!(!project.join("media").join(&name).exists());
        drop(directory); fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replaced_or_mutated_ownership_markers_fail_closed_even_with_the_same_path() {
        let (root, project) = setup();
        let (bytes, reference, name) = mask();
        let directory = unix_io::Directory::open(&project, true).unwrap();
        let marker = project.join(".ai-canvas-native-project.json");
        let original = fs::read(&marker).unwrap();
        fs::write(&marker, b"{}").unwrap();
        assert!(directory.write(&name, &reference, &bytes).is_err());
        fs::write(&marker, &original).unwrap();
        let previous = project.join("original-marker"); fs::rename(&marker, &previous).unwrap();
        fs::write(&marker, &original).unwrap();
        assert!(directory.write(&name, &reference, &bytes).is_err());
        assert!(!project.join("media").join(&name).exists());
        drop(directory); fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
#[test]
fn native_named_image_group_moves_one_physical_file_and_refuses_collisions() {
    let root = fixture();
    fs::create_dir(root.join("Group 2")).unwrap();
    let bytes = b"disposable image movement fixture";
    let hash = format!("{:x}", Sha256::digest(bytes));
    let size = bytes.len() as u64;
    let original = root.join("Example.png");
    let grouped = root.join("Group 2/Example.png");
    fs::write(&original, bytes).unwrap();
    assert!(move_verified_named_image(&root, "move", "Example.png", "Group 2/Example.png", size, &"0".repeat(64), || Ok(())).is_err());
    assert_eq!(fs::read(&original).unwrap(), bytes);
    assert!(!grouped.exists());
    fs::write(&grouped, b"unrelated").unwrap();
    assert!(move_verified_named_image(&root, "move", "Example.png", "Group 2/Example.png", size, &hash, || Ok(())).is_err());
    assert_eq!(fs::read(&original).unwrap(), bytes);
    assert_eq!(fs::read(&grouped).unwrap(), b"unrelated");
    fs::remove_file(&grouped).unwrap();
    assert!(move_verified_named_image(&root, "move", "Example.png", "Group 2/Example.png", size, &hash, || Err("root changed".into())).is_err());
    move_verified_named_image(&root, "move", "Example.png", "Group 2/Example.png", size, &hash, || Ok(())).unwrap();
    assert!(!original.exists());
    assert_eq!(fs::read(&grouped).unwrap(), bytes);
    assert_eq!(fs::read_dir(root.join("Group 2")).unwrap().count(), 1);
    move_verified_named_image(&root, "move", "Group 2/Example.png", "Example.png", size, &hash, || Ok(())).unwrap();
    assert!(!grouped.exists());
    assert_eq!(fs::read(&original).unwrap(), bytes);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn node_attachment_accepts_only_ordinary_media_and_closed_requests() {
    for path in [
        "图片.png",
        "目录 2/scene.mp4",
        "voice.ogg",
        "剧本.txt",
        "captions.srt",
    ] {
        assert!(safe_node_attachment(path), "{path}");
    }
    for path in [
        "",
        "../file.png",
        "/absolute.png",
        "C:\\outside.png",
        "a/b/file.png",
        "a//file.png",
        ".trash/old.png",
        ".aicanvas/cover.webp",
        ".agent-workspace/file.txt",
        "archive-assets/file.png",
        "imports/file.png",
        "roots/photo.png",
        "MEDIA/file.png",
        "AppData/a.png",
        "agent-private/a.png",
        "plugin-private/a.png",
        "blender-private/a.png",
        "secrets/file.txt",
        "director/file.png",
        "Library/file.png",
        "manuscripts/file.txt",
        "agent-teams/file.txt",
        "agent-results/file.txt",
        "asset-image-references/ref.png",
        "project.aicproj",
        "project.db",
        "file.sh",
        "data.json",
        "NUL.txt",
        "file.png\0",
    ] {
        assert!(!safe_node_attachment(path), "{path}");
    }
    for input in [
        r#"{"action":"list"}"#,
        r#"{"action":"prepare","target":"elsewhere"}"#,
        r#"{"action":"restore"}"#,
        r#"{"action":"stage","proof":{"stagedName":"missing"}}"#,
    ] {
        assert!(serde_json::from_str::<NodeTrashRequest>(input).is_err());
    }
}

#[test]
fn native_named_image_group_path_policy_excludes_reserved_and_nested_paths() {
    assert!(safe_named_image_placement("Group 2/file.png"));
    assert!(safe_named_image_placement("image.webp"));
    for invalid in ["../file.png", "Group/Sub/file.png", "media/file.png", "archive-assets/file.png",
      "con/file.png", "Group/aux.png", "Group/file.mp4", "Group\\file.png", "Group./file.png"] {
        assert!(!safe_named_image_placement(invalid), "{invalid}");
    }
}

#[test]
fn native_named_image_recycle_paths_are_valid_only_for_matching_direction_and_type() {
    let staged = ".trash/native-image-12345678-9012-4567-8901-234567890123.png";
    assert!(safe_named_image_move_pair("trash", "Picture.PNG", staged));
    assert!(safe_named_image_move_pair("restore", staged, "Group 2/Picture.PNG"));
    assert!(!safe_named_image_move_pair("move", "Picture.png", staged));
    assert!(!safe_named_image_move_pair("trash", staged, "Picture.png"));
    assert!(!safe_named_image_move_pair("restore", staged, "Picture.jpg"));
    assert!(!safe_named_image_move_pair("trash", "Picture.png", ".trash/Picture.png"));
    assert!(!safe_named_image_move_pair("restore", staged, "../Picture.png"));
}

#[test]
fn native_named_image_trash_operations_require_matching_typed_paths_and_direction() {
    let image = ".trash/native-image-12345678-9012-4567-8901-234567890123.png";
    let video = ".trash/native-video-12345678-9012-4567-8901-234567890123.mp4";
    for (original, staged) in [("Group/Picture.PNG", image), ("Movie.MP4", video)] {
        assert!(safe_named_image_move_pair("prepare-trash", original, staged));
        assert!(safe_named_image_move_pair("inspect-trash", staged, original));
        assert!(!safe_named_image_move_pair("prepare-trash", staged, original));
        assert!(!safe_named_image_move_pair("inspect-trash", original, staged));
        for bad in [".trash/item.png", ".hidden/file.png", ".trash/../Picture.png", ".trash/child/item.mp4"] {
            assert!(!safe_named_image_move_pair("prepare-trash", original, bad));
            assert!(!safe_named_image_move_pair("inspect-trash", bad, original));
        }
    }
    assert!(!safe_named_image_move_pair("inspect-trash", video, "Group/Movie.mp4"));
    assert!(!safe_named_image_move_pair("prepare-trash", "Picture.jpg", image));
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
#[test]
fn native_named_image_round_trip_preserves_one_copy_and_rejects_invalid_proofs() {
    let root = fixture();
    fs::create_dir(root.join("分组")).unwrap();
    fs::create_dir(root.join(".trash")).unwrap();
    let original = "示例.PNG";
    let grouped = "分组/示例.PNG";
    let staged = ".trash/native-image-12345678-9012-4567-8901-234567890123.png";
    let payload = std::env::var("MOVE_TEST_NONCE").ok().filter(|s| !s.is_empty() && s.len() <= 128)
        .unwrap_or_else(|| crate::comfyui::media_source::new_id().unwrap());
    let size = payload.len() as u64;
    let hash = format!("{:x}", Sha256::digest(payload.as_bytes()));
    fs::write(root.join(original), &payload).unwrap();
    for invalid in [0, size - 1, size + 1, (512 << 20) + 1] {
        assert!(move_verified_named_image(&root, "move", original, grouped, invalid, &hash, || Ok(())).is_err());
    }
    for (action, from, to, retained) in [
        ("move", original, grouped, grouped), ("trash", grouped, staged, staged),
        ("verify-trash", staged, grouped, staged), ("restore", staged, grouped, grouped),
        ("move", grouped, original, original),
    ] {
        move_verified_named_image(&root, action, from, to, size, &hash, || Ok(())).unwrap();
        for name in [original, grouped, staged] {
            assert_eq!(root.join(name).exists(), name == retained, "{action}: {name}");
        }
        assert_eq!(fs::read_to_string(root.join(retained)).unwrap(), payload);
    }
    let restored = fs::read_to_string(root.join(original)).unwrap();
    println!("image nonce input={payload} restored={restored}");
    fs::remove_dir_all(root).unwrap();
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
#[test]
fn native_named_image_recycle_preserves_unique_bytes_and_refuses_occupied_restore() {
    let root = fixture();
    fs::create_dir(root.join(".trash")).unwrap();
    let staged = ".trash/native-image-12345678-9012-4567-8901-234567890123.png";
    let original = "Picture.png";
    let bytes = b"disposable generated-image recycle fixture";
    let hash = format!("{:x}", Sha256::digest(bytes));
    let size = bytes.len() as u64;
    fs::write(root.join(original), bytes).unwrap();
    move_verified_named_image(&root, "trash", original, staged, size, &hash, || Ok(())).unwrap();
    assert!(!root.join(original).exists());
    assert_eq!(fs::read(root.join(staged)).unwrap(), bytes);
    assert!(move_verified_named_image(&root, "verify-trash", staged, original, size, &"0".repeat(64), || Ok(())).is_err());
    move_verified_named_image(&root, "verify-trash", staged, original, size, &hash, || Ok(())).unwrap();
    assert!(!root.join(original).exists());
    fs::write(root.join(original), b"unrelated").unwrap();
    assert!(move_verified_named_image(&root, "restore", staged, original, size, &hash, || Ok(())).is_err());
    assert_eq!(fs::read(root.join(original)).unwrap(), b"unrelated");
    assert_eq!(fs::read(root.join(staged)).unwrap(), bytes);
    fs::remove_file(root.join(original)).unwrap();
    move_verified_named_image(&root, "restore", staged, original, size, &hash, || Ok(())).unwrap();
    assert_eq!(fs::read(root.join(original)).unwrap(), bytes);
    assert!(!root.join(staged).exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn native_named_video_recycle_accepts_only_root_videos_and_matching_private_names() {
    let id = "12345678-9012-4567-8901-234567890123";
    for extension in ["mp4", "mov", "mkv", "webm"] {
        let original = format!("生成视频_3.{}", extension.to_ascii_uppercase());
        let staged = format!(".trash/native-video-{id}.{extension}");
        assert!(safe_named_image_move_pair("trash", &original, &staged), "{extension}");
        assert!(safe_named_image_move_pair("restore", &staged, &original));
        assert!(safe_named_image_move_pair("verify-trash", &staged, &original));
        assert!(!safe_named_image_move_pair("move", &original, &staged));
        assert!(!safe_named_image_move_pair("move", &original, &format!("other.{extension}")));
        assert!(!safe_named_image_move_pair("trash", &staged, &original));
        assert!(!safe_named_image_move_pair("restore", &original, &staged));
    }
    let staged = format!(".trash/native-video-{id}.mp4");
    for invalid in ["../a.mp4", "Group/a.mp4", r"Group\a.mp4", "/a.mp4", "C:a.mp4", ".a.mp4",
        " a.mp4", "aux.mp4", "COM¹.mp4", "con .mp4", "a:stream.mp4", "a.mov", "a.png"] {
        assert!(!safe_named_image_move_pair("trash", invalid, &staged), "{invalid}");
        assert!(!safe_named_image_move_pair("restore", &staged, invalid), "{invalid}");
        assert!(!safe_named_image_move_pair("verify-trash", &staged, invalid), "{invalid}");
    }
    for invalid in [format!(".trash/native-image-{id}.mp4"), format!(".trash/native-video-{id}.MP4"),
        format!("nested/{staged}"), ".trash/native-video-123.mp4".into()] {
        assert!(!safe_named_image_move_pair("trash", "a.mp4", &invalid), "{invalid}");
        assert!(!safe_named_image_move_pair("restore", &invalid, "a.mp4"), "{invalid}");
    }
    for extension in ["png", "avi", "exe"] {
        assert!(!safe_named_image_move_pair("trash", &format!("a.{extension}"), &format!(".trash/native-video-{id}.{extension}")));
    }
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
#[test]
fn native_named_video_recycle_checks_ownership_and_bytes_and_never_replaces() {
    let original = "生成视频_3.MP4";
    let staged = ".trash/native-video-12345678-9012-4567-8901-234567890123.mp4";
    assert!(safe_named_image_move_pair("trash", original, staged));
    let root = fixture();
    fs::create_dir(root.join(".trash")).unwrap();
    let from = root.join(original);
    let to = root.join(staged);
    let payload = crate::comfyui::media_source::new_id().unwrap();
    let size = payload.len() as u64;
    let hash = format!("{:x}", Sha256::digest(payload.as_bytes()));
    let wrong = "0".repeat(64);
    fs::write(&from, &payload).unwrap();
    let trash = || move_verified_named_image(&root, "trash", original, staged, size, &hash, || Ok(()));
    let restore = || move_verified_named_image(&root, "restore", staged, original, size, &hash, || Ok(()));
    assert!(move_verified_named_image(&root, "trash", original, staged, size, &hash, || Err("changed".into())).is_err());
    assert!(move_verified_named_image(&root, "trash", original, staged, size, &wrong, || Ok(())).is_err());
    assert!(move_verified_named_image(&root, "trash", original, staged, size + 1, &hash, || Ok(())).is_err());
    let alias = root.join("linked.mp4");
    fs::hard_link(&from, &alias).unwrap();
    assert!(trash().is_err());
    fs::remove_file(alias).unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let _locked = OpenOptions::new().read(true).share_mode(0).open(&from).unwrap();
        assert!(trash().is_err());
    }
    assert!(!to.exists());
    fs::write(&to, b"unrelated").unwrap();
    assert!(trash().is_err());
    assert_eq!(fs::read(&to).unwrap(), b"unrelated");
    assert_eq!(fs::read_to_string(&from).unwrap(), payload);
    fs::remove_file(&to).unwrap();
    trash().unwrap();
    assert!(!from.exists());
    assert_eq!(fs::read_to_string(&to).unwrap(), payload);
    assert!(move_verified_named_image(&root, "verify-trash", staged, original, size, &wrong, || Ok(())).is_err());
    move_verified_named_image(&root, "verify-trash", staged, original, size, &hash, || Ok(())).unwrap();
    assert!(!from.exists());
    fs::write(&from, b"occupied").unwrap();
    assert!(restore().is_err());
    assert_eq!(fs::read(&from).unwrap(), b"occupied");
    assert_eq!(fs::read_to_string(&to).unwrap(), payload);
    fs::remove_file(&from).unwrap();
    restore().unwrap();
    assert!(!to.exists());
    let restored = fs::read_to_string(from).unwrap();
    assert_eq!(restored, payload);
    println!("video nonce input={payload} restored={restored}");
    fs::remove_dir_all(root).unwrap();
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
#[test]
fn native_named_image_process_claim_rejects_renderer_reload_inflight_and_stale_replay() {
    let mut claims = NamedImageMoveClaims::new();
    change_named_image_move_claim(&mut claims, "project-a", Some("renderer-old")).unwrap();
    start_named_image_move_claim(&mut claims, "project-a", "renderer-old").unwrap();
    assert!(change_named_image_move_claim(&mut claims, "project-a", None).is_err());
    assert!(change_named_image_move_claim(&mut claims, "project-a", Some("renderer-new")).is_err());
    assert!(start_named_image_move_claim(&mut claims, "project-a", "renderer-old").is_err());
    change_named_image_move_claim(&mut claims, "project-b", Some("other-owner")).unwrap();
    claims.get_mut("project-a").unwrap().1 = false; // equivalent to the worker's Drop
    change_named_image_move_claim(&mut claims, "project-a", None).unwrap();
    assert!(start_named_image_move_claim(&mut claims, "project-a", "renderer-old").is_err());
    change_named_image_move_claim(&mut claims, "project-a", Some("renderer-new")).unwrap();
    assert!(start_named_image_move_claim(&mut claims, "project-a", "renderer-old").is_err());
    start_named_image_move_claim(&mut claims, "project-a", "renderer-new").unwrap();
}

#[test]
fn revoked_or_superseded_editor_bind_cannot_restore_an_old_session() {
    let request = |id: &str| std::sync::Arc::new(VideoEditorLease {
        project_id: "project".into(), canvas_id: "canvas".into(), session_id: id.into(),
    });
    let mut state = EditorBindings::default();
    let first = request("first");
    state.pending = Some(first.clone());
    state.revoke("first");
    assert!(state.finish(&first, Ok("old".into())).is_err());
    let current = request("current");
    state.pending = Some(current.clone());
    assert!(state.finish(&first, Ok("old".into())).is_err());
    state.finish(&current, Ok("current".into())).unwrap();
    state.revoke("first");
    assert_eq!(state.active.unwrap().session_id, "current");
}
