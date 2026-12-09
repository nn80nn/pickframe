use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, anyhow, ensure};
use tempfile::NamedTempFile;

use super::{Catalog, Color, Flag, Marks, Photo, XmpError, XmpReport, display_path, marks_for};

impl Catalog {
    pub fn export_xmp(&self, ids: &[String], destination: Option<&Path>) -> Result<XmpReport> {
        ensure!(!ids.is_empty(), "Choose one or more photos");
        let photos = self.selected_photos(ids)?;
        let target = match destination {
            Some(destination) => {
                let target = fs::canonicalize(destination)
                    .context("Could not open the destination folder")?;
                ensure!(target.is_dir(), "Choose a destination folder");
                target
            }
            None => self.root.clone(),
        };
        let marks = {
            let mut database = self
                .database
                .lock()
                .map_err(|_| anyhow!("Library database is unavailable"))?;
            let transaction = database.transaction()?;
            let marks = photos
                .iter()
                .map(|photo| marks_for(&transaction, &photo.id))
                .collect::<Result<Vec<_>>>()?;
            transaction.commit()?;
            marks
        };

        let mut report = XmpReport::default();
        for (photo, marks) in photos.into_iter().zip(marks) {
            let source = &photo.files[0];
            let relative = if source.kind.is_other_image() {
                source
                    .relative
                    .with_file_name(format!("{}.xmp", source.name))
            } else {
                source.relative.with_extension("xmp")
            };
            let output = target.join(&relative);
            match self.write_sidecar(photo, marks, &target, &output, destination.is_some()) {
                Ok(()) => report.written += 1,
                Err(error) => report.errors.push(XmpError {
                    file: display_path(&relative),
                    reason: format!("{error:#}"),
                }),
            }
        }
        Ok(report)
    }

    fn write_sidecar(
        &self,
        photo: &Photo,
        marks: Marks,
        target: &Path,
        output: &Path,
        mirror: bool,
    ) -> Result<()> {
        for file in &photo.files {
            self.source(file)
                .with_context(|| format!("Checking {}", file.name))?;
        }
        let parent = output.parent().context("Invalid XMP sidecar path")?;
        if mirror {
            create_mirrored_subfolders(target, parent)?;
        }
        ensure!(
            fs::canonicalize(parent)? == parent && parent.is_dir(),
            "The sidecar folder path has changed"
        );

        let mut temporary =
            NamedTempFile::new_in(parent).context("Could not create XMP sidecar")?;
        temporary
            .write_all(packet(marks).as_bytes())
            .context("Could not write XMP sidecar")?;
        temporary
            .as_file()
            .sync_all()
            .context("Could not save XMP sidecar")?;
        temporary.persist_noclobber(output).map_err(|error| {
            if error.error.kind() == io::ErrorKind::AlreadyExists {
                anyhow!("An XMP sidecar with this name already exists")
            } else {
                anyhow::Error::from(error.error).context("Could not save XMP sidecar")
            }
        })?;
        Ok(())
    }
}

fn create_mirrored_subfolders(target: &Path, parent: &Path) -> Result<()> {
    let mut directory = PathBuf::from(target);
    for component in parent.strip_prefix(target)?.components() {
        directory.push(component);
        match fs::create_dir(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error).context("Could not create the destination subfolder"),
        }
        ensure!(
            fs::symlink_metadata(&directory)?.is_dir()
                && fs::canonicalize(&directory)? == directory,
            "A destination subfolder points outside its expected location or is not a directory"
        );
    }
    Ok(())
}

fn packet(marks: Marks) -> String {
    let rating = if marks.flag == Flag::Reject {
        -1
    } else {
        i16::from(marks.rating)
    };
    let label = match marks.color {
        Color::Red => " xmp:Label=\"Red\"",
        Color::Yellow => " xmp:Label=\"Yellow\"",
        Color::Green => " xmp:Label=\"Green\"",
        Color::Blue => " xmp:Label=\"Blue\"",
        Color::Purple => " xmp:Label=\"Purple\"",
        Color::None => "",
    };
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="{rating}"{label}/>
  </rdf:RDF>
</x:xmpmeta>
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::MarkPatch;

    #[test]
    fn exports_current_marks_and_mirrors_pairs_without_touching_originals() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let source = temp.path().join("source");
        let destination = temp.path().join("destination");
        fs::create_dir_all(source.join("session"))?;
        fs::create_dir(&destination)?;
        fs::write(source.join("session/frame.01.jpg"), b"jpeg")?;
        fs::write(source.join("session/frame.01.nef"), b"raw")?;
        let catalog = Catalog::open(&source, true, &temp.path().join("data"))?;
        let id = catalog.library(1)?.photos[0].id.clone();
        let ids = [id.clone(), id.clone()];
        assert!(catalog.export_xmp(&[], None).is_err());
        catalog.mark(
            &id,
            MarkPatch {
                rating: Some(4),
                flag: Some(Flag::Pick),
                color: Some(Color::Green),
            },
        )?;

        let report = catalog.export_xmp(&ids, Some(&destination))?;
        assert_eq!((report.written, report.errors.len()), (1, 0));
        let relative = "session/frame.01.xmp";
        let sidecar = fs::read_to_string(destination.join(relative))?;
        assert!(sidecar.contains("xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\""));
        assert!(sidecar.contains("xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\""));
        assert!(sidecar.contains("xmp:Rating=\"4\""));
        assert!(sidecar.contains("xmp:Label=\"Green\""));

        catalog.mark(
            &id,
            MarkPatch {
                rating: None,
                flag: Some(Flag::Reject),
                color: Some(Color::None),
            },
        )?;
        let report = catalog.export_xmp(&ids, Some(&destination))?;
        assert_eq!((report.written, report.errors.len()), (0, 1));
        assert_eq!(fs::read_to_string(destination.join(relative))?, sidecar);
        let report = catalog.export_xmp(&ids, None)?;
        assert_eq!((report.written, report.errors.len()), (1, 0));
        let sidecar = fs::read_to_string(source.join(relative))?;
        assert!(sidecar.contains("xmp:Rating=\"-1\""));
        assert!(!sidecar.contains("xmp:Label="));
        assert_eq!(fs::read(source.join("session/frame.01.jpg"))?, b"jpeg");
        assert_eq!(fs::read(source.join("session/frame.01.nef"))?, b"raw");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn export_cannot_follow_destination_subfolders_or_overwrite_dangling_sidecars() -> Result<()> {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir()?;
        let source = temp.path().join("source");
        let destination = temp.path().join("destination");
        let outside = temp.path().join("outside");
        fs::create_dir_all(source.join("session"))?;
        fs::create_dir(&destination)?;
        fs::create_dir(&outside)?;
        fs::write(source.join("session/frame.jpg"), [])?;
        symlink(&outside, destination.join("session"))?;
        symlink(
            outside.join("missing.xmp"),
            source.join("session/frame.xmp"),
        )?;

        let catalog = Catalog::open(&source, true, &temp.path().join("data"))?;
        let ids = [catalog.library(1)?.photos[0].id.clone()];
        let report = catalog.export_xmp(&ids, Some(&destination))?;
        assert_eq!((report.written, report.errors.len()), (0, 1));
        assert_eq!(report.errors[0].file, "session/frame.xmp");
        let report = catalog.export_xmp(&ids, None)?;
        assert_eq!((report.written, report.errors.len()), (0, 1));
        assert!(source.join("session/frame.xmp").is_symlink());
        assert_eq!(fs::read_dir(outside)?.count(), 0);
        Ok(())
    }
}
