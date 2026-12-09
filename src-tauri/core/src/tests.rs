use std::{fs, path::Path, time::Instant};

use anyhow::{Context, Result};
use image::{DynamicImage, ImageBuffer, Rgb};
use tempfile::tempdir;

use crate::{
    Adjustments, Catalog, FileChoice, ImageCache, ImageSize, MarkPatch, TransferMode,
    catalog::{Color, Flag},
    embedded_raw_thumbnail,
};

#[test]
fn pairing_and_culling_survive_reopening_the_folder() -> Result<()> {
    let temp = tempdir()?;
    let folder = temp.path().join("photos");
    let data = temp.path().join("data");
    fs::create_dir_all(folder.join("second"))?;
    fs::write(folder.join("IMG_001.JPG"), b"jpeg")?;
    fs::write(folder.join("IMG_001.CR3"), b"raw")?;
    fs::write(folder.join("second/IMG_001.NEF"), b"other raw")?;
    fs::write(folder.join("notes.txt"), b"ignore this")?;

    let catalog = Catalog::open(&folder, true, &data)?;
    let library = catalog.library(1)?;
    assert_eq!(library.photos.len(), 2);
    let primary = &library.photos[0];
    assert_eq!(primary.files.len(), 2);
    assert_eq!(primary.files[0].name, "IMG_001.JPG");
    assert_eq!(primary.files[1].name, "IMG_001.CR3");
    assert_eq!(library.photos[1].files.len(), 1);
    assert_ne!(primary.id, library.photos[1].id);
    catalog.mark(
        &primary.id,
        MarkPatch {
            rating: Some(5),
            flag: None,
            color: None,
        },
    )?;
    catalog.mark(
        &primary.id,
        MarkPatch {
            rating: None,
            flag: Some(Flag::Pick),
            color: Some(Color::Blue),
        },
    )?;
    catalog.remember(&primary.id)?;
    drop(catalog);

    let reopened = Catalog::open(&folder, false, &data)?.library(2)?;
    assert_eq!(reopened.photos.len(), 1);
    assert_eq!(reopened.last_viewed.as_deref(), Some(primary.id.as_str()));
    assert_eq!(reopened.photos[0].marks.rating, 5);
    assert!(matches!(reopened.photos[0].marks.flag, Flag::Pick));
    assert!(matches!(reopened.photos[0].marks.color, Color::Blue));
    Ok(())
}

#[test]
fn large_folder_indexes_pairs_without_opening_image_data() -> Result<()> {
    let temp = tempdir()?;
    let folder = temp.path().join("photos");
    fs::create_dir(&folder)?;
    for directory in 0..10 {
        let subfolder = folder.join(format!("Shoot-{directory}"));
        fs::create_dir(&subfolder)?;
        for index in 0..200 {
            fs::write(subfolder.join(format!("IMG_{index:04}.JPG")), [])?;
            fs::write(subfolder.join(format!("IMG_{index:04}.CR3")), [])?;
        }
    }

    let started = Instant::now();
    let catalog = Catalog::open(&folder, true, &temp.path().join("data"))?;
    let library = catalog.library(1)?;
    assert_eq!(library.photos.len(), 2_000);
    assert!(library.photos.iter().all(|photo| photo.files.len() == 2));
    println!(
        "Indexed 2,000 pairs in {} ms",
        started.elapsed().as_millis()
    );
    Ok(())
}

#[test]
fn opening_a_file_selects_its_exact_variant_and_shallow_folder() -> Result<()> {
    let temp = tempdir()?;
    let folder = temp.path().join("photo folder");
    fs::create_dir_all(folder.join("nested"))?;
    fs::write(folder.join("кадр.JPG"), [])?;
    let raw = folder.join("кадр.CR3");
    fs::write(&raw, [])?;
    fs::write(folder.join("nested/other.jpg"), [])?;
    let unsupported = folder.join("notes.txt");
    fs::write(&unsupported, [])?;
    let data = temp.path().join("data");

    let (catalog, opened) = Catalog::open_file(&raw, &data)?;
    let library = catalog.library(1)?;
    assert!(!library.recursive);
    assert_eq!(library.photos.len(), 1);
    assert_eq!(library.photos[0].id, opened.id);
    assert_eq!(library.photos[0].files[opened.file].name, "кадр.CR3");
    let (_, jpeg) = Catalog::open_file(&folder.join("кадр.JPG"), &data)?;
    assert_eq!(jpeg.id, opened.id);
    assert_ne!(jpeg.file, opened.file);
    assert!(Catalog::open_file(&unsupported, &data).is_err());
    Ok(())
}

#[test]
fn transfer_preserves_pairs_and_never_replaces_existing_files() -> Result<()> {
    let temp = tempdir()?;
    let source = temp.path().join("source");
    let destination = temp.path().join("destination");
    let data = temp.path().join("data");
    fs::create_dir_all(source.join("sub"))?;
    fs::create_dir_all(destination.join("sub"))?;
    fs::write(source.join("sub/shot.jpg"), b"jpeg bytes")?;
    fs::write(source.join("sub/shot.raw"), b"raw bytes")?;

    let catalog = Catalog::open(&source, true, &data)?;
    let ids = [catalog.library(1)?.photos[0].id.clone()];
    fs::write(destination.join("sub/shot.raw"), b"existing")?;
    let blocked = catalog.transfer(&ids, &destination, FileChoice::Both, TransferMode::Move)?;
    assert_eq!(
        (blocked.moved, blocked.copied, blocked.errors.len()),
        (0, 0, 1)
    );
    assert!(!destination.join("sub/shot.jpg").exists());
    assert_eq!(fs::read(destination.join("sub/shot.raw"))?, b"existing");
    assert!(source.join("sub/shot.jpg").is_file());
    assert!(source.join("sub/shot.raw").is_file());

    let copied = catalog.transfer(&ids, &destination, FileChoice::Jpeg, TransferMode::Copy)?;
    assert_eq!(
        (copied.moved, copied.copied, copied.errors.len()),
        (0, 1, 0)
    );
    assert_eq!(fs::read(destination.join("sub/shot.jpg"))?, b"jpeg bytes");
    assert!(source.join("sub/shot.jpg").is_file());
    fs::remove_file(destination.join("sub/shot.jpg"))?;
    fs::remove_file(destination.join("sub/shot.raw"))?;

    let moved = catalog.transfer(&ids, &destination, FileChoice::Both, TransferMode::Move)?;
    assert_eq!((moved.moved, moved.copied, moved.errors.len()), (2, 0, 0));
    assert!(!source.join("sub/shot.jpg").exists());
    assert!(!source.join("sub/shot.raw").exists());
    assert_eq!(fs::read(destination.join("sub/shot.jpg"))?, b"jpeg bytes");
    assert_eq!(fs::read(destination.join("sub/shot.raw"))?, b"raw bytes");
    Ok(())
}

#[test]
fn cached_jpeg_keeps_the_original_and_invalidates_on_change() -> Result<()> {
    let temp = tempdir()?;
    let folder = temp.path().join("photos");
    fs::create_dir(&folder)?;
    let original = folder.join("frame.jpg");
    let make_jpeg = |path: &Path, width, height| {
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(width, height, Rgb([120, 80, 40])))
            .save(path)
    };
    make_jpeg(&original, 800, 400)?;
    let catalog = Catalog::open(&folder, false, &temp.path().join("data"))?;
    let id = catalog.library(1)?.photos[0].id.clone();
    let cache = ImageCache::new(temp.path().join("images"))?;
    let thumbnail = cache.get(&catalog, &id, 0, ImageSize::Thumbnail)?;
    assert!(cache.get(&catalog, &id, 0, ImageSize::Camera).is_err());
    let full = cache.get(&catalog, &id, 0, ImageSize::Full)?;
    assert_eq!(image::image_dimensions(&thumbnail)?, (480, 240));
    assert_eq!(fs::read(full)?, fs::read(&original)?);
    assert_eq!(
        thumbnail,
        cache.get(&catalog, &id, 0, ImageSize::Thumbnail)?
    );

    make_jpeg(&original, 900, 600)?;
    let updated = cache.get(&catalog, &id, 0, ImageSize::Thumbnail)?;
    assert_ne!(thumbnail, updated);
    assert_eq!(image::image_dimensions(updated)?, (480, 320));
    assert_eq!(image::image_dimensions(&original)?, (900, 600));
    let bytes = fs::read(&original)?;
    // APP1 with a little-endian EXIF IFD and Orientation=6 (90° clockwise).
    let orientation = b"\xff\xe1\x00\x22Exif\x00\x00II\x2a\x00\x08\x00\x00\x00\x01\x00\x12\x01\x03\x00\x01\x00\x00\x00\x06\x00\x00\x00\x00\x00\x00\x00";
    fs::write(
        &original,
        [&bytes[..2], &orientation[..], &bytes[2..]].concat(),
    )?;
    let portrait = cache.get(&catalog, &id, 0, ImageSize::Thumbnail)?;
    assert_eq!(image::image_dimensions(portrait)?, (240, 360));
    Ok(())
}

#[test]
#[ignore = "requires a directory of real RAW samples set in PICKFRAME_RAW_SAMPLES"]
fn renders_full_raw_samples() -> Result<()> {
    let temp = tempdir()?;
    let samples = std::env::var("PICKFRAME_RAW_SAMPLES")?;
    let catalog = Catalog::open(Path::new(&samples), false, &temp.path().join("data"))?;
    let cache = ImageCache::new(temp.path().join("images"))?;
    let library = catalog.library(1)?;
    let mut rendered = 0;
    let mut camera_previews = 0;
    for photo in library.photos {
        for (index, file) in photo.files.iter().enumerate() {
            if file.kind != crate::catalog::FileKind::Raw {
                continue;
            }
            let thumbnail = cache
                .get(&catalog, &photo.id, index, ImageSize::Thumbnail)
                .with_context(|| format!("Rendering thumbnail for {}", file.name))?;
            let full = cache
                .get(&catalog, &photo.id, index, ImageSize::Full)
                .with_context(|| format!("Rendering full preview for {}", file.name))?;
            let dimensions = image::image_dimensions(&full)?;
            if let Ok(camera) = cache.get(&catalog, &photo.id, index, ImageSize::Camera) {
                assert_ne!(camera, full);
                let (width, height) = image::image_dimensions(camera)?;
                assert!(width > 0 && height > 0);
                camera_previews += 1;
            }
            let thumbnail_dimensions = image::image_dimensions(thumbnail)?;
            assert!(
                dimensions.0 >= thumbnail_dimensions.0 && dimensions.1 >= thumbnail_dimensions.1
            );
            println!("{}: {}×{}", file.name, dimensions.0, dimensions.1);
            rendered += 1;
        }
    }
    assert!(rendered > 0, "Provide at least one supported RAW sample");
    assert!(camera_previews > 0, "Provide a RAW with a camera preview");
    Ok(())
}

#[test]
#[ignore = "requires RAW samples with embedded previews set in PICKFRAME_RAW_SAMPLES"]
fn renders_embedded_raw_thumbnails() -> Result<()> {
    let samples = std::env::var("PICKFRAME_RAW_SAMPLES")?;
    let mut rendered = 0;
    for entry in fs::read_dir(samples)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        if let Ok(image) = embedded_raw_thumbnail(fs::read(entry.path())?, 256) {
            let (width, height) = image.dimensions();
            assert!((1..=256).contains(&width) && (1..=256).contains(&height));
            println!("{}: {width}×{height}", entry.file_name().to_string_lossy());
            rendered += 1;
        }
    }
    assert!(
        rendered > 0,
        "Provide at least one RAW with an embedded preview"
    );
    Ok(())
}

#[test]
fn histogram_and_adjusted_export_preserve_the_original() -> Result<()> {
    let temp = tempdir()?;
    let folder = temp.path().join("photos");
    fs::create_dir(&folder)?;
    let original = folder.join("frame.jpg");
    DynamicImage::ImageRgb8(ImageBuffer::from_pixel(100, 80, Rgb([120, 80, 40])))
        .save(&original)?;
    let original_bytes = fs::read(&original)?;
    let catalog = Catalog::open(&folder, false, &temp.path().join("data"))?;
    let id = catalog.library(1)?.photos[0].id.clone();
    let cache = ImageCache::new(temp.path().join("images"))?;
    let histogram = cache.histogram(&catalog, &id, 0, ImageSize::Full)?;
    assert!(
        histogram
            .iter()
            .all(|channel| channel.len() == 64 && channel.iter().sum::<u32>() == 8000)
    );
    let red = image::open(&original)?.into_rgb8().get_pixel(10, 10).0[0];
    assert_eq!(histogram[0][usize::from(red >> 2)], 8000);
    let adjustments = || Adjustments {
        exposure: 1.0,
        warmth: 0.0,
        crop: 10.0,
    };
    let output = cache.export_adjusted(&catalog, &id, 0, temp.path(), adjustments())?;
    let result = image::open(&output)?.into_rgb8();
    assert_eq!(result.dimensions(), (80, 64));
    assert!(result.get_pixel(10, 10).0[0] > red);
    assert!(
        cache
            .export_adjusted(&catalog, &id, 0, temp.path(), adjustments())
            .is_err()
    );
    assert_eq!(fs::read(&original)?, original_bytes);
    Ok(())
}

#[test]
#[ignore = "requires actual RAW samples set in PICKFRAME_RAW_SAMPLES"]
fn indexes_two_thousand_pairs_of_valid_photo_files() -> Result<()> {
    let temp = tempdir()?;
    let samples = std::env::var("PICKFRAME_RAW_SAMPLES")?;
    let mut raws = Vec::new();
    for entry in fs::read_dir(samples)? {
        let path = entry?.path();
        if path.is_file()
            && path.extension().is_some_and(|ext| {
                [
                    "arw", "cr2", "cr3", "dng", "nef", "orf", "pef", "raf", "rw2",
                ]
                .iter()
                .any(|format| ext.eq_ignore_ascii_case(format))
            })
        {
            let copy = temp.path().join(path.file_name().unwrap());
            fs::copy(path, &copy)?;
            raws.push(copy);
        }
    }
    assert!(!raws.is_empty());
    let jpeg = temp.path().join("sample.jpg");
    DynamicImage::ImageRgb8(ImageBuffer::from_fn(1600, 1000, |x, y| {
        Rgb([x as u8, y as u8, (x ^ y) as u8])
    }))
    .save(&jpeg)?;
    let folder = temp.path().join("photos");
    fs::create_dir(&folder)?;
    for index in 0..2000 {
        let raw = &raws[index % raws.len()];
        let base = folder.join(format!("frame-{index:04}"));
        fs::hard_link(&jpeg, base.with_extension("jpg"))?;
        fs::hard_link(raw, base.with_extension(raw.extension().unwrap()))?;
    }
    let data = temp.path().join("data");
    let start = Instant::now();
    let catalog = Catalog::open(&folder, false, &data)?;
    let library = catalog.library(1)?;
    println!(
        "Indexed {} pairs with valid image data in {:?}",
        library.photos.len(),
        start.elapsed()
    );
    assert_eq!(library.photos.len(), 2000);
    assert!(library.photos.iter().all(|photo| photo.files.len() == 2));
    let cache = ImageCache::new(temp.path().join("images"))?;
    let photos = &library.photos[..24];
    let start = Instant::now();
    for photo in photos {
        cache.get(&catalog, &photo.id, 0, ImageSize::Thumbnail)?;
    }
    println!(
        "Generated {} JPEG thumbnails in {:?}",
        photos.len(),
        start.elapsed()
    );
    let start = Instant::now();
    for photo in photos {
        cache.get(&catalog, &photo.id, 0, ImageSize::Thumbnail)?;
    }
    println!(
        "Re-read {} cached thumbnails in {:?}",
        photos.len(),
        start.elapsed()
    );
    Ok(())
}

#[test]
fn raster_formats_open_preview_and_export_separately_from_raw_pairs() -> Result<()> {
    use image::{ImageFormat, Rgba};
    let temp = tempdir()?;
    let folder = temp.path().join("photos");
    let output = temp.path().join("export");
    fs::create_dir(&folder)?;
    fs::create_dir(&output)?;
    let data = temp.path().join("data");
    let cache = ImageCache::new(temp.path().join("cache"))?;

    let rgb = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(32, 24, Rgb([120, 80, 40])));
    let rgba = DynamicImage::ImageRgba8(ImageBuffer::from_pixel(32, 24, Rgba([40, 90, 160, 80])));
    rgb.save(folder.join("shared.JPG"))?;
    fs::write(folder.join("shared.CR3"), b"raw placeholder")?;
    let assorted = [
        ("shared.PNG", ImageFormat::Png),
        ("sticker.APNG", ImageFormat::Png),
        ("sticker.webp", ImageFormat::WebP),
        ("scan.tif", ImageFormat::Tiff),
        ("icon.ico", ImageFormat::Ico),
        ("classic.BMP", ImageFormat::Bmp),
        ("portable.ppm", ImageFormat::Pnm),
        ("animation.gif", ImageFormat::Gif),
        ("graphic.tga", ImageFormat::Tga),
        ("drawing.qoi", ImageFormat::Qoi),
    ];
    for (name, format) in assorted {
        let fixture = if matches!(
            format,
            ImageFormat::Png | ImageFormat::WebP | ImageFormat::Tiff | ImageFormat::Ico
        ) {
            &rgba
        } else {
            &rgb
        };
        fixture.save_with_format(folder.join(name), format)?;
    }
    let catalog = Catalog::open(&folder, false, &data)?;
    let library = catalog.library(1)?;
    assert_eq!(library.photos.len(), assorted.len() + 1);
    let pair = library
        .photos
        .iter()
        .find(|photo| photo.files.len() == 2)
        .unwrap();
    assert_eq!(pair.id, blake3::hash(b"shared").to_hex().as_str());

    let mut ids = vec![pair.id.clone()];
    for (name, _) in assorted {
        let photo = library
            .photos
            .iter()
            .find(|photo| photo.name == name)
            .unwrap();
        let (_, opened) = Catalog::open_file(&folder.join(name), &data)?;
        assert_eq!(opened.id, photo.id);
        assert_eq!(photo.files[opened.file].name, name);
        let full = cache
            .get(&catalog, &photo.id, 0, ImageSize::Full)
            .with_context(|| format!("Opening full {name}"))?;
        let thumb = cache
            .get(&catalog, &photo.id, 0, ImageSize::Thumbnail)
            .with_context(|| format!("Opening thumbnail {name}"))?;
        assert_eq!(image::image_dimensions(&full)?, (32, 24), "{name}");
        assert_eq!(thumb.extension().unwrap(), "png");
        if matches!(
            name,
            "shared.PNG" | "sticker.webp" | "scan.tif" | "icon.ico"
        ) {
            assert_eq!(
                image::open(full)?.into_rgba8().get_pixel(0, 0).0[3],
                80,
                "{name}"
            );
            assert_eq!(
                image::open(thumb)?.into_rgba8().get_pixel(0, 0).0[3],
                80,
                "{name}"
            );
        }
        let bins = cache.histogram(&catalog, &photo.id, 0, ImageSize::Full)?;
        assert_eq!(bins[0].iter().sum::<u32>(), 32 * 24);
        ids.push(photo.id.clone());
    }

    let report = catalog.transfer(&ids, &output, FileChoice::OtherImages, TransferMode::Copy)?;
    assert_eq!(report.copied, assorted.len());
    assert_eq!(report.skipped_photos, 1);
    assert!(report.errors.is_empty());
    assert_eq!(
        fs::read(output.join("shared.PNG"))?,
        fs::read(folder.join("shared.PNG"))?
    );
    let sidecars = catalog.export_xmp(&ids, Some(&output))?;
    assert_eq!(sidecars.written, assorted.len() + 1);
    assert!(output.join("shared.xmp").exists());
    assert!(output.join("shared.PNG.xmp").exists());
    Ok(())
}

#[test]
fn full_gif_keeps_its_animation_and_thumbnail_is_static() -> Result<()> {
    use image::{
        Delay, Frame, Rgba,
        codecs::gif::{GifEncoder, Repeat},
    };
    let temp = tempdir()?;
    let input = temp.path().join("motion.GIF");
    {
        let mut gif = GifEncoder::new(fs::File::create(&input)?);
        gif.set_repeat(Repeat::Infinite)?;
        for color in [[220, 30, 0, 255], [0, 200, 30, 255]] {
            let frame = Frame::from_parts(
                ImageBuffer::from_pixel(20, 20, Rgba(color)),
                0,
                0,
                Delay::from_numer_denom_ms(90, 1),
            );
            gif.encode_frame(frame)?;
        }
    }
    let (catalog, opened) = Catalog::open_file(&input, &temp.path().join("data"))?;
    let cache = ImageCache::new(temp.path().join("cache"))?;
    let full = cache.get(&catalog, &opened.id, 0, ImageSize::Full)?;
    let thumb = cache.get(&catalog, &opened.id, 0, ImageSize::Thumbnail)?;
    assert_eq!(full.extension().unwrap(), "gif");
    assert_eq!(fs::read(full)?, fs::read(&input)?);
    let pixel = image::open(thumb)?.into_rgb8().get_pixel(2, 2).0;
    assert!(
        pixel[0] > pixel[1],
        "the thumbnail should depict the first frame"
    );
    Ok(())
}
