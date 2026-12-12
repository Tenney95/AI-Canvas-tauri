//! Fixed-shape Video Depth Anything inference for the app's staged media workflow.

use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Webview};

use super::WorkerSession;
use crate::path_policy::{
    authorize_existing_plain_directory, authorize_existing_plain_file, canonicalize_simplified,
    ensure_trusted_caller, is_link_or_reparse, verified_user_storage_root,
    NATIVE_PROJECT_BINDING_FILE,
};

const STAGE_ROOT: &str = "aicanvas-video-depth";
const NATIVE_STAGE: &str = "native";
const FLOAT_FILE: &str = "aligned-depth.f32";
const CHUNK_FRAMES: usize = 16;
const MAX_FRAMES: usize = 720;
const MAX_SOURCE_BYTES: u64 = 256 * 1024 * 1024;
const LANDSCAPE_MODEL: &str = "video-depth-anything-small-364x644.onnx";
const PORTRAIT_MODEL: &str = "video-depth-anything-small-644x364.onnx";
const TIMEOUT_SECONDS: u64 = 900;
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const MODEL_ERROR: &str = "视频深度模型缺失或校验失败，请先准备本地模型";
const STAGE_ERROR: &str = "视频深度暂存数据无效或不可访问";
const OUTPUT_ERROR: &str = "无法保存视频深度帧";
const CANCELLED: &str = "视频深度提取已取消";
static DEPTH_BUSY: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Crop {
    x: usize,
    y: usize,
    width: usize,
    height: usize,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DepthSpec {
    pub width: usize,
    pub height: usize,
    pub frame_count: usize,
    pub crop: Crop,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DepthResult {
    frame_count: usize,
    width: usize,
    height: usize,
}

impl DepthSpec {
    fn validate(self) -> Result<(), &'static str> {
        if !matches!((self.width, self.height), (644, 364) | (364, 644))
            || !(1..=MAX_FRAMES).contains(&self.frame_count)
            || self.crop.width == 0
            || self.crop.height == 0
            || self.crop.x > self.width
            || self.crop.y > self.height
            || self.crop.width > self.width - self.crop.x
            || self.crop.height > self.height - self.crop.y
        {
            return Err("视频深度帧数或画面尺寸无效");
        }
        Ok(())
    }

    fn model(self) -> &'static super::PinnedModelAsset {
        let name = if self.width == 644 {
            LANDSCAPE_MODEL
        } else {
            PORTRAIT_MODEL
        };
        super::video_depth_model_asset(name).expect("both fixed video depth profiles must be registered")
    }

    fn chunks(self) -> usize {
        self.frame_count.div_ceil(CHUNK_FRAMES)
    }

    fn chunk_frames(self, chunk: usize) -> usize {
        (self.frame_count - chunk * CHUNK_FRAMES).min(CHUNK_FRAMES)
    }

    fn result(self) -> DepthResult {
        DepthResult {
            frame_count: self.frame_count,
            width: self.crop.width,
            height: self.crop.height,
        }
    }
}

fn chunk_name(color: &str, index: usize) -> String {
    format!("{color}-{index:03}.raw")
}

fn uuid_shape(task_id: &str) -> bool {
    task_id.len() == 36
        && task_id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn validate_project_source(
    webview: &Webview,
    project_id: &str,
    root: &str,
    source: &str,
) -> Result<(), String> {
    const ERROR: &str = "源视频不属于当前获授权的项目目录";
    let app = webview.app_handle();
    let root = authorize_existing_plain_directory(app, root).map_err(|_| ERROR)?;
    if project_id.starts_with("p2-") {
        let registered = crate::native_project_media::resolve_native_project_media_root(
            webview.clone(),
            project_id.to_string(),
        )
        .map_err(|_| ERROR)?;
        if root != Path::new(&registered) {
            return Err(ERROR.into());
        }
    } else {
        // Legacy project names are renderer-managed, but their physical roots
        // must be immediate children of the current independently authorized base.
        if project_id.is_empty()
            || project_id.len() > 128
            || project_id.chars().any(char::is_control)
            || !matches!(fs::symlink_metadata(root.join(NATIVE_PROJECT_BINDING_FILE)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        {
            return Err(ERROR.into());
        }
        let base = match verified_user_storage_root(app).map_err(|_| ERROR)? {
            Some(base) => base,
            None => app.path().app_data_dir().map_err(|_| ERROR)?.join("data"),
        };
        let base = canonicalize_simplified(&base).map_err(|_| ERROR)?;
        if root.parent() != Some(base.as_path()) {
            return Err(ERROR.into());
        }
    }
    let source = authorize_existing_plain_file(app, source).map_err(|_| ERROR)?;
    let bytes = fs::metadata(&source).map_err(|_| ERROR)?.len();
    if !source.starts_with(root) || !(1..=MAX_SOURCE_BYTES).contains(&bytes) {
        return Err(ERROR.into());
    }
    Ok(())
}

fn plain_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir() && !is_link_or_reparse(&meta))
        && canonicalize_simplified(path).is_ok_and(|resolved| resolved == path)
}

fn open_exact_file(path: &Path, bytes: u64, message: &'static str) -> Result<File, &'static str> {
    let metadata = fs::symlink_metadata(path).map_err(|_| message)?;
    if !metadata.is_file() || is_link_or_reparse(&metadata) || metadata.len() != bytes {
        return Err(message);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0);
    }
    let file = options.open(path).map_err(|_| message)?;
    let metadata = file.metadata().map_err(|_| message)?;
    if !metadata.is_file() || is_link_or_reparse(&metadata) || metadata.len() != bytes {
        return Err(message);
    }
    Ok(file)
}

fn create_output(path: &Path) -> Result<File, &'static str> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| OUTPUT_ERROR)
}

fn check_cancel(task_id: &str) -> Result<(), String> {
    if crate::file_transfer::is_cancelled(task_id)? {
        Err(CANCELLED.into())
    } else {
        Ok(())
    }
}

fn model_path(spec: DepthSpec) -> Result<PathBuf, String> {
    let asset = spec.model();
    let path = super::models_dir().map_err(|_| MODEL_ERROR)?.join(&asset.name);
    open_exact_file(&path, asset.bytes, MODEL_ERROR)?;
    Ok(path)
}

struct Stage {
    root: PathBuf,
    private: PathBuf,
    chunks: usize,
    promoted: Vec<PathBuf>,
    published: bool,
}

impl Stage {
    fn prepare(app: &AppHandle, task_id: &str, spec: DepthSpec) -> Result<Self, String> {
        let app_data = app.path().app_data_dir().map_err(|_| STAGE_ERROR)?;
        let app_data = canonicalize_simplified(&app_data).map_err(|_| STAGE_ERROR)?;
        let base = app_data.join(STAGE_ROOT);
        let root = base.join(task_id);
        if !plain_directory(&base) || !plain_directory(&root) {
            return Err(STAGE_ERROR.into());
        }

        let chunks = spec.chunks();
        if fs::read_dir(&root)
            .map_err(|_| STAGE_ERROR)?
            .take(chunks + 1)
            .count()
            != chunks
        {
            return Err(STAGE_ERROR.into());
        }
        for index in 0..chunks {
            open_exact_file(
                &root.join(chunk_name("rgb", index)),
                (spec.width * spec.height * 3 * spec.chunk_frames(index)) as u64,
                STAGE_ERROR,
            )?;
        }
        let required = (spec.crop.width * spec.crop.height * spec.frame_count * 6) as u64;
        crate::file_transfer::ensure_disk_space(&root, Some(required))
            .map_err(|_| "视频深度提取需要更多暂存磁盘空间")?;
        let private = root.join(NATIVE_STAGE);
        fs::create_dir(&private).map_err(|_| STAGE_ERROR)?;
        Ok(Self {
            root,
            private,
            chunks,
            promoted: Vec::new(),
            published: false,
        })
    }

    fn clear_scratch(&self) {
        if plain_directory(&self.root) && plain_directory(&self.private) {
            let _ = fs::remove_file(self.private.join(FLOAT_FILE));
            for index in 0..self.chunks {
                let _ = fs::remove_file(self.private.join(chunk_name("gray", index)));
            }
        }
    }

    fn publish(&mut self, spec: DepthSpec, task_id: &str) -> Result<(), String> {
        if !plain_directory(&self.root) || !plain_directory(&self.private) {
            return Err(STAGE_ERROR.into());
        }
        for index in 0..self.chunks {
            check_cancel(task_id)?;
            let name = chunk_name("gray", index);
            let size = (spec.crop.width * spec.crop.height * spec.chunk_frames(index)) as u64;
            let mut source =
                open_exact_file(&self.private.join(&name), size, OUTPUT_ERROR)?.take(size + 1);
            let destination = self.root.join(name);
            let mut target = create_output(&destination)?;
            self.promoted.push(destination);
            if std::io::copy(&mut source, &mut target).map_err(|_| OUTPUT_ERROR)? != size {
                return Err(OUTPUT_ERROR.into());
            }
            target.sync_all().map_err(|_| OUTPUT_ERROR)?;
        }
        check_cancel(task_id)?;
        self.published = true;
        Ok(())
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        self.clear_scratch();
        if plain_directory(&self.root) {
            if plain_directory(&self.private) {
                let _ = fs::remove_dir(&self.private);
            }
            if !self.published {
                for path in &self.promoted {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
}

struct ActiveDepthTask<'a>(&'a str);

impl ActiveDepthTask<'_> {
    fn acquire(task_id: &str) -> Result<ActiveDepthTask<'_>, String> {
        DEPTH_BUSY
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "已有视频深度任务正在运行")?;
        Ok(ActiveDepthTask(task_id))
    }
}

impl Drop for ActiveDepthTask<'_> {
    fn drop(&mut self) {
        crate::file_transfer::clear_cancelled(self.0);
        DEPTH_BUSY.store(false, Ordering::Release);
    }
}

fn attempt(
    app: &AppHandle,
    request: &Value,
    task_id: &str,
    deadline: Instant,
) -> Result<Value, String> {
    check_cancel(task_id)?;
    let session =
        WorkerSession::start(request, TIMEOUT_SECONDS).map_err(|_| "无法启动视频深度推理进程")?;
    loop {
        check_cancel(task_id)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("视频深度提取超时".into());
        }
        let message = match session.rx.recv_timeout(remaining.min(POLL_INTERVAL)) {
            Ok(message) => message,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return Err("视频深度推理进程已退出".into()),
        };
        match message.get("type").and_then(Value::as_str) {
            Some("ok" | "error") => return Ok(message),
            Some("progress") => {
                let done = message.get("done").and_then(Value::as_u64).unwrap_or(0);
                let total = message.get("total").and_then(Value::as_u64).unwrap_or(0);
                let percent = done
                    .min(total)
                    .saturating_mul(100)
                    .checked_div(total)
                    .unwrap_or(0);
                let _ = app.emit(
                    "onnx-video-depth-progress",
                    json!({
                        "taskId": task_id, "done": done, "total": total, "percent": percent,
                    }),
                );
            }
            _ => {}
        }
    }
}

fn selected_provider() -> (&'static str, Option<i32>) {
    #[cfg(windows)]
    {
        match super::OnnxGpuConfig::load() {
            Some(config) if config.ep == "directml" => ("directml", config.device_id),
            Some(_) => ("cpu", None),
            None => ("directml", None),
        }
    }
    #[cfg(not(windows))]
    {
        ("cpu", None)
    }
}

fn run_job(app: &AppHandle, task_id: &str, spec: DepthSpec) -> Result<Value, String> {
    let _active = ActiveDepthTask::acquire(task_id)?;
    check_cancel(task_id)?;
    let model = model_path(spec)?;
    let mut stage = Stage::prepare(app, task_id, spec)?;
    let (ep, device_id) = selected_provider();
    let mut request = json!({
        "type": "video_depth", "id": task_id, "model_path": model, "stage": stage.root,
        "ep": ep, "device_id": device_id, "spec": spec,
    });
    let deadline = Instant::now() + Duration::from_secs(TIMEOUT_SECONDS);
    let mut response = attempt(app, &request, task_id, deadline)?;
    if ep == "directml" && response.get("retryCpu").and_then(Value::as_bool) == Some(true) {
        stage.clear_scratch();
        request["ep"] = json!("cpu");
        request["device_id"] = Value::Null;
        response = attempt(app, &request, task_id, deadline)?;
    }
    if response.get("type").and_then(Value::as_str) != Some("ok") {
        return Err(response
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("视频深度提取失败")
            .to_string());
    }
    let result: DepthResult =
        serde_json::from_value(response["result"].take()).map_err(|_| "视频深度推理回执无效")?;
    if result != spec.result() {
        return Err("视频深度推理回执与请求不匹配".into());
    }
    stage.publish(spec, task_id)?;
    Ok(json!(result))
}

pub(super) async fn extract(
    app: AppHandle,
    webview: Webview,
    project_id: String,
    source_path: String,
    project_root: String,
    task_id: String,
    spec: DepthSpec,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("视频深度提取仅主窗口可调用".into());
    }
    ensure_trusted_caller(&webview).map_err(|_| "视频深度提取仅主窗口可调用")?;
    if cfg!(not(windows)) {
        return Err("当前平台尚未支持本地视频深度推理".into());
    }
    if !uuid_shape(&task_id) {
        return Err("视频深度任务标识无效".into());
    }
    spec.validate()?;
    crate::io_queue::READ.run("视频来源核验任务失败", move || {
        validate_project_source(&webview, &project_id, &project_root, &source_path)
    }).await?;
    tauri::async_runtime::spawn_blocking(move || run_job(&app, &task_id, spec))
        .await
        .map_err(|_| "视频深度推理任务中断".to_string())?
}

#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
mod inference {
    use super::*;
    use crate::onnx::video_depth_temporal::{
        frame_windows, ClipRange, TemporalAlignment, WINDOW_FRAMES,
    };
    use ort::value::{TensorElementType, ValueType};
    use sha2::{Digest, Sha256};
    use std::io::{BufReader, BufWriter, Write};
    use std::mem::size_of;

    pub(in crate::onnx) type Failure = (&'static str, bool);

    struct RgbFrames<'a> {
        stage: &'a Path,
        spec: DepthSpec,
        current: Option<usize>,
        bytes: Vec<u8>,
    }

    impl RgbFrames<'_> {
        fn append_normalized(&mut self, index: usize, dst: &mut Vec<f32>) -> Result<(), Failure> {
            let chunk = index / CHUNK_FRAMES;
            let frame_bytes = self.spec.width * self.spec.height * 3;
            if self.current != Some(chunk) {
                let size = frame_bytes * self.spec.chunk_frames(chunk);
                let mut file = open_exact_file(
                    &self.stage.join(chunk_name("rgb", chunk)),
                    size as u64,
                    STAGE_ERROR,
                )
                .map_err(|error| (error, false))?;
                self.bytes.resize(size, 0);
                file.read_exact(&mut self.bytes)
                    .map_err(|_| (STAGE_ERROR, false))?;
                self.current = Some(chunk);
            }
            let start = (index % CHUNK_FRAMES) * frame_bytes;
            let frame = &self.bytes[start..start + frame_bytes];
            for (channel, (mean, std)) in [(0.485_f32, 0.229_f32), (0.456, 0.224), (0.406, 0.225)]
                .into_iter()
                .enumerate()
            {
                dst.extend(
                    frame[channel..]
                        .iter()
                        .step_by(3)
                        .map(|&value| (f32::from(value) / 255.0 - mean) / std),
                );
            }
            Ok(())
        }
    }

    fn tensor_shape(actual: &ValueType, expected: &[i64], allow_symbolic: bool) -> bool {
        match actual {
            ValueType::Tensor {
                ty: TensorElementType::Float32,
                shape,
                ..
            } => {
                shape.len() == expected.len()
                    && shape.iter().zip(expected).all(|(&actual, &expected)| {
                        actual == expected || allow_symbolic && actual < 0
                    })
            }
            _ => false,
        }
    }

    fn dimensions(spec: DepthSpec) -> ([usize; 5], [usize; 4]) {
        (
            [1, WINDOW_FRAMES, 3, spec.height, spec.width],
            [1, WINDOW_FRAMES, spec.height, spec.width],
        )
    }

    fn crop_window(output: &[f32], spec: DepthSpec) -> [Vec<f32>; WINDOW_FRAMES] {
        std::array::from_fn(|index| {
            let frame_start = index * spec.height * spec.width;
            (spec.crop.y..spec.crop.y + spec.crop.height)
                .flat_map(|row| {
                    let start = frame_start + row * spec.width + spec.crop.x;
                    output[start..start + spec.crop.width].iter().copied()
                })
                .collect()
        })
    }

    fn write_gray_chunks(
        private: &Path,
        spec: DepthSpec,
        range: &ClipRange,
    ) -> Result<(), &'static str> {
        let pixels = spec.crop.width * spec.crop.height;
        let size = pixels * spec.frame_count * size_of::<f32>();
        let mut reader = BufReader::new(open_exact_file(
            &private.join(FLOAT_FILE),
            size as u64,
            OUTPUT_ERROR,
        )?);
        let mut bytes = vec![0; pixels * size_of::<f32>()];
        let mut depth = vec![0.0; pixels];
        let mut gray = vec![0; pixels];
        for chunk in 0..spec.chunks() {
            let mut output =
                BufWriter::new(create_output(&private.join(chunk_name("gray", chunk)))?);
            for _ in 0..spec.chunk_frames(chunk) {
                reader.read_exact(&mut bytes).map_err(|_| OUTPUT_ERROR)?;
                for (value, packed) in depth.iter_mut().zip(bytes.chunks_exact(4)) {
                    *value = f32::from_le_bytes([packed[0], packed[1], packed[2], packed[3]]);
                }
                range.grayscale(&depth, &mut gray)?;
                output.write_all(&gray).map_err(|_| OUTPUT_ERROR)?;
            }
            output
                .flush()
                .and_then(|_| output.get_ref().sync_all())
                .map_err(|_| OUTPUT_ERROR)?;
        }
        Ok(())
    }

    pub(in crate::onnx) fn process(
        request: &Value,
        create_session: impl FnOnce(&[u8]) -> Result<ort::session::Session, String>,
        mut progress: impl FnMut(usize, usize),
    ) -> Result<Value, Failure> {
        let spec: DepthSpec =
            serde_json::from_value(request["spec"].clone()).map_err(|_| (STAGE_ERROR, false))?;
        spec.validate().map_err(|error| (error, false))?;
        let stage = Path::new(
            request
                .get("stage")
                .and_then(Value::as_str)
                .ok_or((STAGE_ERROR, false))?,
        );
        let private = stage.join(NATIVE_STAGE);
        if !plain_directory(stage) || !plain_directory(&private) {
            return Err((STAGE_ERROR, false));
        }
        let model = Path::new(
            request
                .get("model_path")
                .and_then(Value::as_str)
                .ok_or((MODEL_ERROR, false))?,
        );
        let asset = spec.model();
        if model.file_name().and_then(|file| file.to_str()) != Some(asset.name.as_str()) {
            return Err((MODEL_ERROR, false));
        }
        let mut bytes = Vec::with_capacity(asset.bytes as usize);
        open_exact_file(model, asset.bytes, MODEL_ERROR)
            .map_err(|error| (error, false))?
            .take(asset.bytes + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| (MODEL_ERROR, false))?;
        if bytes.len() != asset.bytes as usize || format!("{:x}", Sha256::digest(&bytes)) != asset.sha256
        {
            return Err((MODEL_ERROR, false));
        }
        // The runtime consumes the exact verified bytes, not a second open of the path.
        let mut session = create_session(&bytes).map_err(|_| ("视频深度模型无法初始化", true))?;
        drop(bytes);
        let (input_shape, expected_output) = dimensions(spec);
        let inputs = session.inputs();
        let outputs = session.outputs();
        if inputs.len() != 1
            || outputs.len() != 1
            || !tensor_shape(inputs[0].dtype(), &input_shape.map(|x| x as i64), false)
            || !tensor_shape(outputs[0].dtype(), &expected_output.map(|x| x as i64), true)
        {
            return Err(("视频深度模型张量规格无效", false));
        }
        let input_name = inputs[0].name().to_owned();
        let output_name = outputs[0].name().to_owned();
        let mut frames = RgbFrames {
            stage,
            spec,
            current: None,
            bytes: Vec::new(),
        };
        let mut alignment =
            TemporalAlignment::new(spec.frame_count, spec.crop.width * spec.crop.height)
                .map_err(|error| (error, false))?;
        let mut range = ClipRange::default();
        let mut spool = BufWriter::new(
            create_output(&private.join(FLOAT_FILE)).map_err(|error| (error, false))?,
        );
        let mut packed = Vec::with_capacity(spec.crop.width * spec.crop.height * 4);
        let mut record = |depth: &[f32]| -> Result<(), &'static str> {
            range.observe(depth)?;
            packed.clear();
            packed.extend(depth.iter().flat_map(|value| value.to_le_bytes()));
            spool.write_all(&packed).map_err(|_| OUTPUT_ERROR)
        };
        let total = frame_windows(spec.frame_count).count() + 1;
        for (window_no, indexes) in frame_windows(spec.frame_count).enumerate() {
            let mut input = Vec::with_capacity(input_shape.iter().product());
            for index in indexes {
                frames.append_normalized(index, &mut input)?;
            }
            let tensor = ort::value::Tensor::from_array((input_shape, input))
                .map_err(|_| ("视频深度模型输入无效", false))?;
            let outputs = session
                .run(ort::inputs![input_name.as_str() => tensor])
                .map_err(|_| ("视频深度模型推理失败", true))?;
            let output = outputs
                .get(output_name.as_str())
                .ok_or(("视频深度模型缺少输出", false))?;
            let (shape, depth) = output
                .try_extract_tensor::<f32>()
                .map_err(|_| ("视频深度模型输出无效", false))?;
            if !shape.iter().copied().eq(expected_output.map(|x| x as i64))
                || depth.len() != expected_output.iter().product::<usize>()
            {
                return Err(("视频深度模型输出尺寸不匹配", false));
            }
            alignment
                .push_window(crop_window(depth, spec), &mut record)
                .map_err(|error| (error, false))?;
            progress(window_no + 1, total);
        }
        alignment.finish(record).map_err(|error| (error, false))?;
        spool.flush().map_err(|_| (OUTPUT_ERROR, false))?;
        drop(spool);
        write_gray_chunks(&private, spec, &range).map_err(|error| (error, false))?;
        progress(total, total);
        Ok(json!(spec.result()))
    }
}

#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
pub(super) use inference::process;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::onnx::{publish_video_depth_download, validate_video_depth_download, video_depth_model_asset};

    #[test]
    fn validates_profiles_crop_bounds_and_chunk_tail() {
        let mut spec = DepthSpec {
            width: 644,
            height: 364,
            frame_count: 17,
            crop: Crop {
                x: 4,
                y: 2,
                width: 636,
                height: 360,
            },
        };
        assert!(spec.validate().is_ok());
        assert_eq!(spec.chunks(), 2);
        assert_eq!(spec.chunk_frames(0), 16);
        assert_eq!(spec.chunk_frames(1), 1);
        assert_eq!(spec.model().name, LANDSCAPE_MODEL);
        spec.crop.width = usize::MAX;
        assert!(spec.validate().is_err());
        spec.crop.width = 636;
        spec.frame_count = 721;
        assert!(spec.validate().is_err());
    }

    #[test]
    fn accepts_only_plain_uuid_shaped_stage_names() {
        assert!(uuid_shape("D191EF4E-10FC-4A52-A0FF-3BEE1EF9A35A"));
        assert!(!uuid_shape("D191EF4E/10FC-4A52-A0FF-3BEE1EF9A35A"));
        assert!(!uuid_shape(".."));
        assert!(!uuid_shape("D191EF4E-10FC-4A52-A0FF-3BEE1EF9A35G"));
    }

    #[test]
    fn depth_download_uses_the_pinned_profile_even_when_filename_case_differs() {
        for name in [LANDSCAPE_MODEL, PORTRAIT_MODEL] {
            let asset = video_depth_model_asset(&name.to_ascii_uppercase()).unwrap();
            assert_eq!(asset.name, name);
            assert_eq!(asset.bytes, 116_311_481);
            assert_eq!(asset.sha256.len(), 64);
            assert!(asset.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()));
            assert_eq!(asset.url, format!("https://github.com/Tenney95/AI-Canvas-tauri/releases/download/models-video-depth-v1/{name}"));
            assert!(validate_video_depth_download(asset, &asset.url, "test-depth-transfer").is_ok());
            assert!(validate_video_depth_download(asset, "https://example.test/graph.onnx", "test-depth-transfer").is_err());
            assert!(validate_video_depth_download(asset, &asset.url, "../../model").is_err());
        }
    }

    #[test]
    fn cancelled_depth_install_preserves_the_previous_file() {
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let task_id = format!("test-depth-install-{}-{nonce}", std::process::id());
        let dest = std::env::temp_dir().join(format!("{task_id}.onnx"));
        let staged = dest.with_extension("staged");
        fs::write(&dest, b"old").unwrap();
        fs::write(&staged, b"verified").unwrap();
        crate::file_transfer::cancel_file_transfer(task_id.clone()).unwrap();
        let cancellation = publish_video_depth_download(&staged, &dest, &task_id);
        let old = fs::read(&dest).unwrap();
        crate::file_transfer::clear_cancelled(&task_id);
        let publication = publish_video_depth_download(&staged, &dest, &task_id);
        let installed = fs::read(&dest).unwrap();
        fs::remove_file(&dest).unwrap();

        assert_eq!(cancellation.unwrap_err(), "文件传输已取消");
        assert_eq!(old, b"old");
        publication.unwrap();
        assert_eq!(installed, b"verified");
        assert!(!staged.exists());
    }

    #[test]
    fn rejects_short_inputs_and_never_overwrites_an_existing_output() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "aicanvas-video-depth-{}-{nonce}.raw",
            std::process::id()
        ));
        let mut file = create_output(&path).unwrap();
        use std::io::Write as _;
        file.write_all(b"depth").unwrap();
        drop(file);
        let second_write = create_output(&path);
        let short_input = open_exact_file(&path, 6, STAGE_ERROR);
        let original = fs::read(&path);
        fs::remove_file(path).unwrap();
        assert!(second_write.is_err());
        assert!(short_input.is_err());
        assert_eq!(original.unwrap(), b"depth");
    }
}
