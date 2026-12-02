use image::RgbaImage;
use serde::Serialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use windows::{
    Foundation::{AsyncStatus, Rect},
    Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
    Media::Ocr::{OcrEngine, OcrWord},
    Storage::Streams::DataWriter,
    Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
};

use super::ui_slice_pixels::check_cancelled;

const MAX_OCR_EDGE: u32 = 4096;
const MAX_OCR_WORDS_PER_LINE: u32 = 1024;

struct WinRtApartment;

impl Drop for WinRtApartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

#[derive(Serialize)]
struct Candidate {
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    transcript: Option<String>,
    evidence: [u32; 4],
}

fn decimal_suggestion(transcript: &str, middle_dot_is_decimal: impl FnOnce() -> bool) -> Option<String> {
    fn is_currency(character: char) -> bool {
        matches!(character, '$' | '¥' | '￥' | '€' | '£' | '₩' | '₹')
    }

    fn decimal_digit(character: char) -> bool {
        character.is_ascii_digit() || ('０'..='９').contains(&character)
    }

    let trimmed = transcript.trim();
    let (prefix, amount, suffix) = if let Some(currency) = trimmed.chars().next().filter(|value| is_currency(*value)) {
        (Some(currency), &trimmed[currency.len_utf8()..], None)
    } else if let Some(currency) = trimmed.chars().next_back().filter(|value| is_currency(*value)) {
        (None, &trimmed[..trimmed.len() - currency.len_utf8()], Some(currency))
    } else {
        (None, trimmed, None)
    };
    let (integer, fractional) = amount.split_once(['.', '．', '·'])?;
    let middle_dot = amount[integer.len()..].starts_with('·');
    let (integer, fractional) = (integer.trim(), fractional.trim());
    if integer.is_empty() || fractional.is_empty() || !integer.chars().chain(fractional.chars()).all(decimal_digit) {
        return None;
    }
    if middle_dot && !middle_dot_is_decimal() {
        return None;
    }
    if transcript.is_ascii() && !transcript.bytes().any(|byte| byte.is_ascii_whitespace()) {
        return None;
    }

    let mut suggestion = String::with_capacity(transcript.len());
    suggestion.extend(prefix);
    let digits = |character| match character {
        '０'..='９' => char::from(b'0' + (character as u32 - '０' as u32) as u8),
        _ => character,
    };
    suggestion.extend(integer.chars().map(digits));
    suggestion.push('.');
    suggestion.extend(fractional.chars().map(digits));
    suggestion.extend(suffix);
    (suggestion != transcript).then_some(suggestion)
}

fn dot_is_at_baseline(dot: Rect, left: Rect, right: Rect) -> bool {
    dot.Width > 0.0 && dot.Height > 0.0
        && left.X + left.Width <= dot.X && dot.X + dot.Width <= right.X
        && [left, right].into_iter().all(|word| {
            let bottom = word.Y + word.Height;
            dot.Width <= word.Height / 3.0 && dot.Height <= word.Height / 3.0
                && dot.Y >= bottom - word.Height / 3.0
                && dot.Y + dot.Height <= bottom + word.Height / 8.0
        })
}

fn middle_dot_at_baseline(
    transcript: &str,
    word_count: u32,
    word_at: impl Fn(u32) -> windows::core::Result<OcrWord>,
) -> windows::core::Result<bool> {
    let mut tokens = transcript.split_whitespace();
    let Some(index) = tokens.position(|token| token == "·") else { return Ok(false) };
    if index == 0 || index + 1 >= word_count as usize || index + 1 + tokens.count() != word_count as usize {
        return Ok(false);
    }
    let index = index as u32;
    let dot = word_at(index)?;
    if dot.Text()?.as_wide() != [0x00b7] {
        return Ok(false);
    }
    Ok(dot_is_at_baseline(dot.BoundingRect()?, word_at(index - 1)?.BoundingRect()?, word_at(index + 1)?.BoundingRect()?))
}

pub(super) fn recognize(image: &RgbaImage, limit: usize, cancel: &CancellationToken) -> Result<Value, String> {
    check_cancelled(cancel)?;
    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| "无法初始化 Windows 本地 OCR")?;
    let _apartment = WinRtApartment;
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|error| format!("Windows OCR 不可用，请在系统语言设置中检查 OCR 语言包（{}）", error.code()))?;
    let max_edge = OcrEngine::MaxImageDimension().map_err(|_| "无法读取 Windows OCR 图像尺寸限制")?
        .min(MAX_OCR_EDGE);
    if max_edge == 0 {
        return Err("Windows OCR 图像尺寸限制无效".into());
    }
    let width = image.width();
    let height = image.height();
    let edge = width.max(height).max(max_edge);
    let scaled_width = (width * max_edge / edge).max(1);
    let scaled_height = (height * max_edge / edge).max(1);
    let mut grayscale = Vec::with_capacity((scaled_width * scaled_height) as usize);
    for y in 0..scaled_height {
        check_cancelled(cancel)?;
        let source_y = y * height / scaled_height;
        for x in 0..scaled_width {
            let source_x = x * width / scaled_width;
            let [red, green, blue, alpha] = image.get_pixel(source_x, source_y).0;
            let luminance = (77 * u32::from(red) + 150 * u32::from(green) + 29 * u32::from(blue)) >> 8;
            grayscale.push(((luminance * u32::from(alpha) + 255 * (255 - u32::from(alpha)) + 127) / 255) as u8);
        }
    }
    let bitmap = (|| -> windows::core::Result<_> {
        let writer = DataWriter::new()?;
        writer.WriteBytes(&grayscale)?;
        let buffer = writer.DetachBuffer()?;
        SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Gray8, scaled_width as i32, scaled_height as i32)
    })().map_err(|_| "无法准备本地 OCR 图像")?;
    drop(grayscale);
    check_cancelled(cancel)?;
    let operation = engine.RecognizeAsync(&bitmap).map_err(|_| "无法启动本地 OCR")?;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if cancel.is_cancelled() || Instant::now() >= deadline {
            let _ = operation.Cancel();
            check_cancelled(cancel)?;
            return Err("本地 OCR 超时，请尝试视觉识别或手工录入".into());
        }
        let status = operation.Status().map_err(|_| "无法读取本地 OCR 状态")?;
        if status != AsyncStatus::Started {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let result = operation.GetResults().map_err(|_| "本地 OCR 未返回有效结果")?;
    let lines = result.Lines().map_err(|_| "无法读取 OCR 行列表")?;
    let count = lines.Size().map_err(|_| "无法读取 OCR 行数")?;
    let mut candidates = Vec::with_capacity(limit.min(count as usize));
    let mut truncated = false;
    for index in 0..count {
        check_cancelled(cancel)?;
        if candidates.len() == limit {
            truncated = true;
            break;
        }
        let candidate = (|| -> windows::core::Result<Option<_>> {
            let line = lines.GetAt(index)?;
            let words = line.Words()?;
            let count = words.Size()?;
            if count == 0 || count > MAX_OCR_WORDS_PER_LINE {
                return Ok(None);
            }
            let mut bounds = [f32::INFINITY, f32::INFINITY, 0_f32, 0_f32];
            for index in 0..count {
                let rect = words.GetAt(index)?.BoundingRect()?;
                bounds[0] = bounds[0].min(rect.X);
                bounds[1] = bounds[1].min(rect.Y);
                bounds[2] = bounds[2].max(rect.X + rect.Width);
                bounds[3] = bounds[3].max(rect.Y + rect.Height);
            }
            let scale_x = f64::from(width) / f64::from(scaled_width);
            let scale_y = f64::from(height) / f64::from(scaled_height);
            let evidence = [
                ((f64::from(bounds[0]) * scale_x).floor() as u32).min(width),
                ((f64::from(bounds[1]) * scale_y).floor() as u32).min(height),
                ((f64::from(bounds[2]) * scale_x).ceil() as u32).min(width),
                ((f64::from(bounds[3]) * scale_y).ceil() as u32).min(height),
            ];
            let content = line.Text()?.to_string();
            if evidence[0] >= evidence[2] || evidence[1] >= evidence[3] || content.trim().is_empty()
                || content.chars().count() > 512 || content.chars().any(|character| {
                    character.is_control() || matches!(character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                })
            {
                return Ok(None);
            }
            let (text, transcript) = match decimal_suggestion(&content, || {
                middle_dot_at_baseline(&content, count, |index| words.GetAt(index)).unwrap_or(false)
            }) {
                Some(text) => (text, Some(content)),
                None => (content, None),
            };
            Ok(Some(Candidate { text, transcript, evidence }))
        })().map_err(|_| "无法读取 OCR 文字或坐标")?;
        if let Some(candidate) = candidate {
            candidates.push(candidate);
        }
    }
    check_cancelled(cancel)?;
    let language = engine.RecognizerLanguage().and_then(|language| language.LanguageTag())
        .map(|language| language.to_string()).unwrap_or_default();
    Ok(json!({ "texts": candidates, "truncated": truncated, "language": language,
        "scaled": scaled_width != width || scaled_height != height }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_unambiguous_decimal_ocr_suggestions() {
        for (raw, expected) in [("8 ． 00", "8.00"), ("￥ ８ ． ００", "￥8.00"), ("８.００ €", "8.00€")] {
            assert_eq!(decimal_suggestion(raw, || panic!("ordinary decimal does not need bounds")).as_deref(), Some(expected));
        }
        for raw in ["8.00", "¥8.00", "8 00", "8 0 . 00", "1,234.00", "8．00．1", "v8 ． 00", "8 ． 00 元", "$8.00€"] {
            assert!(decimal_suggestion(raw, || panic!("no middle dot")).is_none(), "{raw}");
        }
    }

    #[test]
    fn distinguishes_decimal_position_from_a_centered_middle_dot() {
        let left = Rect { X: 117.0, Y: 105.0, Width: 45.0, Height: 71.0 };
        let right = Rect { X: 193.0, Y: 105.0, Width: 100.0, Height: 71.0 };
        let dot = Rect { X: 172.0, Y: 164.0, Width: 12.0, Height: 12.0 };
        let at_baseline = || dot_is_at_baseline(dot, left, right);
        assert_eq!(decimal_suggestion("8 · 00", at_baseline).as_deref(), Some("8.00"));
        assert_eq!(decimal_suggestion("￥ ８ · ００", at_baseline).as_deref(), Some("￥8.00"));
        for other in [Rect { Y: 140.0, ..dot }, Rect { X: 155.0, ..dot }, Rect { Height: 0.0, ..dot }, Rect { Y: 180.0, ..dot }] {
            assert!(decimal_suggestion("8 · 00", || dot_is_at_baseline(other, left, right)).is_none());
        }
        for raw in ["3 · 4 · 5", "v8 · 00", "8 · 00 元", "1,234 · 00"] {
            assert!(decimal_suggestion(raw, at_baseline).is_none(), "{raw}");
        }
    }

    #[test]
    #[ignore = "requires a local Windows OCR language pack and a PNG containing the fixture price 8.00"]
    fn reads_price_and_reports_image_coordinates() {
        let filename = std::env::var_os("UI_SLICE_OCR_FIXTURE").expect("set UI_SLICE_OCR_FIXTURE to the fixture PNG");
        let image = image::open(filename).expect("read OCR fixture").into_rgba8();
        let result = recognize(&image, 16, &CancellationToken::new()).expect("recognize with Windows OCR");
        let texts = result["texts"].as_array().expect("OCR candidate list");
        let price = texts.iter().find(|entry| entry["text"] == "8.00").unwrap_or_else(|| panic!("price missing in {result}"));
        if let Some(transcript) = price["transcript"].as_str() {
            assert_eq!(decimal_suggestion(transcript, || true).as_deref(), Some("8.00"));
        }
        let bounds: [u32; 4] = serde_json::from_value(price["evidence"].clone()).expect("image coordinates");
        assert!(bounds[0] < bounds[2] && bounds[2] <= image.width());
        assert!(bounds[1] < bounds[3] && bounds[3] <= image.height());
        if let Some(filename) = std::env::var_os("UI_SLICE_OCR_CENTERED_DOT_FIXTURE") {
            let image = image::open(filename).expect("read centered dot fixture").into_rgba8();
            let result = recognize(&image, 16, &CancellationToken::new()).expect("recognize centered dot");
            let texts = result["texts"].as_array().expect("OCR candidate list");
            assert!(texts.iter().any(|entry| entry["text"].as_str().is_some_and(|text| text.contains('·'))
                && entry["transcript"].is_null()), "centered dot not preserved in {result}");
        }
    }
}
