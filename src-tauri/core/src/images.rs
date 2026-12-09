use std::{
    fs::{self, File},
    io::{self, BufReader, BufWriter, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};

use anyhow::{Context, Result, anyhow, ensure};
use image::{
    DynamicImage, ImageDecoder, ImageFormat, ImageReader, codecs::jpeg::JpegEncoder,
    metadata::Orientation,
};
use rawler::{
    decoders::{Decoder, RawDecodeParams},
    imgop::develop::RawDevelop,
    rawsource::RawSource,
};
use serde::Deserialize;
use tempfile::NamedTempFile;

use crate::catalog::{Catalog, FileKind};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImageSize {
    Thumbnail,
    Full,
    Camera,
}

#[derive(Deserialize)]
pub struct Adjustments {
    pub exposure: f32,
    pub warmth: f32,
    pub crop: f32,
}

pub struct ImageCache {
    directory: PathBuf,
    writes: [Mutex<()>; 32],
}

impl ImageCache {
    pub fn export_adjusted(
        &self,
        catalog: &Catalog,
        id: &str,
        file: usize,
        target: &Path,
        adjustment: Adjustments,
    ) -> Result<PathBuf> {
        ensure!(
            (-3.0..=3.0).contains(&adjustment.exposure)
                && (-100.0..=100.0).contains(&adjustment.warmth)
                && (0.0..=35.0).contains(&adjustment.crop),
            "Invalid preview adjustments"
        );
        let photo = catalog.photo(id)?;
        let selected = photo
            .files
            .get(file)
            .context("This photo variant is unavailable")?;
        let source = catalog.source(selected)?;
        let image = decode_photo(&source, selected.kind, ImageSize::Full)?;
        let mut pixels = if image.color().has_alpha() {
            let rgba = image.into_rgba8();
            image::RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
                let [r, g, b, alpha] = rgba.get_pixel(x, y).0;
                let alpha = u16::from(alpha);
                image::Rgb([r, g, b].map(|channel| {
                    ((u16::from(channel) * alpha + 255 * (255 - alpha) + 127) / 255) as u8
                }))
            })
        } else {
            image.into_rgb8()
        };
        let crop = adjustment.crop / 100.0;
        if crop > 0.0 {
            let (width, height) = pixels.dimensions();
            let x = (width as f32 * crop).floor() as u32;
            let y = (height as f32 * crop).floor() as u32;
            pixels =
                image::imageops::crop_imm(&pixels, x, y, width - x * 2, height - y * 2).to_image();
        }
        let exposure = 2.0_f32.powf(adjustment.exposure);
        let warmth = adjustment.warmth / 400.0;
        let lookup = [1.0 + warmth, 1.0, 1.0 - warmth].map(|factor| {
            std::array::from_fn::<_, 256, _>(|index| rgb_gain(index as u8, exposure * factor))
        });
        for pixel in pixels.pixels_mut() {
            for (channel, table) in pixel.0.iter_mut().zip(&lookup) {
                *channel = table[*channel as usize];
            }
        }

        let target = fs::canonicalize(target).context("Could not open the destination folder")?;
        ensure!(target.is_dir(), "Choose a destination folder");
        let output = target.join(format!("{}.adjusted.jpg", selected.name));
        let mut temp = NamedTempFile::new_in(&target)?;
        JpegEncoder::new_with_quality(temp.as_file_mut(), 95).encode_image(&pixels)?;
        temp.as_file().sync_all()?;
        temp.persist_noclobber(&output)
            .map_err(|error| error.error)
            .context(
                "Could not save the adjusted JPEG. Check for an existing file with the same name",
            )?;
        Ok(output)
    }

    pub fn histogram(
        &self,
        catalog: &Catalog,
        id: &str,
        file: usize,
        size: ImageSize,
    ) -> Result<[Vec<u32>; 4]> {
        let preview = self.get(catalog, id, file, size)?;
        let image = raster_image(&preview, ImageFormat::from_path(&preview)?)?;
        let sample = if image.width().max(image.height()) > 256 {
            image.thumbnail(256, 256)
        } else {
            image
        }
        .into_rgb8();
        let mut channels = std::array::from_fn(|_| vec![0; 64]);
        for pixel in sample.pixels() {
            let [r, g, b] = pixel.0;
            channels[0][usize::from(r >> 2)] += 1;
            channels[1][usize::from(g >> 2)] += 1;
            channels[2][usize::from(b >> 2)] += 1;
            let luma = (2126 * u32::from(r) + 7152 * u32::from(g) + 722 * u32::from(b)) / 10_000;
            channels[3][(luma >> 2) as usize] += 1;
        }
        Ok(channels)
    }

    pub fn new(directory: PathBuf) -> Result<Self> {
        fs::create_dir_all(&directory)?;
        Ok(Self {
            directory,
            writes: Default::default(),
        })
    }

    pub fn prune(&self) {
        let Ok(entries) = fs::read_dir(&self.directory) else {
            return;
        };
        let mut files: Vec<_> = entries
            .flatten()
            .filter_map(|entry| {
                if !matches!(
                    entry.path().extension()?.to_str()?,
                    "jpg" | "png" | "gif" | "webp"
                ) {
                    return None;
                }
                let metadata = entry.metadata().ok()?;
                Some((metadata.modified().ok()?, metadata.len(), entry.path()))
            })
            .collect();

        files.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        let cutoff = SystemTime::now() - Duration::from_secs(90 * 24 * 60 * 60);
        let mut kept = 0;
        for (modified, size, path) in files {
            if modified < cutoff || kept + size > 2 * 1024 * 1024 * 1024 {
                let _ = fs::remove_file(path);
            } else {
                kept += size;
            }
        }
    }

    pub fn get(
        &self,
        catalog: &Catalog,
        id: &str,
        file_index: usize,
        size: ImageSize,
    ) -> Result<PathBuf> {
        let photo = catalog.photo(id)?;
        let file = photo
            .files
            .get(file_index)
            .context("This photo variant is unavailable")?;
        let source = catalog.source(file)?;
        let metadata = fs::metadata(&source)?;
        let mut hash = blake3::Hasher::new();
        hash.update(source.as_os_str().as_encoded_bytes());
        hash.update(&metadata.len().to_le_bytes());
        hash.update(format!("{:?}", metadata.modified()?).as_bytes());
        hash.update(match size {
            ImageSize::Thumbnail => b"thumbnail",
            ImageSize::Full => b"full",
            ImageSize::Camera => b"camera-preview",
        });
        let hash = hash.finalize();
        let (extension, copy_original) = match (file.kind, size) {
            (FileKind::Jpeg, ImageSize::Full) => ("jpg", true),
            (FileKind::Png, ImageSize::Full) => ("png", true),
            (FileKind::Gif, ImageSize::Full) => ("gif", true),
            (FileKind::Webp, ImageSize::Full) => ("webp", true),
            (FileKind::Jpeg | FileKind::Raw, _) => ("jpg", false),
            _ => ("png", false),
        };
        let destination = self.directory.join(format!("{hash}.{extension}"));
        let bucket = hash.as_bytes()[0] as usize % self.writes.len();
        let _guard = self.writes[bucket]
            .lock()
            .map_err(|_| anyhow!("Image cache is unavailable"))?;
        if destination.is_file() {
            touch_cached_image(&destination);
            return Ok(destination);
        }
        let mut temp = NamedTempFile::new_in(&self.directory)?;
        {
            let mut writer = BufWriter::new(temp.as_file_mut());
            if copy_original {
                io::copy(&mut BufReader::new(File::open(&source)?), &mut writer)?;
            } else {
                let image = decode_photo(&source, file.kind, size)?;
                let (image, quality) = match size {
                    ImageSize::Thumbnail => (image.thumbnail(480, 360), 86),
                    ImageSize::Full | ImageSize::Camera => (image, 95),
                };
                if extension == "png" {
                    if image.color().has_alpha() {
                        DynamicImage::ImageRgba8(image.into_rgba8())
                            .write_to(&mut writer, ImageFormat::Png)?;
                    } else {
                        DynamicImage::ImageRgb8(image.into_rgb8())
                            .write_to(&mut writer, ImageFormat::Png)?;
                    }
                } else {
                    JpegEncoder::new_with_quality(&mut writer, quality)
                        .encode_image(&image.to_rgb8())?;
                }
            }
            writer.flush()?;
        }
        match temp.persist_noclobber(&destination) {
            Ok(_) => {}
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.error.into()),
        }
        Ok(destination)
    }
}

pub(crate) fn rgb_gain(value: u8, gain: f32) -> u8 {
    let value = f32::from(value) / 255.0;
    let linear = if value <= 0.04045 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).powf(2.4)
    };
    let adjusted = (linear * gain).clamp(0.0, 1.0);
    let srgb = if adjusted <= 0.0031308 {
        adjusted * 12.92
    } else {
        1.055 * adjusted.powf(1.0 / 2.4) - 0.055
    };
    (srgb * 255.0).round() as u8
}

fn touch_cached_image(path: &Path) {
    let updated = fs::metadata(path).and_then(|metadata| metadata.modified());
    if updated
        .and_then(|modified| modified.elapsed().map_err(io::Error::other))
        .is_ok_and(|age| age > Duration::from_secs(24 * 60 * 60))
        && let Ok(file) = fs::OpenOptions::new().write(true).open(path)
    {
        let _ = file.set_times(fs::FileTimes::new().set_modified(SystemTime::now()));
    }
}

pub(crate) fn decode_photo(path: &Path, kind: FileKind, size: ImageSize) -> Result<DynamicImage> {
    ensure!(
        !matches!(size, ImageSize::Camera) || kind == FileKind::Raw,
        "Camera previews are available only for RAW photos"
    );
    match kind.image_format() {
        Some(format) => raster_image(path, format),
        None => raw_image(path, size),
    }
}

fn raster_image(path: &Path, format: ImageFormat) -> Result<DynamicImage> {
    let reader = ImageReader::with_format(BufReader::new(File::open(path)?), format);
    let mut decoder = reader.into_decoder()?;
    let limits = image::Limits::default();
    ensure!(
        decoder.total_bytes() <= limits.max_alloc.unwrap_or(u64::MAX),
        "This image is too large to decode"
    );
    let orientation = decoder.orientation()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    Ok(image)
}

fn raw_image(path: &Path, size: ImageSize) -> Result<DynamicImage> {
    // Third-party decoders can panic on malformed camera data. Keep the rest of the library usable.
    std::panic::catch_unwind(|| -> Result<_> {
        let source = RawSource::new(path)?;
        let decoder = rawler::get_decoder(&source)?;
        let params = RawDecodeParams::default();
        let exif = exif_orientation(decoder.as_ref(), &source, &params);
        if matches!(size, ImageSize::Camera) {
            let mut image = decoder
                .full_image(&source, &params)
                .ok()
                .flatten()
                .or_else(|| decoder.preview_image(&source, &params).ok().flatten())
                .or_else(|| decoder.thumbnail_image(&source, &params).ok().flatten())
                .context("This RAW file has no readable camera preview")?;
            if let Some(orientation) = exif {
                image.apply_orientation(orientation);
            }
            return Ok(image);
        }
        if matches!(size, ImageSize::Thumbnail) {
            if let Some(embedded) = embedded_image(decoder.as_ref(), &source, &params, exif) {
                return Ok(embedded);
            }
        }
        let raw = decoder.raw_image(&source, &params, false)?;
        let mut image = RawDevelop::default()
            .develop_intermediate(&raw)?
            .to_dynamic_image()
            .context("Unsupported RAW pixel layout")?;
        if let Some(orientation) =
            exif.or_else(|| Orientation::from_exif(raw.orientation.to_u16() as u8))
        {
            image.apply_orientation(orientation);
        }
        Ok(image)
    })
    .map_err(|_| anyhow!("The RAW decoder could not read this photo"))?
}

/// Explorer uses the camera's embedded image to avoid full sensor development on folder browsing.
pub fn embedded_raw_thumbnail(bytes: Vec<u8>, edge: u32) -> Result<image::RgbaImage> {
    std::panic::catch_unwind(|| -> Result<_> {
        let source = RawSource::new_from_shared_vec(Arc::new(bytes));
        let decoder = rawler::get_decoder(&source)?;
        let params = RawDecodeParams::default();
        let exif = exif_orientation(decoder.as_ref(), &source, &params);
        let image = embedded_image(decoder.as_ref(), &source, &params, exif)
            .context("This RAW file has no readable embedded preview")?;
        let edge = edge.clamp(1, 1024);
        Ok(image.thumbnail(edge, edge).into_rgba8())
    })
    .map_err(|_| anyhow!("The RAW decoder could not read this thumbnail"))?
}

fn exif_orientation(
    decoder: &dyn Decoder,
    source: &RawSource,
    params: &RawDecodeParams,
) -> Option<Orientation> {
    decoder
        .raw_metadata(source, params)
        .ok()
        .and_then(|metadata| metadata.exif.orientation)
        .and_then(|value| u8::try_from(value).ok())
        .and_then(Orientation::from_exif)
}

fn embedded_image(
    decoder: &dyn Decoder,
    source: &RawSource,
    params: &RawDecodeParams,
    exif: Option<Orientation>,
) -> Option<DynamicImage> {
    let mut image = decoder
        .thumbnail_image(source, params)
        .ok()
        .flatten()
        .or_else(|| decoder.preview_image(source, params).ok().flatten())
        .or_else(|| decoder.full_image(source, params).ok().flatten())?;
    if let Some(orientation) = exif {
        image.apply_orientation(orientation);
    }
    Some(image)
}
