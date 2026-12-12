//! 合成任务模拟排队、取消与提交竞争，以及重启时不确定记录的识别。
use super::*;
use std::fs;
pub(super) struct Temp(pub(super) PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(super) fn fixture() -> (Temp, Arc<Job>) {
    let root = std::env::temp_dir().join(format!(
        "file-job-{:x}",
        RandomState::new().build_hasher().finish()
    ));
    fs::create_dir(&root).unwrap();
    let dir = root.clone();
    (
        Temp(root),
        Job::new("pack", Box::new(move || Ok(dir.clone()))),
    )
}
#[test]
fn paused_then_cancelled_job_never_starts() {
    let (_dir, j) = fixture();
    j.change("pause").unwrap();
    assert!(!j.start().unwrap());
    assert_eq!(
        j.snapshot(Instant::now() + Duration::from_secs(300)).phase,
        "paused"
    );
    j.change("resume").unwrap();
    j.change("cancel").unwrap();
    assert!(j.start().is_err());
}
#[test]
fn cancellation_after_copy_preserves_destination() {
    let (dir, j) = fixture();
    let dest = dir.0.join("archive");
    fs::write(&dest, "old").unwrap();
    assert!(j.start().unwrap());
    let result: Result<(), TestError> = j.execute(|| {
        let tmp = dir.0.join("copy");
        fs::write(&tmp, "new").unwrap();
        j.change("cancel").unwrap();
        commit().map_err(TestError::job_error)?;
        fs::rename(tmp, &dest).unwrap();
        Ok(())
    });
    assert!(result.is_err());
    assert_eq!(fs::read_to_string(dest).unwrap(), "old");
    assert!(journal::review(&dir.0, None).unwrap().is_empty());
    assert!(checkpoint(0, 1).is_ok());
}
#[test]
fn timeout_revokes_publish_but_progress_keeps_it_alive() {
    let (_dir, j) = fixture();
    j.start().unwrap();
    assert_eq!(
        j.snapshot(Instant::now() + Duration::from_secs(59)).phase,
        "running"
    );
    assert_eq!(
        j.snapshot(Instant::now() + Duration::from_secs(61)).phase,
        "stopping"
    );
    assert!(j.enter_commit().is_err());
}
#[test]
fn interrupted_commit_reappears_after_restart_and_ack_never_replays() {
    let (dir, j) = fixture();
    j.start().unwrap();
    j.enter_commit().unwrap();
    assert!(j.change("cancel").is_err());
    assert_eq!(
        j.snapshot(Instant::now() + Duration::from_secs(31)).phase,
        "checking"
    );
    let id = j.id.clone();
    assert!(journal::review(&dir.0, Some(&id)).unwrap().is_empty());
    drop(j);
    let rows = journal::review(&dir.0, None).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, id);
    assert_eq!(journal::review(&dir.0, Some("../other")).unwrap().len(), 1);
    assert!(journal::review(&dir.0, Some(&id)).unwrap().is_empty());
    assert!(journal::review(&dir.0, None).unwrap().is_empty());
}
#[derive(Debug)]
struct TestError;
impl FromJobError for TestError {
    fn job_error(_: String) -> Self {
        Self
    }
}
#[test]
fn success_retires_marker_and_preserves_counters() {
    let (dir, j) = fixture();
    j.start().unwrap();
    j.execute(|| -> Result<(), TestError> {
        checkpoint(4096, 1).unwrap();
        commit().unwrap();
        Ok(())
    })
    .unwrap();
    assert_eq!(j.snapshot(Instant::now()).bytes, 4096);
    assert!(journal::review(&dir.0, None).unwrap().is_empty());
}

#[test]
fn marker_cleanup_error_preserves_successful_receipt() {
    let (dir, j) = fixture();
    j.start().unwrap();
    let result = j.execute(|| -> Result<_, TestError> {
        commit().unwrap();
        let path = dir
            .0
            .join("file-job-checks-v1")
            .join(format!("pack-{}.check", j.id));
        fs::rename(&path, path.with_extension("moved")).unwrap();
        Ok("verified receipt")
    });
    assert_eq!(result.unwrap(), "verified receipt");
    assert_eq!(j.snapshot(Instant::now()).phase, "review");
}

#[test]
fn dropping_observer_revokes_only_precommit_work() {
    let (_first, pre) = fixture();
    let (_second, submitted) = fixture();
    let a = Registration::new(&pre).unwrap();
    let b = Registration::new(&submitted).unwrap();
    pre.start().unwrap();
    submitted.start().unwrap();
    submitted.enter_commit().unwrap();
    drop((a, b));
    assert!(pre.enter_commit().is_err());
    assert_eq!(submitted.snapshot(Instant::now()).phase, "committing");
    let jobs = JOBS.lock().unwrap();
    assert!(!jobs.contains_key(&pre.id) && !jobs.contains_key(&submitted.id));
}

#[test]
fn process_exit_either_side_of_copy_publication_never_replays_or_removes_source() {
    const STEP: &str = "AI_CANVAS_TEST_EXIT_STEP";
    if let Ok(step) = std::env::var(STEP) {
        let root = std::env::current_dir().unwrap();
        let dir = root.clone();
        let job = Job::new("copy", Box::new(move || Ok(dir.clone())));
        job.start().unwrap();
        let mut input = fs::File::open(root.join("fixture.source")).unwrap();
        let result: Result<(), String> = job.execute(|| {
            crate::file_transfer::stream_to_file(
                "exit", &mut input, &root.join("fixture.target"), Some(4), Some(4), Some(4),
                || Ok(false), |_| {}, |part| {
                    assert_eq!(fs::read(part).unwrap(), b"data");
                    if step == "stage" { std::process::exit(70); }
                    commit()?;
                    if step == "before" { std::process::exit(71); }
                    Ok(())
                },
            )?;
            std::process::exit(72);
        });
        panic!("child exited early: {result:?}");
    }
    for (step, code) in [("stage", 70), ("before", 71), ("after", 72)] {
        let (dir, _) = fixture();
        fs::write(dir.0.join("fixture.source"), b"data").unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .current_dir(&dir.0).env(STEP, step)
            .arg("process_exit_either_side_of_copy_publication")
            .status().unwrap();
        assert_eq!(status.code(), Some(code));
        let rows = journal::review(&dir.0, None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, "copy");
        let part = dir.0.join(format!(".fixture.target.{}.part", rows[0].id));
        assert_eq!(part.is_file(),step != "after");
        assert!(journal::review(&dir.0, Some(&rows[0].id)).unwrap().is_empty());
        assert_eq!(fs::read(dir.0.join("fixture.source")).unwrap(), b"data");
        let target = dir.0.join("fixture.target");
        assert_eq!(target.exists(), step == "after");
        if target.exists() { assert_eq!(fs::read(target).unwrap(), b"data"); }
    }
}

#[test]
fn failed_copy_removes_only_its_owned_stage_and_retires_prompt() {
    let (dir, _) = fixture();
    let root = dir.0.clone();
    let job = Job::new("copy", Box::new(move || Ok(root.clone())));
    job.start().unwrap();
    let target = dir.0.join("target");
    let result = job.execute(|| {
        crate::file_transfer::stream_to_file(
            "cancel", &mut &b"data"[..], &target, Some(4), Some(4), Some(4),
            || Ok(false), |_| {}, |_| Err("changed".into()),
        )
    });
    assert!(result.is_err());
    drop(job);
    assert!(!target.exists());
    assert!(journal::review(&dir.0, None).unwrap().is_empty());
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
}
