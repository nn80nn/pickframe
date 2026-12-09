use std::{
    collections::HashSet,
    fs::{self, File, Metadata},
    io,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use crate::catalog::{Catalog, FileKind};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileChoice {
    Both,
    Jpeg,
    Raw,
    OtherImages,
}

impl FileChoice {
    fn includes(self, kind: FileKind) -> bool {
        match self {
            Self::Both => true,
            Self::Jpeg => kind == FileKind::Jpeg,
            Self::Raw => kind == FileKind::Raw,
            Self::OtherImages => kind.is_other_image(),
        }
    }
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferMode {
    Copy,
    Move,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferReport {
    pub copied: usize,
    pub moved: usize,
    pub skipped_photos: usize,
    pub errors: Vec<TransferError>,
}

#[derive(Serialize)]
pub struct TransferError {
    pub file: String,
    pub reason: String,
}

impl TransferReport {
    fn record_error(&mut self, file: &Path, error: anyhow::Error) {
        self.errors.push(TransferError {
            file: file.display().to_string(),
            reason: format!("{error:#}"),
        });
    }
}

struct PendingCopy {
    file: NamedTempFile,
    output: PathBuf,
    original: Metadata,
}

impl Catalog {
    pub fn transfer(
        &self,
        ids: &[String],
        destination: &Path,
        choice: FileChoice,
        mode: TransferMode,
    ) -> Result<TransferReport> {
        ensure!(!ids.is_empty(), "Choose one or more photos");
        let target =
            fs::canonicalize(destination).context("Could not open the destination folder")?;
        ensure!(target.is_dir(), "Choose a destination folder");
        ensure!(
            target != self.root,
            "Choose a destination outside the source folder itself"
        );

        let mut seen = HashSet::new();
        let photos = ids
            .iter()
            .filter(|id| seen.insert(*id))
            .map(|id| self.photo(id))
            .collect::<Result<Vec<_>>>()?;
        let mut report = TransferReport::default();

        'photos: for photo in photos {
            let mut pending = Vec::new();
            for file in &photo.files {
                if !choice.includes(file.kind) {
                    continue;
                }
                let output = target.join(&file.relative);
                match self
                    .source(file)
                    .and_then(|source| prepare_copy(&source, output, &target))
                {
                    Ok(copy) => pending.push((file, copy)),
                    Err(error) => {
                        report.record_error(&file.relative, error);
                        continue 'photos;
                    }
                }
            }
            if pending.is_empty() {
                report.skipped_photos += 1;
                continue;
            }

            // Save every chosen variant before removing any originals from the photo.
            let mut saved = Vec::with_capacity(pending.len());
            for (file, copy) in pending {
                match copy.file.persist_noclobber(&copy.output) {
                    Ok(_) => {
                        report.copied += 1;
                        saved.push((file, copy.original));
                    }
                    Err(error) => {
                        let error = if error.error.kind() == io::ErrorKind::AlreadyExists {
                            anyhow::anyhow!(
                                "A file with this name already exists in the destination"
                            )
                        } else {
                            anyhow::Error::from(error.error)
                                .context("Could not save the exported file")
                        };
                        report.record_error(&file.relative, error);
                        continue 'photos;
                    }
                }
            }
            if matches!(mode, TransferMode::Move) {
                for (file, original) in saved {
                    let removal = self.source(file).and_then(|source| {
                        ensure_unchanged(&original, &fs::metadata(&source)?)?;
                        fs::remove_file(source)
                            .context("The copy was saved, but the original could not be removed")
                    });
                    match removal {
                        Ok(()) => {
                            report.copied -= 1;
                            report.moved += 1;
                        }
                        Err(error) => report.record_error(&file.relative, error),
                    }
                }
            }
        }
        Ok(report)
    }
}

fn prepare_copy(source: &Path, output: PathBuf, target: &Path) -> Result<PendingCopy> {
    let parent = output.parent().context("Invalid destination path")?;
    // Walk one directory at a time so an existing symlink cannot redirect a write.
    let mut directory = target.to_owned();
    for component in parent.strip_prefix(target)?.components() {
        directory.push(component);
        match fs::create_dir(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error).context("Could not create the destination subfolder"),
        }
        ensure!(
            fs::canonicalize(&directory)? == directory && directory.is_dir(),
            "A destination subfolder points outside its expected location"
        );
    }

    match fs::symlink_metadata(&output) {
        Ok(_) => anyhow::bail!("A file with this name already exists in the destination"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("Could not check the destination"),
    }
    let mut input = File::open(source)?;
    let original = input.metadata()?;
    let mut temporary = NamedTempFile::new_in(parent)?;
    let copied = io::copy(&mut input, temporary.as_file_mut())?;
    ensure_unchanged(&original, &input.metadata()?)?;
    ensure!(
        copied == original.len(),
        "The original changed during export"
    );
    temporary
        .as_file()
        .set_times(fs::FileTimes::new().set_modified(original.modified()?))?;
    temporary.as_file().sync_all()?;
    Ok(PendingCopy {
        file: temporary,
        output,
        original,
    })
}

fn ensure_unchanged(original: &Metadata, current: &Metadata) -> Result<()> {
    ensure!(
        original.len() == current.len() && original.modified()? == current.modified()?,
        "The original changed during export"
    );
    Ok(())
}
