//! 大负载原始 UTF-8 二进制 IPC 编解码（消除 600 节点画布在 Rust 侧的二次解析与重序列化）。

use super::error::{ProjectStoreError, StoreResult};
use tauri::ipc::{InvokeBody, InvokeResponseBody, Response};

pub(crate) const MAX_IPC_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;

/// 接收原始 UTF-8 字节或常规 JSON 请求体，返回可直接交给解析/落库的字节切片。
pub(crate) fn extract_utf8_request_bytes(body: &InvokeBody) -> StoreResult<Vec<u8>> {
    match body {
        InvokeBody::Raw(bytes) => {
            if bytes.is_empty() || bytes.len() > MAX_IPC_PAYLOAD_BYTES {
                return Err(ProjectStoreError::invalid_input(
                    "请求载荷为空或超过 64 MiB 上限",
                ));
            }
            std::str::from_utf8(bytes)
                .map_err(|_| ProjectStoreError::invalid_input("请求载荷不是有效的 UTF-8 JSON"))?;
            Ok(bytes.clone())
        }
        InvokeBody::Json(value) => {
            let bytes = serde_json::to_vec(value)
                .map_err(|_| ProjectStoreError::invalid_input("请求 JSON 编码失败"))?;
            if bytes.len() > MAX_IPC_PAYLOAD_BYTES {
                return Err(ProjectStoreError::invalid_input(
                    "请求载荷超过 64 MiB 上限",
                ));
            }
            Ok(bytes)
        }
    }
}

/// 直接返回已构造好的 UTF-8 JSON 字节流：
/// - `binary = true`：走 `InvokeResponseBody::Raw` 零拷贝二进制返回；
/// - `binary = false`：直接走 `InvokeResponseBody::Json(String)`，同样跳过 Rust `Value` 树构造。
pub(crate) fn utf8_json_response(bytes: Vec<u8>, binary: bool) -> StoreResult<Response> {
    if bytes.len() > MAX_IPC_PAYLOAD_BYTES {
        return Err(ProjectStoreError::invalid_input("响应载荷超过 64 MiB 上限"));
    }
    let body = if binary {
        InvokeResponseBody::Raw(bytes)
    } else {
        let text = String::from_utf8(bytes)
            .map_err(|_| ProjectStoreError::internal("响应内容不是有效的 UTF-8 JSON"))?;
        InvokeResponseBody::Json(text)
    };
    Ok(Response::new(body))
}

pub(crate) fn raw_bytes_response(bytes: Vec<u8>) -> Response {
    Response::new(InvokeResponseBody::Raw(bytes))
}
