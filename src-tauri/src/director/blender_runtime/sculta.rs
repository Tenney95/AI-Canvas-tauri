//! Fixed Sculta 0.4.7 pipelines. No model-supplied code or paths cross this boundary.
#[path = "sculta_cinema.rs"]
mod cinema;

use super::{prepare_blender_private_runtime, runner};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{Manager, Webview};

const FAILED: &str = "SCULTA_FAILED";
const INVALID: &str = "SCULTA_INVALID";
const CANCELLED: &str = "SCULTA_CANCELLED";
const MAX_GLB: usize = 8 * 1024 * 1024;
const PREVIEW_LIFETIME: Duration = Duration::from_secs(30 * 60);

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Request {
    Check {},
    CinemaGeometry {
        request_id: String,
        shapes: Vec<cinema::Profile>,
    },
    Generate {
        request_id: String,
        project_id: String,
        instance_id: String,
        scene: Scene,
    },
    Cancel {
        request_id: String,
    },
    Discard {
        preview_id: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Scene {
    parts: Vec<Part>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Shape {
    Box,
    Cylinder,
    Sphere,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Part {
    name: String,
    shape: Shape,
    center: [f64; 3],
    size: [f64; 3],
    #[serde(default)]
    yaw: f64,
    #[serde(default)]
    cutouts: Vec<Cutout>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cutout {
    center: [f64; 3],
    size: [f64; 3],
}

fn dimensions(center: [f64; 3], size: [f64; 3]) -> Result<(), &'static str> {
    if center.iter().all(|v| v.abs() <= 100.0) && size.iter().all(|v| (0.01..=100.0).contains(v)) {
        Ok(())
    } else {
        Err(INVALID)
    }
}

fn compile(scene: &Scene) -> Result<String, &'static str> {
    if !(1..=96).contains(&scene.parts.len()) {
        return Err(INVALID);
    }
    let mut names = HashSet::new();
    let mut script = String::new();
    for part in &scene.parts {
        let name = &part.name;
        if name.len() > 32
            || !name.starts_with(|c: char| c.is_ascii_alphabetic())
            || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
            || !names.insert(name)
            || part.yaw.abs() > 360.0
            || !part.yaw.is_finite()
            || part.cutouts.len() > 4
            || (part.shape != Shape::Box && !part.cutouts.is_empty())
        {
            return Err(INVALID);
        }
        dimensions(part.center, part.size)?;
        let [w, d, h] = part.size;
        let [x, y, z] = part.center;
        // The fixed prefix also avoids collisions with Sculta built-ins.
        let primitive = match part.shape {
            Shape::Box => format!("box({w},{d},{h})"),
            Shape::Cylinder => format!("cyl(0.5,{h}) | scale({w},{d},1)"),
            Shape::Sphere => format!("sphere(0.5) | scale({w},{d},{h})"),
        };
        script.push_str(&format!("prop_{name} = {primitive}"));
        for hole in &part.cutouts {
            dimensions(hole.center, hole.size)?;
            let [a, b, c] = hole.size;
            let [i, j, k] = hole.center;
            script.push_str(&format!(" | cut(box({a},{b},{c},at=({i},{j},{k})))"));
        }
        script.push_str(&format!(
            " | rot(0,0,{}) | move({x},{y},{z}) | pivot(\"center\")\n",
            part.yaw
        ));
    }
    Ok(script)
}

struct Installation {
    platform: &'static str,
    path: PathBuf,
    sha256: &'static str,
}

// Digests of the CLI files inside the verified upstream v0.4.7 archives.
// Do not search PATH, execute an unverified --version, or install from the app.
fn installation() -> Option<Installation> {
    let (platform, home, suffix, sha256) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => (
            "windows-x64",
            "LOCALAPPDATA",
            "sculta/bin/sculta.exe",
            "9cba7fc88b806b938131be514e0370b28c3f49d01be3ac9f7ffba17a9acfed4f",
        ),
        ("macos", "x86_64") => (
            "macos-x64",
            "HOME",
            ".local/bin/sculta",
            "9e2c14513bb82f9436633f3cee61135a9284c09bb36b9c9042e8d63c0e44fe17",
        ),
        ("macos", "aarch64") => (
            "macos-arm64",
            "HOME",
            ".local/bin/sculta",
            "948c5125fcdc3b8473f246f49e9f5b563396d56e692bfddc27ec218aa2c3c556",
        ),
        _ => return None,
    };
    let root = PathBuf::from(std::env::var_os(home)?);
    root.is_absolute().then(|| Installation {
        platform,
        path: root.join(suffix),
        sha256,
    })
}

impl Installation {
    fn read_cli(&self) -> Result<Vec<u8>, &'static str> {
        const BAD: &str = "SCULTA_INCOMPATIBLE";
        const LIMIT: u64 = 6 * 1024 * 1024;
        let meta = fs::symlink_metadata(&self.path).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                "SCULTA_MISSING"
            } else {
                BAD
            }
        })?;
        if !meta.is_file() || crate::path_policy::is_link_or_reparse(&meta) || meta.len() > LIMIT {
            return Err(BAD);
        }
        let mut buf = Vec::new();
        fs::File::open(&self.path)
            .map_err(|_| BAD)?
            .take(LIMIT + 1)
            .read_to_end(&mut buf)
            .map_err(|_| BAD)?;
        if format!("{:x}", Sha256::digest(&buf)) != self.sha256 {
            return Err(BAD);
        }
        Ok(buf)
    }
}

fn check() -> Value {
    let Some(cli) = installation() else {
        return json!({"platform":"unsupported", "status":"unsupported"});
    };
    let status = match cli.read_cli() {
        Ok(_) => "ready",
        Err("SCULTA_MISSING") => "missing",
        Err(_) => "incompatible",
    };
    json!({"platform":cli.platform, "status":status})
}

fn word(data: &[u8], pos: usize) -> Option<usize> {
    Some(u32::from_le_bytes(data.get(pos..pos.checked_add(4)?)?.try_into().ok()?) as usize)
}

trait GeometrySet {
    fn program(&self) -> Result<String, &'static str>;
    fn expected_names(&self) -> HashSet<String>;
}

impl GeometrySet for Scene {
    fn program(&self) -> Result<String, &'static str> {
        compile(self)
    }

    fn expected_names(&self) -> HashSet<String> {
        self.parts
            .iter()
            .map(|p| format!("prop_{}", p.name))
            .collect()
    }
}

fn valid_glb(data: &[u8], scene: &impl GeometrySet) -> Option<()> {
    if !data.starts_with(b"glTF\x02\0\0\0")
        || word(data, 8)? != data.len()
        || data.get(16..20)? != b"JSON"
        || data.len() > MAX_GLB
    {
        return None;
    }
    let end = 20usize.checked_add(word(data, 12)?)?;
    let doc: Value = serde_json::from_slice(data.get(20..end)?).ok()?;
    let rest = data.get(end..)?;
    if rest.get(4..8)? != b"BIN\0"
        || word(rest, 0)? != rest.len() - 8
        || doc["asset"]["version"] != "2.0"
        || doc["buffers"].as_array()?.len() != 1
        || doc["buffers"][0].get("uri").is_some()
        || doc["buffers"][0]["byteLength"].as_u64()? != (rest.len() - 8) as u64
        || [
            "images",
            "textures",
            "skins",
            "animations",
            "cameras",
            "extensions",
            "extensionsUsed",
            "extensionsRequired",
        ]
        .iter()
        .any(|key| doc.get(*key).is_some())
    {
        return None;
    }
    let nodes = doc["nodes"].as_array()?;
    let meshes = doc["meshes"].as_array()?;
    let mut names = scene.expected_names();
    for node in nodes {
        if !names.remove(node["name"].as_str()?) || node["mesh"].as_u64()? >= meshes.len() as u64 {
            return None;
        }
    }
    names.is_empty().then_some(())
}

fn render(
    root: &Path,
    cli: &Installation,
    scene: &impl GeometrySet,
    cancel: &AtomicBool,
) -> Result<(Vec<u8>, String), &'static str> {
    let script = scene.program()?;
    let executable = cli.read_cli()?;
    if cancel.load(Ordering::Acquire) {
        return Err(CANCELLED);
    }
    let directory = runner::create_private_job_directory(root, "sculta").map_err(|_| FAILED)?;
    let result = (|| {
        let path = directory.join(if cfg!(windows) {
            "sculta.exe"
        } else {
            "sculta"
        });
        // Execute the verified bytes, never the changeable installation path.
        runner::write_new_synced(&path, &executable).map_err(|_| FAILED)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).map_err(|_| FAILED)?;
        }
        runner::write_new_synced(&directory.join("scene.sculta"), script.as_bytes())
            .map_err(|_| FAILED)?;
        runner::run_sculta_cli(&path, &directory, cancel)?;
        let bytes =
            runner::read_bounded_plain_file(&directory, &directory.join("scene.glb"), MAX_GLB)
                .map_err(|_| FAILED)?;
        valid_glb(&bytes, scene).ok_or(FAILED)?;
        let png = runner::read_bounded_plain_file(
            &directory,
            &directory.join("preview.png"),
            4 * 1024 * 1024,
        )
        .map_err(|_| FAILED)?;
        if !png.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x03\0\0\0\x03\0")
            || image::load_from_memory_with_format(&png, image::ImageFormat::Png).is_err()
        {
            return Err(FAILED);
        }
        Ok((bytes, STANDARD.encode(png)))
    })();
    runner::cleanup_job_directory(root, &directory);
    result
}

struct Preview {
    project: String,
    instance: String,
    created: Instant,
    glb: Vec<u8>,
}

#[derive(Default)]
struct Sessions {
    running: HashMap<String, Arc<AtomicBool>>,
    previews: HashMap<String, Preview>,
}

static SESSIONS: LazyLock<Mutex<Sessions>> = LazyLock::new(Default::default);

impl Sessions {
    fn prune(&mut self) {
        self.previews
            .retain(|_, p| p.created.elapsed() < PREVIEW_LIFETIME);
    }

    fn reserve(&mut self, id: &str) -> Result<Arc<AtomicBool>, &'static str> {
        self.prune();
        if self.running.len() >= 2
            || self.previews.len() + self.running.len() >= 8
            || self.running.contains_key(id)
        {
            return Err("SCULTA_BUSY");
        }
        let cancel = Arc::new(AtomicBool::new(false));
        self.running.insert(id.to_owned(), cancel.clone());
        Ok(cancel)
    }

    fn take(&mut self, id: &str, project: &str, instance: &str) -> Option<Vec<u8>> {
        self.prune();
        let preview = self.previews.get(id)?;
        if preview.project != project || preview.instance != instance {
            return None;
        }
        self.previews.remove(id).map(|p| p.glb)
    }

    fn cancel(&self, request: &str) {
        if let Some(cancel) = self.running.get(request) {
            cancel.store(true, Ordering::Release);
        }
    }
}

pub(super) fn take_preview(id: &str, project: &str, instance: &str) -> Result<Vec<u8>, String> {
    SESSIONS
        .lock()
        .map_err(|_| FAILED)?
        .take(id, project, instance)
        .ok_or_else(|| "Sculta 预览已失效，请重新生成".to_string())
}

async fn generate(
    app: tauri::AppHandle,
    request: String,
    blender_binding: Option<(String, String)>,
    scene: impl GeometrySet + Send + 'static,
) -> Result<Value, &'static str> {
    let valid_id = |id: &str| {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-' | b':'))
    };
    if request.len() != 32
        || !request
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        || blender_binding
            .as_ref()
            .is_some_and(|(project, instance)| !valid_id(project) || !valid_id(instance))
    {
        return Err(INVALID);
    }
    let cli = installation().ok_or("SCULTA_UNSUPPORTED")?;
    // Cancellation must be observable even while waiting for a blocking worker.
    let cancel = SESSIONS.lock().map_err(|_| FAILED)?.reserve(&request)?;
    let worker_cancel = Arc::clone(&cancel);
    let result = tauri::async_runtime::spawn_blocking(move || {
        if worker_cancel.load(Ordering::Acquire) {
            return Err(CANCELLED);
        }
        let root = prepare_blender_private_runtime(&app).map_err(|_| FAILED)?;
        render(&root, &cli, &scene, &worker_cancel)
    })
    .await
    .unwrap_or(Err(FAILED));
    let mut sessions = SESSIONS.lock().map_err(|_| FAILED)?;
    sessions.running.remove(&request);
    if cancel.load(Ordering::Acquire) {
        return Err(CANCELLED);
    }
    let (glb, png) = result?;
    // Cinema builds local meshes on demand. Never issue a Blender preview id for them.
    let Some((project, instance)) = blender_binding else {
        drop(sessions);
        return Ok(json!({ "glbBase64": STANDARD.encode(glb) }));
    };
    let id = format!(
        "{:x}",
        Sha256::digest(crate::secure_random::random_bytes::<32>().map_err(|_| FAILED)?)
    );
    sessions.previews.insert(
        id.clone(),
        Preview {
            project,
            instance,
            created: Instant::now(),
            glb,
        },
    );
    Ok(json!({"previewId":id,"pngBase64":png}))
}

#[tauri::command]
pub(crate) async fn director_sculta(webview: Webview, request: Request) -> Result<Value, String> {
    crate::path_policy::ensure_trusted_caller(&webview)?;
    if webview.label() != "main" {
        return Err("SCULTA_UNSUPPORTED".into());
    }
    let app = webview.app_handle().clone();
    match request {
        Request::Cancel { request_id } => {
            SESSIONS.lock().map_err(|_| FAILED)?.cancel(&request_id);
            Ok(Value::Null)
        }
        Request::Discard { preview_id } => {
            SESSIONS
                .lock()
                .map_err(|_| FAILED)?
                .previews
                .remove(&preview_id);
            Ok(Value::Null)
        }
        Request::Check {} => tauri::async_runtime::spawn_blocking(check)
            .await
            .map_err(|_| FAILED.into()),
        Request::CinemaGeometry { request_id, shapes } => generate(app, request_id, None, shapes)
            .await
            .map_err(String::from),
        Request::Generate {
            request_id,
            project_id,
            instance_id,
            scene,
        } => generate(app, request_id, Some((project_id, instance_id)), scene)
            .await
            .map_err(String::from),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cinema_profiles_are_a_distinct_numeric_request_without_paths() {
        let mut input = json!({
            "action": "cinemaGeometry", "requestId":"ab".repeat(16),
            "shapes":[{"kind":"extrude","profile":[[0,0],[1,0],[1,1]],"height":0.2}]
        });
        assert!(serde_json::from_value::<Request>(input.clone()).is_ok());
        input["shapes"][0]["path"] = json!("outside.glb");
        assert!(serde_json::from_value::<Request>(input).is_err());
    }

    fn sample() -> Value {
        json!({"parts":[
            {"name":"wall","shape":"box","size":[6,0.15,3],"center":[0,2,1.5],
             "cutouts":[{"size":[1,0.3,2.2],"center":[1,0,-0.5]}]},
            {"name":"table","shape":"cylinder","size":[1.8,1.8,0.1],"center":[0,0,0.8]},
            {"name":"leg","shape":"cylinder","size":[0.25,0.25,0.75],"center":[0,0,0.375]},
            {"name":"chair1","shape":"box","size":[0.5,0.5,0.48],"center":[-1.2,0,0.24]},
            {"name":"chair2","shape":"box","size":[0.5,0.5,0.48],"center":[1.2,0,0.24]},
            {"name":"chair3","shape":"box","size":[0.5,0.5,0.48],"center":[0,-1.2,0.24]},
            {"name":"chair4","shape":"box","size":[0.5,0.5,0.48],"center":[0,1.2,0.24]},
            {"name":"ball","shape":"sphere","size":[0.3,0.3,0.3],"center":[0,0,1.0]}
        ]})
    }

    #[test]
    fn emits_only_bounded_geometry_and_rejects_model_code_and_external_paths() {
        let scene: Scene = serde_json::from_value(sample()).unwrap();
        let program = compile(&scene).unwrap();
        assert_eq!(program.lines().count(), 8);
        assert!(program.contains("prop_wall = box(6,0.15,3) | cut(box(1,0.3,2.2,at=(1,0,-0.5)))"));
        for (field, value) in [
            ("name", json!("wall\nattack = load(\"outside.glb\")")),
            ("name", json!("table")),
            ("center", json!([101, 0, 0])),
            ("yaw", json!(361)),
            ("size", json!([0, 2, 1])),
            ("cutouts", json!([{}, {}, {}, {}, {}])),
            ("shape", json!("cylinder")),
            ("shape", json!("load")),
            ("path", json!("../private")),
        ] {
            let mut data = sample();
            data["parts"][0][field] = value;
            assert!(
                serde_json::from_value::<Scene>(data).map_or(true, |s| compile(&s).is_err()),
                "{field}"
            );
        }
        assert_eq!(compile(&Scene { parts: vec![] }), Err(INVALID));
        assert!(serde_json::from_value::<Request>(json!({"action":"check"})).is_ok());
        assert!(serde_json::from_value::<Request>(json!({
            "action":"generate","requestId":"01".repeat(16),"projectId":"p","instanceId":"i","scene":sample()
        })).is_ok());
        assert!(
            serde_json::from_value::<Request>(json!({"action":"check","path":"evil"})).is_err()
        );
    }

    #[test]
    fn preview_is_one_time_bound_and_expires() {
        let mut store = Sessions::default();
        let preview = || Preview {
            project: "p".into(),
            instance: "i".into(),
            created: Instant::now(),
            glb: vec![42],
        };
        store.previews.insert("id".into(), preview());
        assert!(store.take("id", "q", "i").is_none());
        assert!(store.take("id", "p", "j").is_none());
        assert_eq!(store.take("id", "p", "i"), Some(vec![42]));
        assert!(store.take("id", "p", "i").is_none());
        store.previews.insert(
            "old".into(),
            Preview {
                created: Instant::now() - PREVIEW_LIFETIME,
                ..preview()
            },
        );
        assert!(store.take("old", "p", "i").is_none());
        let queued = store.reserve("a").unwrap();
        store.cancel("a");
        assert!(queued.load(Ordering::Acquire));
        assert!(store.reserve("a").is_err());
        assert!(store.reserve("b").is_ok());
        assert!(store.reserve("c").is_err());
    }

    #[test]
    fn rejects_bad_container_or_external_data() {
        let scene: Scene = serde_json::from_value(sample()).unwrap();
        for bytes in [
            b"".as_slice(),
            b"glTF",
            b"glTF\x02\0\0\0\x14\0\0\0\xff\xff\xff\xffJSON",
        ] {
            assert!(valid_glb(bytes, &scene).is_none());
        }
        let mut doc = json!({"asset":{"version":"2.0"},"buffers":[{"byteLength":4}],"meshes":[{}],
            "nodes": scene.parts.iter().map(|p|json!({"name":format!("prop_{}",p.name),"mesh":0})).collect::<Vec<_>>()});
        let glb = |v: &Value| {
            let mut json = serde_json::to_vec(v).unwrap();
            while json.len() % 4 != 0 {
                json.push(b' ');
            }
            [
                b"glTF\x02\0\0\0".as_slice(),
                &((32 + json.len()) as u32).to_le_bytes(),
                &(json.len() as u32).to_le_bytes(),
                b"JSON",
                &json,
                b"\x04\0\0\0BIN\0\0\0\0\0",
            ]
            .concat()
        };
        assert!(valid_glb(&glb(&doc), &scene).is_some());
        doc["buffers"][0]["uri"] = json!("../private.bin");
        assert!(valid_glb(&glb(&doc), &scene).is_none());
    }

    #[test]
    fn missing_or_modified_cli_is_never_executed() {
        let mut cli = Installation {
            platform: "test",
            path: std::env::temp_dir().join(format!(
                "absent-{:x}",
                Sha256::digest(crate::secure_random::random_bytes::<16>().unwrap())
            )),
            sha256: "",
        };
        assert_eq!(cli.read_cli(), Err("SCULTA_MISSING"));
        cli.path = std::env::current_exe().unwrap();
        assert_eq!(cli.read_cli(), Err("SCULTA_INCOMPATIBLE"));
        assert_eq!(
            runner::run_sculta_cli(&cli.path, Path::new("."), &AtomicBool::new(true)),
            Err(CANCELLED)
        );
    }

    // In an integration run AI_CANVAS_SCULTA_TEST_CLI points to a separately
    // extracted release binary. The same digest check applies as in production.
    #[test]
    fn validates_desktop_cli_or_reports_it_unavailable() {
        let Some(mut cli) = installation() else {
            assert_eq!(check()["status"], "unsupported");
            return;
        };
        if let Some(binary) = std::env::var_os("AI_CANVAS_SCULTA_TEST_CLI") {
            cli.path = binary.into();
        } else if let Err(code) = cli.read_cli() {
            assert!(matches!(code, "SCULTA_MISSING" | "SCULTA_INCOMPATIBLE"));
            assert_ne!(check()["status"], "ready");
            return;
        }
        let nonce = format!(
            "test_{}",
            u64::from_le_bytes(crate::secure_random::random_bytes().unwrap())
        );
        let root = std::env::temp_dir().join(&nonce);
        fs::create_dir(&root).unwrap();
        let mut input = sample();
        input["parts"][0]["name"] = json!(nonce);
        let scene: Scene = serde_json::from_value(input).unwrap();
        let (bytes, png) = render(&root, &cli, &scene, &AtomicBool::new(false)).unwrap();
        assert!(png.starts_with("iVBORw0KGgo"));
        let end = 20 + word(&bytes, 12).unwrap();
        let model: Value = serde_json::from_slice(&bytes[20..end]).unwrap();
        let names: Vec<_> = model["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&format!("prop_{nonce}").as_str()));
        assert_eq!(names.len(), 8);
        println!(
            "Sculta input={nonce} nodes={names:?} png={} glb={}",
            png.len(),
            bytes.len()
        );
        fs::remove_dir(root.join("jobs")).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
