use image::{ImageDecoder, ImageFormat, ImageReader, RgbaImage};
use serde::{Deserialize, Serialize};
use std::io::Cursor;

pub(crate) const WORKPACK: &str = "ui-slice-workpack/1";
pub(crate) const WORKPACK_V2: &str = "ui-slice-workpack/2";
pub(crate) const LEGACY: &str = "ai-canvas-ui-slice/1";
pub(crate) const MAX_GENERATIONS: usize = 128;
pub(crate) const MAX_REVIEW_BYTES: u64 = 4 * 1024 * 1024;

fn generation_id(value: &str) -> bool {
    value.len() == 36 && value.bytes().enumerate().all(|(index, byte)| match index {
        8 | 13 | 18 | 23 => byte == b'-',
        _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
    })
}

pub(crate) fn generation_entry(name: &str) -> bool {
    [".original", "-before.png", "-after.png"].iter().any(|suffix| {
        name.strip_prefix("generation/").and_then(|rest| rest.strip_suffix(*suffix)).is_some_and(generation_id)
    })
}

pub(crate) fn decode_generation(bytes: &[u8], format: ImageFormat) -> Result<RgbaImage, &'static str> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(128_000_000);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| "生成图解码失败或超过尺寸限制")?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > 32_000_000 { return Err("生成图超过像素预算"); }
    let orientation = decoder.orientation().map_err(|_| "读取生成图方向失败")?;
    let mut image = image::DynamicImage::from_decoder(decoder).map_err(|_| "生成图解码失败")?;
    image.apply_orientation(orientation);
    Ok(image.into_rgba8())
}

fn resize_generation_to_fit(mut image: RgbaImage, width: u32, height: u32) -> RgbaImage {
    let scale = f64::min(f64::from(width) / f64::from(image.width()), f64::from(height) / f64::from(image.height()));
    let fitted_width = ((f64::from(image.width()) * scale).round() as u32).clamp(1, width);
    let fitted_height = ((f64::from(image.height()) * scale).round() as u32).clamp(1, height);
    if image.dimensions() != (fitted_width, fitted_height) {
        for pixel in image.pixels_mut() {
            let alpha = u16::from(pixel.0[3]);
            for channel in &mut pixel.0[..3] { *channel = ((u16::from(*channel) * alpha + 127) / 255) as u8; }
        }
        image = image::imageops::resize(&image, fitted_width, fitted_height, image::imageops::FilterType::Triangle);
        for pixel in image.pixels_mut() {
            let alpha = u16::from(pixel.0[3]);
            for channel in &mut pixel.0[..3] {
                *channel = if alpha == 0 { 0 } else { ((u16::from(*channel) * 255 + alpha / 2) / alpha).min(255) as u8 };
            }
        }
    }
    image
}

pub(crate) fn fit_generation(image: RgbaImage, width: u32, height: u32) -> RgbaImage {
    let image = resize_generation_to_fit(image, width, height);
    let (fitted_width, fitted_height) = image.dimensions();
    if (fitted_width, fitted_height) == (width, height) { return image; }
    let mut placed = RgbaImage::new(width, height);
    image::imageops::replace(&mut placed, &image, i64::from((width - fitted_width) / 2), i64::from((height - fitted_height) / 2));
    placed
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum PlacementIssue { Empty, Opaque, Aspect, Reference }

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "algorithm", rename_all = "kebab-case", deny_unknown_fields)]
pub(crate) enum GenerationPlacement {
    SelectionV1 { #[serde(default, skip_serializing_if = "Option::is_none")] issue: Option<PlacementIssue> },
}

fn alpha_bounds(image: &RgbaImage) -> Option<[u32; 4]> {
    let (mut left, mut top, mut right, mut bottom) = (image.width(), image.height(), 0, 0);
    for (column, row, pixel) in image.enumerate_pixels() {
        if pixel.0[3] != 0 {
            left = left.min(column);
            top = top.min(row);
            right = right.max(column + 1);
            bottom = bottom.max(row + 1);
        }
    }
    (left < right && top < bottom).then(|| [left, top, right - left, bottom - top])
}

fn anchored_offset(start: u32, length: u32, frame: u32, fitted: u32) -> i64 {
    let padding = length - fitted;
    i64::from(start + match (start == 0, start + length == frame) {
        (true, false) => 0,
        (false, true) => padding,
        _ => padding / 2,
    })
}

pub(crate) fn place_generation(image: RgbaImage, before: &RgbaImage, subject: bool) -> (RgbaImage, GenerationPlacement) {
    let (width, height) = before.dimensions();
    let frame = [0, 0, width, height];
    let reference = if subject { alpha_bounds(before) } else { Some(frame) };
    let [left, top, target_width, target_height] = reference.unwrap_or(frame);
    let issue = if !image.pixels().any(|pixel| pixel.0[3] > 8) {
        Some(PlacementIssue::Empty)
    } else if reference.is_none() {
        Some(PlacementIssue::Reference)
    } else if subject && image.pixels().all(|pixel| pixel.0[3] >= 250)
        && (before.pixels().filter(|pixel| pixel.0[3] <= 8).count() as u64) * 100 >= u64::from(width) * u64::from(height) {
        Some(PlacementIssue::Opaque)
    } else {
        None
    };
    let content = if subject { alpha_bounds(&image) } else { None };
    let image = match content {
        Some([left, top, width, height]) if (width, height) != image.dimensions() => {
            image::imageops::crop_imm(&image, left, top, width, height).to_image()
        }
        _ => image,
    };
    let fitted = resize_generation_to_fit(image, target_width, target_height);
    let (fitted_width, fitted_height) = fitted.dimensions();
    let tolerance = |axis: u32| if subject { (axis / 10).max(1) } else { 1 };
    let issue = issue.or_else(|| {
        if !fitted.pixels().any(|pixel| pixel.0[3] > 8) { return Some(PlacementIssue::Empty); }
        let shrunken_patch = !subject && alpha_bounds(before).zip(alpha_bounds(&fitted)).is_some_and(
            |([_, _, before_width, before_height], [_, _, content_width, content_height])|
                content_width * 4 < before_width * 3 || content_height * 4 < before_height * 3);
        (shrunken_patch || target_width - fitted_width > tolerance(target_width)
            || target_height - fitted_height > tolerance(target_height)).then_some(PlacementIssue::Aspect)
    });
    let placed = if (fitted_width, fitted_height) == (width, height) { fitted } else {
        let mut placed = RgbaImage::new(width, height);
        image::imageops::replace(&mut placed, &fitted,
            anchored_offset(left, target_width, width, fitted_width),
            anchored_offset(top, target_height, height, fitted_height));
        placed
    };
    (placed, GenerationPlacement::SelectionV1 { issue })
}

#[cfg(test)]
mod placement_tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn uses_visible_bounds_without_stretching_or_dropping_soft_edges() {
        let before = RgbaImage::from_fn(24, 10, |column, row| {
            Rgba([0, 0, 0, if (2..20).contains(&column) && (1..5).contains(&row) { 255 } else { 0 }])
        });
        let generated = RgbaImage::from_fn(64, 64, |column, row| {
            Rgba([40, 80, 160, if (13..31).contains(&column) && (40..44).contains(&row) {
                if column == 13 { 5 } else { 192 }
            } else { 0 }])
        });
        let (placed, status) = place_generation(generated, &before, true);
        assert_eq!(status, GenerationPlacement::SelectionV1 { issue: None });
        assert_eq!(placed.dimensions(), (24, 10));
        assert_eq!(alpha_bounds(&placed), Some([2, 1, 18, 4]));
        assert_eq!(placed.get_pixel(2, 1).0[3], 5);
        assert_eq!(placed.get_pixel(3, 1).0[3], 192);
    }

    #[test]
    fn rejects_a_square_background_as_a_wide_ready_candidate() {
        let before = RgbaImage::from_pixel(48, 27, Rgba([5, 10, 20, 255]));
        let square = RgbaImage::from_pixel(32, 32, Rgba([10, 20, 40, 255]));
        let (placed, status) = place_generation(square, &before, true);
        assert_eq!(placed.dimensions(), (48, 27));
        assert_eq!(alpha_bounds(&placed), Some([10, 0, 27, 27]));
        assert_eq!(status, GenerationPlacement::SelectionV1 { issue: Some(PlacementIssue::Aspect) });
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GenerationAsset {
    pub(crate) id: String,
    pub(crate) format: String,
    pub(crate) before_sha256: String,
    pub(crate) after_sha256: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TextWorkpack {
    pub(crate) game_title: String,
    pub(crate) title_source: String,
    pub(crate) images: Vec<ImageNames>,
    pub(crate) texts: Vec<TextLayer>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) generation_history: Vec<Generation>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImageNames {
    english_name: String,
    description: String,
    prompt: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    generation_prompt: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    node_key: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    parent_key: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    occlusion: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    inference: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Generation {
    pub(crate) id: String,
    pub(crate) owner_key: String,
    pub(crate) name: String,
    english_name: String,
    description: String,
    prompt: String,
    model: String,
    provider: String,
    created_at: u64,
    pub(crate) output_sha256: String,
    pub(crate) width: u32,
    pub(crate) height: u32,
    layer: usize,
    pub(crate) rect: [u32; 4],
    pub(crate) rings: Vec<Vec<[u32; 2]>>,
    reference: String,
    occlusion: String,
    inference: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) placement: Option<GenerationPlacement>,
}

impl Generation {
    pub(crate) fn align_subject(&self) -> bool {
        self.reference == "crop" && !self.owner_key.is_empty()
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TextLayer {
    id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    parent_key: String,
    pub(crate) before_image: usize,
    name: String,
    english_name: String,
    text: String,
    transcript: String,
    evidence: Option<[u32; 4]>,
    x: f64,
    y: f64,
    paragraph: Option<[f64; 2]>,
    align: Align,
    font: String,
    size: f64,
    fill: [u8; 3],
    stroke: Option<Stroke>,
    shadow: Option<Shadow>,
    pub(crate) approved: bool,
    visible: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Align { Left, Center, Right }

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stroke {
    width: f64,
    color: [u8; 3],
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Shadow {
    distance: f64,
    angle: f64,
    blur: f64,
    opacity: f64,
    color: [u8; 3],
}

fn text(value: &str, limit: usize, multiline: bool) -> bool {
    value.chars().count() <= limit && !value.chars().any(|character| {
        (character.is_control() && !(multiline && matches!(character, '\n' | '\t')))
            || matches!(character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    })
}

fn between(value: f64, min: f64, max: f64) -> bool {
    (min..=max).contains(&value)
}

impl TextWorkpack {
    pub(crate) fn extended(&self) -> bool {
        !self.generation_history.is_empty() || self.images.iter().any(|image| !image.node_key.is_empty()
            || !image.parent_key.is_empty() || !image.occlusion.is_empty() || !image.inference.is_empty())
            || self.texts.iter().any(|row| !row.parent_key.is_empty())
    }

    pub(crate) fn validate(&self, count: usize, width: u32, height: u32) -> Result<(), &'static str> {
        if self.images.len() != count || count + self.texts.len() > 128
            || (count + self.texts.len() == 0 && self.generation_history.is_empty())
            || !text(&self.game_title, 80, false) || !text(&self.title_source, 512, false)
            || (!self.title_source.trim().is_empty() && self.game_title.trim().is_empty())
            || self.images.iter().any(|image| !text(&image.english_name, 80, false)
                || !text(&image.description, 320, true) || !text(&image.prompt, 600, true)
                || !text(&image.generation_prompt, 2048, true))
        {
            return Err("文字工作包名称、提示词或数量无效");
        }
        let key_ok = |key: &str| key.len() <= 80 && key.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
        let mut keys = std::collections::HashMap::new();
        for (index, image) in self.images.iter().enumerate() {
            if !key_ok(&image.node_key) || (!image.node_key.is_empty() && keys.insert(image.node_key.as_str(), index).is_some())
                || !text(&image.occlusion, 240, true) || !text(&image.inference, 240, true) {
                return Err("图片身份或遮挡说明无效");
            }
        }
        let valid_parent = |parent: &str, slot: usize| parent.is_empty() || keys.get(parent).is_some_and(|index| *index < slot);
        if self.images.iter().enumerate().any(|(index, row)| !valid_parent(&row.parent_key, index))
            || self.texts.iter().any(|row| !valid_parent(&row.parent_key, row.before_image)) {
            return Err("承载图片必须存在且排在其附属图片和文字下方");
        }
        let mut ids = std::collections::HashSet::new();
        let mut total_pixels = 0u64;
        if self.generation_history.len() > MAX_GENERATIONS { return Err("生成历史超过 128 项"); }
        for version in &self.generation_history {
            let [left, top, right, bottom] = version.rect;
            if left >= right || top >= bottom || right > width || bottom > height { return Err("生成位置超出原图"); }
            let area = u64::from(right - left) * u64::from(bottom - top);
            total_pixels += area;
            if area > 8_000_000 || total_pixels > 64_000_000 || version.width == 0 || version.height == 0
                || version.width > 8192 || version.height > 8192 || u64::from(version.width) * u64::from(version.height) > 32_000_000
                || !generation_id(&version.id)
                || !ids.insert(&version.id) || !key_ok(&version.owner_key) || version.output_sha256.len() != 64
                || !version.output_sha256.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                || !matches!(version.reference.as_str(), "source" | "crop") || version.created_at == 0 || version.created_at > 8_640_000_000_000_000
                || !(1..=129).contains(&version.layer) || version.name.trim().is_empty() || !text(&version.name, 80, false)
                || !text(&version.english_name, 80, false) || !text(&version.description, 1024, true) || version.prompt.trim().is_empty()
                || !text(&version.prompt, 2048, true) || version.model.trim().is_empty() || !text(&version.model, 256, false)
                || !text(&version.provider, 128, false) || !text(&version.occlusion, 240, true) || !text(&version.inference, 240, true)
                || version.rings.len() > 16 || version.rings.iter().map(Vec::len).sum::<usize>() > 128
                || version.rings.iter().any(|ring| ring.len() < 3 || ring.iter().any(|[x,y]| *x < left || *x > right || *y < top || *y > bottom)) {
                return Err("生成版本身份、像素预算、选区或提示词无效");
            }
        }
        let mut minimum_slot = 0;
        for (index, row) in self.texts.iter().enumerate() {
            if row.before_image < minimum_slot || row.before_image > count
                || row.id.len() != 36 || !row.id.bytes().enumerate().all(|(offset, byte)| {
                    match offset { 8 | 13 | 18 | 23 => byte == b'-', _ => byte.is_ascii_hexdigit() }
                })
                || self.texts[..index].iter().any(|other| other.id == row.id)
                || row.name.trim().is_empty() || !text(&row.name, 80, false)
                || !text(&row.english_name, 80, false)
                || !text(&row.text, 1024, true) || !text(&row.transcript, 1024, true)
                || !text(&row.font, 128, false)
                || (row.approved && (row.text.trim().is_empty() || row.font.trim().is_empty()))
                || (row.visible && !row.approved)
                || !between(row.x, 0., f64::from(width)) || !between(row.y, 0., f64::from(height))
                || !between(row.size, 1., 1024.)
                || row.paragraph.is_some_and(|[w, h]| !between(w, 1., f64::from(width) - row.x)
                    || !between(h, 1., f64::from(height) - row.y))
                || row.evidence.is_some_and(|[x0, y0, x1, y1]| x0 >= x1 || y0 >= y1 || x1 > width || y1 > height)
                || row.stroke.as_ref().is_some_and(|effect| !between(effect.width, 1., 250.) || effect.width.fract() != 0.)
                || row.shadow.as_ref().is_some_and(|effect| !between(effect.distance, 0., 300.)
                    || !between(effect.angle, -180., 180.) || !between(effect.blur, 0., 250.)
                    || !between(effect.opacity, 0., 100.) || effect.distance.fract() != 0.
                    || effect.blur.fract() != 0.)
            {
                return Err("文字工作包的层序、文案、位置或样式无效");
            }
            minimum_slot = row.before_image;
        }
        Ok(())
    }
}
