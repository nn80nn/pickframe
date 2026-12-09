use std::{
    fs,
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use image::{
    DynamicImage, ExtendedColorType, ImageEncoder,
    codecs::{
        jpeg::JpegEncoder,
        png::{CompressionType, FilterType as PngFilter, PngEncoder},
        webp::WebPEncoder,
    },
    imageops::FilterType,
    metadata::Orientation,
};
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use crate::{
    catalog::Catalog,
    images::{ImageSize, decode_photo, rgb_gain},
};

const MAX_EDGE: u32 = 32_768;
const MAX_WEBP_EDGE: u32 = 16_384;
const MAX_PIXELS: u64 = 64_000_000;
const MAX_RESIZE_SCRATCH_PIXELS: u64 = (512 * 1024 * 1024) / 16;

/// Coordinates are relative to the oriented image after the user rotation and flip.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Crop {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EditFormat {
    Jpeg,
    Png,
    Webp,
}

impl EditFormat {
    fn extension(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Webp => "webp",
        }
    }

    fn max_edge(self) -> u32 {
        match self {
            Self::Webp => MAX_WEBP_EDGE,
            Self::Jpeg | Self::Png => MAX_EDGE,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EditSource {
    Developed,
    Camera,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditOptions {
    pub crop: Crop,
    pub rotation: u8,
    pub flip_horizontal: bool,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub format: EditFormat,
    pub quality: u8,
    pub exposure: f32,
    pub warmth: f32,
    pub source: EditSource,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditReport {
    pub path: PathBuf,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
}

pub fn export_edited(
    catalog: &Catalog,
    id: &str,
    file: usize,
    target: &Path,
    options: EditOptions,
) -> Result<EditReport> {
    options.validate()?;
    let photo = catalog.photo(id)?;
    let selected = photo
        .files
        .get(file)
        .context("This photo variant is unavailable")?;
    let size = match options.source {
        EditSource::Developed => ImageSize::Full,
        EditSource::Camera => ImageSize::Camera,
    };
    let target = fs::canonicalize(target).context("Could not open the destination folder")?;
    ensure!(target.is_dir(), "Choose a destination folder");
    let source = catalog.source(selected)?;
    let image = decode_photo(&source, selected.kind, size)?;
    let image = edit_geometry(image, options)?;
    let (width, height) = (image.width(), image.height());

    let path = target.join(format!(
        "{}.edited.{}",
        selected.name,
        options.format.extension()
    ));
    let mut temp = NamedTempFile::new_in(&target).context("Could not create the edited image")?;
    {
        let mut writer = BufWriter::new(temp.as_file_mut());
        encode(image, options, &mut writer).context("Could not encode the edited image")?;
        writer.flush()?;
    }
    temp.as_file().sync_all()?;
    let bytes = temp.as_file().metadata()?.len();
    temp.persist_noclobber(&path).map_err(|error| {
        if error.error.kind() == io::ErrorKind::AlreadyExists {
            anyhow::anyhow!("A file with this name already exists in the destination")
        } else {
            anyhow::Error::from(error.error).context("Could not save the edited image")
        }
    })?;
    Ok(EditReport {
        path,
        width,
        height,
        bytes,
    })
}

impl EditOptions {
    fn validate(self) -> Result<()> {
        ensure!(
            self.rotation < 4,
            "Rotation must be between 0 and 3 quarter turns"
        );
        ensure!(
            (1..=100).contains(&self.quality),
            "Quality must be between 1 and 100"
        );
        ensure!(
            (-3.0..=3.0).contains(&self.exposure) && (-100.0..=100.0).contains(&self.warmth),
            "Invalid exposure or warmth"
        );
        ensure!(
            [self.width, self.height]
                .into_iter()
                .flatten()
                .all(|edge| { (1..=self.format.max_edge()).contains(&edge) }),
            "Invalid export dimensions"
        );
        if let (Some(width), Some(height)) = (self.width, self.height) {
            ensure!(
                pixel_count(width, height) <= MAX_PIXELS,
                "The edited image is too large"
            );
        }
        ensure!(
            valid_crop_axis(self.crop.x, self.crop.width)
                && valid_crop_axis(self.crop.y, self.crop.height),
            "The crop must have positive dimensions and fit inside the image"
        );
        Ok(())
    }
}

fn valid_crop_axis(start: f64, length: f64) -> bool {
    (0.0..1.0).contains(&start)
        && (0.0..=1.0).contains(&length)
        && length > 0.0
        && start + length <= 1.0 + f64::EPSILON
}

fn pixel_count(width: u32, height: u32) -> u64 {
    u64::from(width) * u64::from(height)
}

fn crop_axis(start: f64, length: f64, edge: u32) -> (u32, u32) {
    let first = ((start * f64::from(edge)).round() as u32).min(edge - 1);
    let end = (((start + length) * f64::from(edge)).round() as u32).clamp(first + 1, edge);
    (first, end - first)
}

fn output_dimensions(width: u32, height: u32, options: EditOptions) -> Result<(u32, u32)> {
    let scale = |original: u32, reference: u32, requested: u32| {
        let (original, reference, requested) = (
            u64::from(original),
            u64::from(reference),
            u64::from(requested),
        );
        ((original * requested + reference / 2) / reference).max(1)
    };
    let (out_width, out_height) = match (options.width, options.height) {
        (Some(w), Some(h)) => (u64::from(w), u64::from(h)),
        (Some(w), None) => (u64::from(w), scale(height, width, w)),
        (None, Some(h)) => (scale(width, height, h), u64::from(h)),
        (None, None) => (u64::from(width), u64::from(height)),
    };
    let max_edge = u64::from(options.format.max_edge());
    ensure!(
        (1..=max_edge).contains(&out_width)
            && (1..=max_edge).contains(&out_height)
            && out_width * out_height <= MAX_PIXELS,
        "The edited image exceeds the size limit for {}",
        options.format.extension()
    );
    Ok((out_width as u32, out_height as u32))
}

fn edit_geometry(mut image: DynamicImage, options: EditOptions) -> Result<DynamicImage> {
    let (width, height) = (image.width(), image.height());
    ensure!(
        (1..=MAX_EDGE).contains(&width)
            && (1..=MAX_EDGE).contains(&height)
            && pixel_count(width, height) <= MAX_PIXELS,
        "The source image exceeds the editing size limit"
    );
    let (display_width, display_height) = if options.rotation % 2 == 0 {
        (width, height)
    } else {
        (height, width)
    };
    let (x, width) = crop_axis(options.crop.x, options.crop.width, display_width);
    let (y, height) = crop_axis(options.crop.y, options.crop.height, display_height);
    let (out_width, out_height) = output_dimensions(width, height, options)?;
    let resize = (width, height) != (out_width, out_height);
    // The resampler allocates an RGBA f32 buffer at source width by destination height.
    let scratch = pixel_count(width, out_height);
    let transposed_scratch = pixel_count(height, out_width);
    ensure!(
        !resize || scratch.min(transposed_scratch) <= MAX_RESIZE_SCRATCH_PIXELS,
        "Resizing this image would require too much memory"
    );

    let orientation = match (options.rotation, options.flip_horizontal) {
        (1, false) => Orientation::Rotate90,
        (2, false) => Orientation::Rotate180,
        (3, false) => Orientation::Rotate270,
        (0, true) => Orientation::FlipHorizontal,
        (1, true) => Orientation::Rotate90FlipH,
        (2, true) => Orientation::FlipVertical,
        (3, true) => Orientation::Rotate270FlipH,
        _ => Orientation::NoTransforms,
    };
    image.apply_orientation(orientation);
    if (width, height) != (display_width, display_height) {
        image = image.crop_imm(x, y, width, height);
    }
    if resize {
        // A transpose lets the same filter handle extreme aspect ratio changes with less memory.
        let transpose = scratch > MAX_RESIZE_SCRATCH_PIXELS;
        if transpose {
            image.apply_orientation(Orientation::Rotate90FlipH);
        }
        let (out_width, out_height) = if transpose {
            (out_height, out_width)
        } else {
            (out_width, out_height)
        };
        image = resize_image(image, out_width, out_height);
        if transpose {
            image.apply_orientation(Orientation::Rotate90FlipH);
        }
    }
    Ok(image)
}

fn resize_image(image: DynamicImage, width: u32, height: u32) -> DynamicImage {
    if !image.color().has_alpha() {
        return image.resize_exact(width, height, FilterType::Lanczos3);
    }
    // Premultiply in 16 bits so transparent pixels do not tint nearby pixels during filtering.
    const OPAQUE: u32 = u16::MAX as u32;
    let mut rgba = image.into_rgba16();
    for pixel in rgba.pixels_mut() {
        let alpha = u32::from(pixel.0[3]);
        for channel in &mut pixel.0[..3] {
            *channel = ((u32::from(*channel) * alpha + OPAQUE / 2) / OPAQUE) as u16;
        }
    }
    let mut resized = image::imageops::resize(&rgba, width, height, FilterType::Lanczos3);
    for pixel in resized.pixels_mut() {
        let alpha = u32::from(pixel.0[3]).max(1);
        for channel in &mut pixel.0[..3] {
            *channel = ((u32::from(*channel) * OPAQUE + alpha / 2) / alpha).min(OPAQUE) as u16;
        }
    }
    DynamicImage::ImageRgba16(resized)
}

fn encode(image: DynamicImage, options: EditOptions, writer: impl Write) -> Result<()> {
    let (width, height) = (image.width(), image.height());
    let (mut pixels, color) = if image.color().has_alpha() {
        (image.into_rgba8().into_raw(), ExtendedColorType::Rgba8)
    } else {
        (image.into_rgb8().into_raw(), ExtendedColorType::Rgb8)
    };
    if options.exposure != 0.0 || options.warmth != 0.0 {
        let exposure = 2.0_f32.powf(options.exposure);
        let warmth = options.warmth / 400.0;
        let lookup = [1.0 + warmth, 1.0, 1.0 - warmth].map(|factor| {
            std::array::from_fn::<_, 256, _>(|index| rgb_gain(index as u8, exposure * factor))
        });
        for pixel in pixels.chunks_exact_mut(usize::from(color.bits_per_pixel() / 8)) {
            for (channel, table) in pixel.iter_mut().zip(&lookup) {
                *channel = table[usize::from(*channel)];
            }
        }
    }

    match options.format {
        EditFormat::Jpeg => {
            if color == ExtendedColorType::Rgba8 {
                pixels = pixels
                    .chunks_exact(4)
                    .flat_map(|pixel| {
                        let alpha = u16::from(pixel[3]);
                        [pixel[0], pixel[1], pixel[2]].map(|channel| {
                            ((u16::from(channel) * alpha + 255 * (255 - alpha) + 127) / 255) as u8
                        })
                    })
                    .collect();
            }
            JpegEncoder::new_with_quality(writer, options.quality).encode(
                &pixels,
                width,
                height,
                ExtendedColorType::Rgb8,
            )?;
        }
        EditFormat::Png => {
            let compression = match options.quality {
                1..=33 => CompressionType::Fast,
                34..=66 => CompressionType::Default,
                _ => CompressionType::Best,
            };
            PngEncoder::new_with_quality(writer, compression, PngFilter::Adaptive)
                .write_image(&pixels, width, height, color)?;
        }
        EditFormat::Webp => {
            WebPEncoder::new_lossless(writer).write_image(&pixels, width, height, color)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage, Rgba, RgbaImage};

    fn options() -> EditOptions {
        EditOptions {
            crop: Crop {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            },
            rotation: 0,
            flip_horizontal: false,
            width: None,
            height: None,
            format: EditFormat::Png,
            quality: 90,
            exposure: 0.0,
            warmth: 0.0,
            source: EditSource::Developed,
        }
    }

    #[test]
    fn crop_uses_the_rotated_and_flipped_coordinates() -> Result<()> {
        let input = RgbImage::from_fn(3, 2, |x, y| Rgb([(x + y * 3) as u8, 0, 0]));
        let edit = EditOptions {
            rotation: 1,
            flip_horizontal: true,
            crop: Crop {
                x: 0.5,
                y: 1.0 / 3.0,
                width: 0.5,
                height: 2.0 / 3.0,
            },
            ..options()
        };
        let result = edit_geometry(input.into(), edit)?.into_rgb8();
        assert_eq!(result.dimensions(), (1, 2));
        assert_eq!(result.as_raw(), &[4, 0, 0, 5, 0, 0]);
        Ok(())
    }

    #[test]
    fn resize_defaults_to_cropped_aspect_ratio_and_accepts_exact_dimensions() -> Result<()> {
        let input = DynamicImage::new_rgb8(8, 4);
        let mut edit = options();
        edit.crop.width = 0.5;
        edit.width = Some(5);
        let result = edit_geometry(input.clone(), edit)?;
        assert_eq!((result.width(), result.height()), (5, 5));
        edit.height = Some(2);
        let result = edit_geometry(input.clone(), edit)?;
        assert_eq!((result.width(), result.height()), (5, 2));
        edit.width = None;
        let result = edit_geometry(input, edit)?;
        assert_eq!((result.width(), result.height()), (2, 2));

        let wide = DynamicImage::new_rgb8(8_192, 1);
        let tall = EditOptions {
            width: Some(1),
            height: Some(8_192),
            ..options()
        };
        let result = edit_geometry(wide, tall)?;
        assert_eq!((result.width(), result.height()), (1, 8_192));
        Ok(())
    }

    #[test]
    fn rejects_invalid_crop_tone_and_dimensions() {
        let mut edit = options();
        edit.crop.x = 0.25;
        assert!(edit.validate().is_err());
        edit.crop.x = f64::NAN;
        assert!(edit.validate().is_err());
        let mut edit = options();
        edit.quality = 0;
        assert!(edit.validate().is_err());
        edit.quality = 100;
        edit.exposure = f32::INFINITY;
        assert!(edit.validate().is_err());
        let mut edit = options();
        edit.rotation = 4;
        assert!(edit.validate().is_err());
        edit.rotation = 0;
        edit.width = Some(0);
        assert!(edit.validate().is_err());
        edit.width = Some(8_001);
        edit.height = Some(8_000);
        assert!(edit.validate().is_err());
        edit.height = None;
        assert!(output_dimensions(1, 12, edit).is_err());
        assert!(edit_geometry(DynamicImage::new_rgb8(MAX_EDGE + 1, 1), options()).is_err());
        let edit = EditOptions {
            format: EditFormat::Webp,
            ..options()
        };
        assert!(output_dimensions(MAX_WEBP_EDGE + 1, 1, edit).is_err());
    }

    #[test]
    fn resize_ignores_color_in_fully_transparent_pixels() -> Result<()> {
        let input = RgbaImage::from_raw(2, 1, vec![255, 0, 0, 255, 0, 0, 255, 0]).unwrap();
        let edit = EditOptions {
            width: Some(1),
            ..options()
        };
        let image = edit_geometry(input.into(), edit)?.into_rgba8();
        let [red, green, blue, alpha] = image.get_pixel(0, 0).0;
        assert_eq!([red, green, blue], [255, 0, 0]);
        assert!(alpha.abs_diff(128) <= 1);
        Ok(())
    }

    #[test]
    fn export_preserves_source_alpha_and_existing_outputs() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let originals = temp.path().join("originals");
        fs::create_dir(&originals)?;
        let source = originals.join("photo.png");
        RgbaImage::from_pixel(8, 4, Rgba([64, 64, 64, 128])).save(&source)?;
        let original_bytes = fs::read(&source)?;
        let catalog = Catalog::open(&originals, false, &temp.path().join("data"))?;
        let library = catalog.library(1)?;
        let id = &library.photos[0].id;
        let target = fs::canonicalize(temp.path())?;
        let target = target.as_path();
        let edit = EditOptions {
            exposure: 1.0,
            warmth: 80.0,
            ..options()
        };
        let png = export_edited(&catalog, id, 0, target, edit)?;
        assert_eq!(png.path, target.join("photo.png.edited.png"));
        assert_eq!((png.width, png.height), (8, 4));
        let png_bytes = fs::read(&png.path)?;
        assert_eq!(png.bytes, png_bytes.len() as u64);
        let pixel = image::open(&png.path)?.into_rgba8().get_pixel(0, 0).0;
        assert!(pixel[0] > pixel[1] && pixel[1] > pixel[2] && pixel[2] > 64);
        assert_eq!(pixel[3], 128);

        let webp_edit = EditOptions {
            format: EditFormat::Webp,
            ..edit
        };
        let webp = export_edited(&catalog, id, 0, target, webp_edit)?;
        assert_eq!(webp.path, target.join("photo.png.edited.webp"));
        assert_eq!(
            image::open(&webp.path)?.into_rgba8().get_pixel(0, 0).0,
            pixel
        );

        let jpeg_edit = EditOptions {
            format: EditFormat::Jpeg,
            quality: 100,
            ..options()
        };
        let jpeg = export_edited(&catalog, id, 0, target, jpeg_edit)?;
        assert_eq!(jpeg.path, target.join("photo.png.edited.jpg"));
        let sample = image::open(&jpeg.path)?.into_rgb8().get_pixel(0, 0).0;
        assert!(sample.iter().all(|&channel| channel.abs_diff(159) <= 1));

        assert!(export_edited(&catalog, id, 0, target, options()).is_err());
        let camera_edit = EditOptions {
            source: EditSource::Camera,
            ..options()
        };
        assert!(export_edited(&catalog, id, 0, target, camera_edit).is_err());
        assert_eq!(fs::read(&png.path)?, png_bytes);
        assert_eq!(fs::read(&source)?, original_bytes);
        assert_eq!(fs::read_dir(target)?.count(), 5);
        Ok(())
    }
}
