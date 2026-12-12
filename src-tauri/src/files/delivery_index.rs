//! Only remembers directory names. Every active request still goes through the
//! pinned mailbox checks, including after a late request.json publication.
use super::{
    read_receipt, read_request, valid_hash, Mailbox, PendingRequest, ReceiptStatus, MAX_PENDING,
};
use std::{
    collections::{BTreeSet, HashSet},
    fs, io,
    path::PathBuf,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant, SystemTime},
};

const MAX_NAMES: usize = 16_384;
const RECONCILE: Duration = Duration::from_secs(30);
static INDEX: LazyLock<Mutex<Index>> = LazyLock::new(Default::default);

#[derive(Default)]
struct Index {
    root: PathBuf,
    refreshed: Option<Instant>,
    modified: Option<SystemTime>,
    completed: HashSet<String>,
    active: BTreeSet<String>,
    cursor: String,
    overflow: bool,
    #[cfg(test)]
    examined: usize,
}

pub(super) fn pending(mailbox: &Mailbox) -> io::Result<Vec<PendingRequest>> {
    // Do not serialize workers on storage latency. A competing read may rebuild.
    let mut index = INDEX
        .lock()
        .map(|mut slot| std::mem::take(&mut *slot))
        .unwrap_or_default();
    let rows = index.list(mailbox)?;
    if let Ok(mut slot) = INDEX.lock() {
        *slot = index;
    }
    Ok(rows)
}

impl Index {
    fn list(&mut self, mailbox: &Mailbox) -> io::Result<Vec<PendingRequest>> {
        let dir = mailbox.root.join("deliveries");
        if self.root != dir {
            *self = Self {
                root: dir,
                ..Self::default()
            };
        }
        let modified = fs::symlink_metadata(&self.root)?.modified().ok();
        let reconcile = self
            .refreshed
            .is_none_or(|last| last.elapsed() >= RECONCILE);
        if reconcile {
            self.completed.clear();
        }
        if reconcile || self.overflow || modified.is_none() || self.modified != modified {
            self.enumerate()?;
            self.modified = modified;
            if reconcile {
                self.refreshed = Some(Instant::now());
            }
        }

        // One page per call. Resume beyond the previous ID so a full page of
        // needsReview or broken entries cannot permanently hide later arrivals.
        let mut rows = Vec::new();
        let mut completed = Vec::new();
        let start = self.cursor.clone();
        use std::ops::Bound::{Excluded, Included, Unbounded};
        let after = self
            .active
            .range::<String, _>((Excluded(&start), Unbounded));
        let wrap = self
            .active
            .range::<String, _>((Unbounded, Included(&start)));
        for id in after.chain(wrap) {
            self.cursor.clone_from(id);
            #[cfg(test)]
            {
                self.examined += 1;
            }
            let Ok((path, _pin)) = mailbox.request_directory(id) else {
                continue;
            };
            let Ok(receipt) = read_receipt(&path, id) else {
                continue;
            };
            let status = receipt.map(|r| r.status);
            if status.is_some_and(|s| s != ReceiptStatus::NeedsReview) {
                completed.push(id.clone());
            } else if let Ok(request) = read_request(&path, id) {
                rows.push(PendingRequest { request, status });
                if rows.len() == MAX_PENDING {
                    break;
                }
            }
        }
        // The UI may stop at the first review, even on a partial page.
        if let Some(first) = rows.first() {
            self.cursor.clone_from(&first.request.request_id);
        }
        for id in completed {
            self.active.remove(&id);
            if self.completed.len() < MAX_NAMES {
                self.completed.insert(id);
            }
        }
        Ok(rows)
    }

    fn enumerate(&mut self) -> io::Result<()> {
        self.active.clear();
        self.overflow = false;
        // Retain the next bounded page in circular ID order even when the
        // directory has more entries than the in-memory budget.
        for entry in fs::read_dir(&self.root)? {
            let name = entry?.file_name();
            let Some(id) = name.to_str() else { continue };
            if !valid_hash(id) || self.completed.contains(id) {
                continue;
            }
            self.active.insert(id.to_owned());
            if self.active.len() > MAX_NAMES {
                self.overflow = true;
                if let Some(last) = self
                    .active
                    .range(..=self.cursor.clone())
                    .next_back()
                    .cloned()
                {
                    self.active.remove(&last);
                } else {
                    self.active.pop_last();
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        ensure_directory,
        tests::{request, TestDirectory},
        write_json, Receipt, SIDECAR_LIMIT,
    };
    use super::*;

    #[test]
    fn idle_mailbox_skips_completed_but_retries_incomplete_and_reconciles() {
        let temp = TestDirectory::new();
        let mailbox = Mailbox::open(&temp.0).unwrap();
        let mut index = Index::default();
        let root = mailbox.root.join("deliveries");
        for n in 0..1000 {
            let id = format!("{n:064x}");
            let dir = root.join(&id);
            ensure_directory(&dir).unwrap();
            let receipt = Receipt {
                request_id: id,
                status: ReceiptStatus::Applied,
                message: None,
            };
            write_json(&dir.join("receipt.json"), &receipt, SIDECAR_LIMIT).unwrap();
        }
        assert!(index.list(&mailbox).unwrap().is_empty());
        assert_eq!(index.examined, 1000);
        for _ in 0..10 {
            assert!(index.list(&mailbox).unwrap().is_empty());
        }
        assert_eq!(index.examined, 1000);
        let mut req = request();
        let dir = root.join(&req.request_id);
        ensure_directory(&dir).unwrap();
        index.modified = None;
        assert!(index.list(&mailbox).unwrap().is_empty());
        assert_eq!(index.examined, 1001);
        write_json(&dir.join("request.json"), &req, SIDECAR_LIMIT).unwrap();
        assert_eq!(index.list(&mailbox).unwrap().len(), 1);
        req.request_id = "0".repeat(64);
        let old = root.join(&req.request_id);
        fs::remove_file(old.join("receipt.json")).unwrap();
        write_json(&old.join("request.json"), &req, SIDECAR_LIMIT).unwrap();
        index.refreshed = None;
        assert_eq!(index.list(&mailbox).unwrap().len(), 2);
    }

    #[test]
    fn review_pages_rotate_without_starving_new_work() {
        let temp = TestDirectory::new();
        let mailbox = Mailbox::open(&temp.0).unwrap();
        let mut index = Index::default();
        for n in 0..=MAX_PENDING {
            let mut req = request();
            req.request_id = format!("{n:064x}");
            let dir = mailbox.root.join("deliveries").join(&req.request_id);
            ensure_directory(&dir).unwrap();
            write_json(&dir.join("request.json"), &req, SIDECAR_LIMIT).unwrap();
            if n < MAX_PENDING {
                let receipt = Receipt {
                    request_id: req.request_id,
                    status: ReceiptStatus::NeedsReview,
                    message: None,
                };
                write_json(&dir.join("receipt.json"), &receipt, SIDECAR_LIMIT).unwrap();
            }
        }
        let first = index.list(&mailbox).unwrap();
        assert_eq!(first.len(), MAX_PENDING);
        assert!(first
            .iter()
            .all(|r| r.status == Some(ReceiptStatus::NeedsReview)));
        assert!(index
            .list(&mailbox)
            .unwrap()
            .iter()
            .any(|row| row.status.is_none()));
        for _ in 2..MAX_PENDING {
            index.list(&mailbox).unwrap();
        }
        assert!(index.list(&mailbox).unwrap()[0].status.is_none());
    }
}
