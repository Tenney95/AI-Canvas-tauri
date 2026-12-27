//! Private, local Codex threads. A webview never supplies a thread ID or filesystem path.
use crate::codex_runtime::{plain_directory, link};
use sha2::{Digest, Sha256};
use std::{fs::{self, File, OpenOptions}, io::{Read, Write}, path::{Path, PathBuf}};

const INVALID: &str = "CODEX_CHAT_STATE_INVALID";

pub struct ChatSession {
    pub root: PathBuf,
    _lease: File,
    pub thread: Option<String>,
}

#[cfg(unix)]
impl Drop for ChatSession {
    fn drop(&mut self) {
        // A duplicate descriptor can outlive the session that owns the lock.
        let _ = fs2::FileExt::unlock(&self._lease);
    }
}

fn scope(identity: &str, project: &str, conversation: &str, first_message: &str) -> String {
    let mut hash = Sha256::new();
    for part in ["chat-v1", identity, project, conversation, first_message] {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    format!("chat-{:x}", hash.finalize())
}

fn valid_thread(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub fn remove_generated(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && !link(&m) => fs::remove_file(path).map_err(|_| INVALID.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(INVALID.into()),
    }
}

impl ChatSession {
    pub fn open(private: &Path, identity: &str, project: &str, conversation: &str, first: &str) -> Result<Self, String> {
        let parent = private.join("runs");
        plain_directory(&parent)?;
        let parent = parent.canonicalize().map_err(|_| INVALID)?;
        let root = parent.join(scope(identity, project, conversation, first));
        plain_directory(&root)?;
        if root.canonicalize().map_err(|_| INVALID)? != root { return Err(INVALID.into()); }
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).map_err(|_| INVALID)?;
        }
        let lock = root.join("chat.lock");
        if fs::symlink_metadata(&lock).is_ok_and(|m| !m.is_file() || link(&m)) { return Err(INVALID.into()); }
        let lease = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(lock).map_err(|_| INVALID)?;
        fs2::FileExt::try_lock_exclusive(&lease).map_err(|_| "CODEX_CHAT_BUSY")?;
        let path = root.join("thread.id");
        let thread = match fs::symlink_metadata(&path) {
            Ok(m) if m.is_file() && !link(&m) && m.len() <= 256 => {
                let mut id = String::new();
                File::open(&path).and_then(|file| file.take(257).read_to_string(&mut id)).map_err(|_| INVALID)?;
                if !valid_thread(&id) { return Err(INVALID.into()); }
                Some(id)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            _ => return Err(INVALID.into()),
        };
        Ok(Self { root, _lease: lease, thread })
    }

    pub fn bind(&self, id: &str) -> Result<(), String> {
        if !valid_thread(id) { return Err(INVALID.into()); }
        if let Some(expected) = &self.thread {
            return if expected == id { Ok(()) } else { Err("CODEX_PROTOCOL_IDENTITY".into()) };
        }
        let staging = self.root.join("thread.staging");
        remove_generated(&staging)?;
        let mut file = OpenOptions::new().create_new(true).write(true).open(&staging).map_err(|_| INVALID)?;
        file.write_all(id.as_bytes()).and_then(|_| file.sync_all()).map_err(|_| INVALID)?;
        drop(file);
        fs::rename(staging, self.root.join("thread.id")).map_err(|_| INVALID.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chat_is_bound_to_credential_project_conversation_and_first_message() {
        let root = std::env::temp_dir().join(format!("codex-chat-{:x}", u128::from_le_bytes(crate::secure_random::random_bytes().unwrap())));
        fs::create_dir(&root).unwrap();
        let open = |a, b, c, d| ChatSession::open(&root, a, b, c, d);
        let session = open("me", "p", "chat", "first").unwrap();
        assert!(session.thread.is_none());
        assert!(open("me", "p", "chat", "first").is_err());
        assert!(session.bind("../escape").is_err());
        let id = std::env::var("AI_CANVAS_VERIFY_NONCE").unwrap_or_else(|_| "thr_12".to_owned());
        session.bind(&id).unwrap();
        #[cfg(unix)]
        let duplicate = session._lease.try_clone().unwrap();
        drop(session);
        let resumed = open("me", "p", "chat", "first").unwrap();
        #[cfg(unix)]
        drop(duplicate);
        assert_eq!(resumed.thread.as_ref(), Some(&id));
        assert!(resumed.bind("other").is_err());
        println!("resumed {:?}", resumed.thread);
        for (a,b,c,d) in [("other","p","chat","first"), ("me","p2","chat","first"),
            ("me","p","chat2","first"), ("me","p","chat","cleared")] {
            assert!(open(a,b,c,d).unwrap().thread.is_none());
        }
        let bad = resumed.root.join("thread.id");
        drop(resumed);
        fs::write(bad, "../../wrong").unwrap();
        assert!(open("me","p","chat","first").is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
