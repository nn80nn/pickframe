use std::{
    collections::HashMap,
    f64::consts::{FRAC_1_SQRT_2, PI},
    fs::{self, File, Metadata},
    io::BufReader,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, anyhow};
use chrono::{FixedOffset, NaiveDate, NaiveDateTime};
use exif::{In, Tag, Value};
use image::{
    DynamicImage,
    imageops::{FilterType, resize},
};
use rawler::{decoders::RawDecodeParams, rawsource::RawSource};
use serde::Serialize;

use crate::{
    Catalog, ImageCache, ImageSize,
    catalog::{FileKind, Photo},
};

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lens: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iso: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aperture: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shutter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focal_length: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taken_at: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoSignature {
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taken_at: Option<String>,
    pub timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera: Option<String>,
}

#[derive(Default)]
struct CaptureMetadata {
    fields: PhotoMetadata,
    timestamp: Option<i64>,
}

/// Read EXIF fields from the requested variant.
pub fn photo_metadata(catalog: &Catalog, id: &str, file: usize) -> Result<PhotoMetadata> {
    let file = catalog
        .photo(id)?
        .files
        .get(file)
        .context("This photo variant is unavailable")?;
    Ok(read_metadata(&catalog.source(file)?, file.kind)?.fields)
}

fn read_metadata(path: &Path, kind: FileKind) -> Result<CaptureMetadata> {
    match kind {
        FileKind::Raw => raw_metadata(path),
        FileKind::Jpeg | FileKind::Png | FileKind::Tiff | FileKind::Webp => raster_metadata(path),
        _ => Ok(CaptureMetadata::default()),
    }
}

fn raster_metadata(path: &Path) -> Result<CaptureMetadata> {
    let mut reader = BufReader::new(File::open(path)?);
    let exif = match exif::Reader::new()
        .continue_on_error(true)
        .read_from_container(&mut reader)
        .or_else(|error| error.distill_partial_result(|_| {}))
    {
        Ok(exif) => exif,
        Err(exif::Error::NotFound(_)) => return Ok(CaptureMetadata::default()),
        Err(error) => return Err(error.into()),
    };
    let value = |tag| exif.get_field(tag, In::PRIMARY).map(|field| &field.value);
    let string = |tag| match value(tag)? {
        Value::Ascii(values) => std::str::from_utf8(values.first()?).ok().and_then(clean),
        _ => None,
    };
    let number = |tag| match value(tag)? {
        Value::Rational(ratios) => ratios.first().map(|value| value.to_f64()),
        Value::SRational(ratios) => ratios.first().map(|value| value.to_f64()),
        _ => None,
    };
    let iso = [
        Tag::ISOSpeed,
        Tag::PhotographicSensitivity,
        Tag::RecommendedExposureIndex,
    ]
    .into_iter()
    .find_map(|tag| value(tag)?.get_uint(0).filter(|&iso| iso > 0));
    let date = [
        (Tag::DateTimeOriginal, Tag::OffsetTimeOriginal),
        (Tag::DateTimeDigitized, Tag::OffsetTimeDigitized),
        (Tag::DateTime, Tag::OffsetTime),
    ]
    .into_iter()
    .find_map(|(date, offset)| capture_date(string(date)?, string(offset)));

    Ok(with_date(
        PhotoMetadata {
            camera: make_and_model(string(Tag::Make), string(Tag::Model)),
            lens: make_and_model(string(Tag::LensMake), string(Tag::LensModel)),
            iso,
            aperture: number(Tag::FNumber)
                .and_then(positive)
                .or_else(|| positive(2_f64.powf(number(Tag::ApertureValue)? / 2.0))),
            shutter: number(Tag::ExposureTime)
                .and_then(shutter)
                .or_else(|| shutter(2_f64.powf(-number(Tag::ShutterSpeedValue)?))),
            focal_length: number(Tag::FocalLength).and_then(positive),
            taken_at: None,
        },
        date,
    ))
}

fn raw_metadata(path: &Path) -> Result<CaptureMetadata> {
    // A malformed RAW can panic inside the decoder.
    let metadata = std::panic::catch_unwind(|| -> Result<_> {
        let source = RawSource::new(path)?;
        let decoder = rawler::get_decoder(&source)?;
        Ok(decoder.raw_metadata(&source, &RawDecodeParams::default())?)
    })
    .map_err(|_| anyhow!("The RAW decoder could not read this photo's metadata"))??;
    let exif = metadata.exif;
    let date = [
        (exif.date_time_original, exif.offset_time_original),
        (exif.create_date, exif.offset_time_digitized),
        (exif.modify_date, exif.offset_time),
    ]
    .into_iter()
    .find_map(|(date, offset)| capture_date(date.as_deref()?, offset.as_deref()));

    Ok(with_date(
        PhotoMetadata {
            camera: make_and_model(clean(&metadata.make), clean(&metadata.model)),
            lens: make_and_model(
                exif.lens_make.as_deref().and_then(clean),
                exif.lens_model.as_deref().and_then(clean),
            ),
            iso: [
                exif.iso_speed,
                exif.iso_speed_ratings.map(u32::from),
                exif.recommended_exposure_index,
            ]
            .into_iter()
            .flatten()
            .find(|&iso| iso > 0),
            aperture: exif
                .fnumber
                .and_then(|value| positive(f64::from(value.n) / f64::from(value.d)))
                .or_else(|| {
                    let value = exif.aperture_value?;
                    positive(2_f64.powf(f64::from(value.n) / f64::from(value.d) / 2.0))
                }),
            shutter: exif
                .exposure_time
                .and_then(|value| shutter(f64::from(value.n) / f64::from(value.d)))
                .or_else(|| {
                    let value = exif.shutter_speed_value?;
                    shutter(2_f64.powf(-f64::from(value.n) / f64::from(value.d)))
                }),
            focal_length: exif
                .focal_length
                .and_then(|value| positive(f64::from(value.n) / f64::from(value.d))),
            taken_at: None,
        },
        date,
    ))
}

fn clean(value: &str) -> Option<&str> {
    let value = value.trim_matches(|c: char| c.is_whitespace() || c == '\0');
    (!value.is_empty()).then_some(value)
}

fn make_and_model(make: Option<&str>, model: Option<&str>) -> Option<String> {
    match (make, model) {
        (Some(make), Some(model))
            if !make
                .split_whitespace()
                .zip(model.split_whitespace())
                .next()
                .is_some_and(|(make, model)| make.eq_ignore_ascii_case(model)) =>
        {
            Some(format!("{make} {model}"))
        }
        (_, Some(model)) => Some(model.to_owned()),
        (Some(make), None) => Some(make.to_owned()),
        (None, None) => None,
    }
}

fn positive(value: f64) -> Option<f64> {
    (value.is_finite() && value > 0.0).then_some(value)
}

fn shutter(seconds: f64) -> Option<String> {
    let seconds = positive(seconds)?;
    let reciprocal = seconds.recip();
    if seconds < 1.0 && reciprocal.is_finite() && (reciprocal - reciprocal.round()).abs() < 0.01 {
        return Some(format!("1/{reciprocal:.0} s"));
    }
    let decimal = format!("{seconds:.6}");
    Some(format!(
        "{} s",
        decimal.trim_end_matches('0').trim_end_matches('.')
    ))
}

fn capture_date(value: &str, offset: Option<&str>) -> Option<(String, i64)> {
    let value = clean(value)?;
    let (date, display) = match value.len() {
        19 => {
            let date = [
                "%Y:%m:%d %H:%M:%S",
                "%Y-%m-%dT%H:%M:%S",
                "%Y-%m-%d %H:%M:%S",
            ]
            .into_iter()
            .find_map(|format| NaiveDateTime::parse_from_str(value, format).ok())?;
            (date, date.format("%Y-%m-%dT%H:%M:%S").to_string())
        }
        10 => {
            let date = ["%Y-%m-%d", "%Y:%m:%d"]
                .into_iter()
                .find_map(|format| NaiveDate::parse_from_str(value, format).ok())?;
            (
                date.and_hms_opt(0, 0, 0)?,
                date.format("%Y-%m-%d").to_string(),
            )
        }
        _ => return None,
    };
    let offset = offset
        .and_then(clean)
        .and_then(|value| value.parse::<FixedOffset>().ok())
        .map_or(0, |value| i64::from(value.local_minus_utc()));
    Some((display, date.and_utc().timestamp() - offset))
}

fn with_date(mut fields: PhotoMetadata, date: Option<(String, i64)>) -> CaptureMetadata {
    let timestamp = date.map(|(display, timestamp)| {
        fields.taken_at = Some(display);
        timestamp
    });
    CaptureMetadata { fields, timestamp }
}

#[derive(PartialEq, Eq)]
struct Source {
    path: PathBuf,
    size: u64,
    modified: SystemTime,
    changed: Option<SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64),
}

impl Source {
    fn new(path: PathBuf) -> Result<Self> {
        let metadata = fs::metadata(&path)?;
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            path,
            size: metadata.len(),
            modified: metadata.modified()?,
            changed: change_time(&metadata),
            #[cfg(unix)]
            identity: (metadata.dev(), metadata.ino()),
        })
    }
}

#[cfg(unix)]
fn change_time(metadata: &Metadata) -> Option<SystemTime> {
    use std::{os::unix::fs::MetadataExt, time::Duration};

    let seconds = metadata.ctime();
    let nanos = u32::try_from(metadata.ctime_nsec()).ok()?;
    let time = if seconds < 0 {
        UNIX_EPOCH.checked_sub(Duration::from_secs(seconds.unsigned_abs()))?
    } else {
        UNIX_EPOCH.checked_add(Duration::from_secs(seconds as u64))?
    };
    time.checked_add(Duration::from_nanos(u64::from(nanos)))
}

#[cfg(not(unix))]
fn change_time(metadata: &Metadata) -> Option<SystemTime> {
    metadata.created().ok()
}

struct CachedSignature {
    sources: Vec<Option<Source>>,
    signature: PhotoSignature,
}

const SIGNATURE_CACHE_LIMIT: usize = 16_384;
static SIGNATURES: LazyLock<Mutex<HashMap<(PathBuf, String), CachedSignature>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn sources(catalog: &Catalog, photo: &Photo) -> Vec<Option<Source>> {
    photo
        .files
        .iter()
        .map(|file| Source::new(catalog.source(file).ok()?).ok())
        .collect()
}

/// Analyze the first readable preview in catalog order, preferring JPEG variants.
pub fn photo_signature(cache: &ImageCache, catalog: &Catalog, id: &str) -> Result<PhotoSignature> {
    let photo = catalog.photo(id)?;
    let key = (catalog.root.clone(), id.to_owned());
    for _ in 0..2 {
        let snapshot = sources(catalog, photo);
        if let Ok(signatures) = SIGNATURES.lock()
            && let Some(entry) = signatures.get(&key)
            && entry.sources == snapshot
        {
            return Ok(entry.signature.clone());
        }

        let signature = compute_signature(cache, catalog, photo, &snapshot);
        if sources(catalog, photo) != snapshot {
            continue;
        }
        let signature = signature?;
        if let Ok(mut signatures) = SIGNATURES.lock() {
            if signatures.len() >= SIGNATURE_CACHE_LIMIT
                && let Some(old_key) = signatures.keys().next().cloned()
            {
                signatures.remove(&old_key);
            }
            signatures.insert(
                key,
                CachedSignature {
                    sources: snapshot,
                    signature: signature.clone(),
                },
            );
        }
        return Ok(signature);
    }
    Err(anyhow!(
        "The source files changed while the photo was being analyzed"
    ))
}

fn compute_signature(
    cache: &ImageCache,
    catalog: &Catalog,
    photo: &Photo,
    sources: &[Option<Source>],
) -> Result<PhotoSignature> {
    let (index, source, image) = sources
        .iter()
        .enumerate()
        .filter_map(|(index, source)| Some((index, source.as_ref()?)))
        .find_map(|(index, source)| {
            let image = signature_image(cache, catalog, &photo.id, index, source).ok()?;
            Some((index, source, image))
        })
        .context("None of this photo's variants could be analyzed")?;
    let mut metadata = read_metadata(&source.path, photo.files[index].kind).unwrap_or_default();
    for (other_index, other) in sources.iter().enumerate() {
        if metadata.timestamp.is_some() && metadata.fields.camera.is_some() {
            break;
        }
        if other_index == index {
            continue;
        }
        if let Some(other) = other
            && let Ok(fallback) = read_metadata(&other.path, photo.files[other_index].kind)
        {
            if metadata.timestamp.is_none() {
                metadata.timestamp = fallback.timestamp;
                metadata.fields.taken_at = fallback.fields.taken_at;
            }
            if metadata.fields.camera.is_none() {
                metadata.fields.camera = fallback.fields.camera;
            }
        }
    }

    Ok(PhotoSignature {
        hash: format!("{:016x}", perceptual_hash(&image)),
        taken_at: metadata.fields.taken_at,
        timestamp: metadata
            .timestamp
            .unwrap_or_else(|| epoch_seconds(source.modified)),
        camera: metadata.fields.camera,
    })
}

fn signature_image(
    cache: &ImageCache,
    catalog: &Catalog,
    id: &str,
    index: usize,
    source: &Source,
) -> Result<DynamicImage> {
    let thumbnail = cache.get(catalog, id, index, ImageSize::Thumbnail)?;
    if source.changed.is_none_or(|changed| {
        fs::metadata(&thumbnail)
            .and_then(|file| file.modified())
            .is_ok_and(|modified| modified >= changed)
    }) && let Ok(image) = image::open(&thumbnail)
    {
        return Ok(image);
    }
    // A replacement may preserve both size and mtime, which are the thumbnail cache keys.
    // Generate a fresh thumbnail without changing an entry the viewer may be using.
    let temporary = tempfile::tempdir()?;
    let fresh = ImageCache::new(temporary.path().to_owned())?;
    Ok(image::open(fresh.get(
        catalog,
        id,
        index,
        ImageSize::Thumbnail,
    )?)?)
}

fn epoch_seconds(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs() as i64,
        Err(error) => {
            let duration = error.duration();
            -(duration.as_secs() as i64) - i64::from(duration.subsec_nanos() > 0)
        }
    }
}

const DCT_SIZE: usize = 32;
const HASH_EDGE: usize = 8;
const HASH_BITS: usize = HASH_EDGE * HASH_EDGE;

static DCT_BASIS: LazyLock<[[f64; DCT_SIZE]; HASH_EDGE]> = LazyLock::new(|| {
    std::array::from_fn(|frequency| {
        std::array::from_fn(|position| {
            let cosine = (PI * (position as f64 + 0.5) * frequency as f64 / DCT_SIZE as f64).cos();
            if frequency == 0 {
                cosine * FRAC_1_SQRT_2
            } else {
                cosine
            }
        })
    })
});

fn perceptual_hash(image: &DynamicImage) -> u64 {
    let pixels = resize(
        &image.to_luma8(),
        DCT_SIZE as u32,
        DCT_SIZE as u32,
        FilterType::Lanczos3,
    );
    let mut rows = [[0.0; HASH_EDGE]; DCT_SIZE];
    for (row, pixels) in rows.iter_mut().zip(pixels.as_raw().chunks_exact(DCT_SIZE)) {
        for (result, basis) in row.iter_mut().zip(DCT_BASIS.iter()) {
            *result = pixels
                .iter()
                .zip(basis)
                .map(|(&pixel, basis)| f64::from(pixel) * basis)
                .sum();
        }
    }
    let coefficients: [f64; HASH_BITS] = std::array::from_fn(|index| {
        let column = index % HASH_EDGE;
        rows.iter()
            .zip(&DCT_BASIS[index / HASH_EDGE])
            .map(|(row, basis)| row[column] * basis)
            .sum()
    });
    // The DC coefficient measures overall brightness and would skew the median threshold.
    let mut ac = coefficients;
    let median = *ac[1..]
        .select_nth_unstable_by((HASH_BITS - 1) / 2, f64::total_cmp)
        .1;
    coefficients.into_iter().fold(0, |hash, coefficient| {
        (hash << 1) | u64::from(coefficient - median > 1e-8)
    })
}

#[cfg(test)]
mod tests {
    use std::{io::Cursor, time::Duration};

    use exif::{Field, Rational, experimental::Writer};
    use image::{GrayImage, Luma, codecs::jpeg::JpegEncoder};

    use super::*;

    fn pattern(vertical: bool, brightness: u8) -> DynamicImage {
        DynamicImage::ImageLuma8(GrayImage::from_fn(64, 64, |x, y| {
            let stripe = if vertical { x / 11 } else { y / 11 };
            Luma([brightness + 120 * ((stripe % 2) as u8)])
        }))
    }

    fn jpeg(image: &DynamicImage) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut bytes, 90).encode_image(image)?;
        Ok(bytes)
    }

    fn exif_jpeg(image: &DynamicImage) -> Result<Vec<u8>> {
        let tags = [
            (Tag::Make, Value::Ascii(vec![b"Canon".to_vec()])),
            (Tag::Model, Value::Ascii(vec![b"Canon EOS R6".to_vec()])),
            (
                Tag::LensModel,
                Value::Ascii(vec![b"RF50mm F1.8 STM".to_vec()]),
            ),
            (Tag::PhotographicSensitivity, Value::Short(vec![800])),
            (
                Tag::FNumber,
                Value::Rational(vec![Rational { num: 28, denom: 10 }]),
            ),
            (
                Tag::ExposureTime,
                Value::Rational(vec![Rational { num: 1, denom: 250 }]),
            ),
            (
                Tag::FocalLength,
                Value::Rational(vec![Rational { num: 50, denom: 1 }]),
            ),
            (
                Tag::DateTimeOriginal,
                Value::Ascii(vec![b"2024:02:29 12:34:56".to_vec()]),
            ),
            (
                Tag::OffsetTimeOriginal,
                Value::Ascii(vec![b"+02:00".to_vec()]),
            ),
        ];
        let fields = tags.map(|(tag, value)| Field {
            tag,
            ifd_num: In::PRIMARY,
            value,
        });
        let mut writer = Writer::new();
        for field in &fields {
            writer.push_field(field);
        }
        let mut tiff = Cursor::new(Vec::new());
        writer.write(&mut tiff, true)?;
        let tiff = tiff.into_inner();
        let jpeg = jpeg(image)?;
        let mut image = Vec::new();
        image.extend_from_slice(&jpeg[..2]);
        image.extend_from_slice(&[0xff, 0xe1]);
        image.extend_from_slice(&u16::try_from(tiff.len() + 8)?.to_be_bytes());
        image.extend_from_slice(b"Exif\0\0");
        image.extend_from_slice(&tiff);
        image.extend_from_slice(&jpeg[2..]);
        Ok(image)
    }

    #[test]
    fn reads_jpeg_exif_and_uses_the_capture_offset_in_the_signature() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let source = temp.path().join("frame.jpg");
        fs::write(&source, exif_jpeg(&pattern(true, 50))?)?;
        let (catalog, opened) = Catalog::open_file(&source, &temp.path().join("data"))?;
        let cache = ImageCache::new(temp.path().join("cache"))?;

        let metadata = photo_metadata(&catalog, &opened.id, opened.file)?;
        assert_eq!(metadata.camera.as_deref(), Some("Canon EOS R6"));
        assert_eq!(metadata.lens.as_deref(), Some("RF50mm F1.8 STM"));
        assert_eq!(metadata.iso, Some(800));
        assert_eq!(metadata.aperture, Some(2.8));
        assert_eq!(metadata.shutter.as_deref(), Some("1/250 s"));
        assert_eq!(metadata.focal_length, Some(50.0));
        assert_eq!(metadata.taken_at.as_deref(), Some("2024-02-29T12:34:56"));

        let signature = photo_signature(&cache, &catalog, &opened.id)?;
        assert_eq!(signature.camera, metadata.camera);
        assert_eq!(signature.taken_at, metadata.taken_at);
        assert_eq!(signature.timestamp, 1_709_202_896);
        assert_eq!(signature.hash.len(), 16);
        assert!(u64::from_str_radix(&signature.hash, 16).is_ok());
        Ok(())
    }

    #[test]
    fn uses_a_healthy_variant_and_refreshes_the_signature_after_a_rewrite() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let preferred = temp.path().join("frame.JPG");
        let alternative = temp.path().join("frame.jpeg");
        fs::write(&preferred, b"broken JPEG")?;
        let mut first = jpeg(&pattern(true, 50))?;
        let mut second = jpeg(&pattern(false, 50))?;
        let common_size = first.len().max(second.len());
        first.resize(common_size, 0);
        second.resize(common_size, 0);
        fs::write(&alternative, first)?;
        let modified = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        File::options()
            .write(true)
            .open(&alternative)?
            .set_modified(modified)?;
        let (catalog, opened) = Catalog::open_file(&preferred, &temp.path().join("data"))?;
        assert_eq!(opened.file, 0);
        let cache = ImageCache::new(temp.path().join("cache"))?;

        let original = photo_signature(&cache, &catalog, &opened.id)?;
        assert_eq!(original.taken_at, None);
        assert_eq!(original.timestamp, 1_700_000_000);
        assert_eq!(
            original.hash,
            photo_signature(&cache, &catalog, &opened.id)?.hash
        );

        fs::write(&alternative, second)?;
        // On Unix, ctime detects rewrites even when the file size and mtime stay fixed.
        let rewritten = if cfg!(unix) {
            modified
        } else {
            modified + Duration::from_secs(1)
        };
        File::options()
            .write(true)
            .open(&alternative)?
            .set_modified(rewritten)?;
        let updated = photo_signature(&cache, &catalog, &opened.id)?;
        assert_ne!(original.hash, updated.hash);
        assert_eq!(updated.timestamp, epoch_seconds(rewritten));
        Ok(())
    }

    #[test]
    fn hash_stays_close_under_brightness_changes_and_separates_patterns() {
        let baseline = perceptual_hash(&pattern(true, 25));
        let brighter = perceptual_hash(&pattern(true, 85));
        let texture = DynamicImage::ImageLuma8(GrayImage::from_fn(64, 64, |x, y| {
            Luma([((x * y * 31 + x * 7 + y * 23) % 211) as u8])
        }));
        assert!((baseline ^ brighter).count_ones() <= 2);
        assert!((baseline ^ perceptual_hash(&texture)).count_ones() >= 12);
    }

    #[test]
    fn accepts_date_only_and_rejects_an_invalid_capture_date() {
        let (display, timestamp) = capture_date("2024:02:29", None).unwrap();
        assert_eq!(display, "2024-02-29");
        assert_eq!(timestamp, 1_709_164_800);
        assert!(capture_date("2023:02:29 00:00:00", None).is_none());
    }

    #[test]
    #[ignore = "requires a directory of real RAW samples set in PICKFRAME_RAW_SAMPLES"]
    fn reads_metadata_and_signatures_from_real_raw_samples() -> Result<()> {
        let samples = std::env::var("PICKFRAME_RAW_SAMPLES")?;
        let temp = tempfile::tempdir()?;
        let catalog = Catalog::open(Path::new(&samples), false, &temp.path().join("data"))?;
        let cache = ImageCache::new(temp.path().join("cache"))?;
        let mut analyzed = 0;
        for photo in catalog.library(1)?.photos {
            let Some(index) = photo
                .files
                .iter()
                .position(|file| file.kind == FileKind::Raw)
            else {
                continue;
            };
            let metadata = photo_metadata(&catalog, &photo.id, index)?;
            assert!(metadata.camera.is_some(), "{}", photo.name);
            let signature = photo_signature(&cache, &catalog, &photo.id)?;
            assert_eq!(signature.hash.len(), 16);
            analyzed += 1;
        }
        assert!(analyzed > 0, "Provide at least one supported RAW sample");
        Ok(())
    }
}
