use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use anyhow::{Context, Result, anyhow, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

#[path = "xmp.rs"]
mod xmp;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Flag {
    Pick,
    Reject,
    None,
}

impl Flag {
    fn as_str(self) -> &'static str {
        match self {
            Self::Pick => "pick",
            Self::Reject => "reject",
            Self::None => "none",
        }
    }

    fn from_db(value: &str) -> Self {
        match value {
            "pick" => Self::Pick,
            "reject" => Self::Reject,
            _ => Self::None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Color {
    Red,
    Yellow,
    Green,
    Blue,
    Purple,
    None,
}

impl Color {
    fn as_str(self) -> &'static str {
        match self {
            Self::Red => "red",
            Self::Yellow => "yellow",
            Self::Green => "green",
            Self::Blue => "blue",
            Self::Purple => "purple",
            Self::None => "none",
        }
    }

    fn from_db(value: &str) -> Self {
        match value {
            "red" => Self::Red,
            "yellow" => Self::Yellow,
            "green" => Self::Green,
            "blue" => Self::Blue,
            "purple" => Self::Purple,
            _ => Self::None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Marks {
    pub rating: u8,
    pub flag: Flag,
    pub color: Color,
}

impl Default for Marks {
    fn default() -> Self {
        Self {
            rating: 0,
            flag: Flag::None,
            color: Color::None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkPatch {
    pub rating: Option<u8>,
    pub flag: Option<Flag>,
    pub color: Option<Color>,
}

#[derive(Debug, Serialize)]
pub struct MarkChange {
    pub id: String,
    pub before: Marks,
    pub after: Marks,
}

#[derive(Debug, Default, Serialize)]
pub struct XmpReport {
    pub written: usize,
    pub errors: Vec<XmpError>,
}

#[derive(Debug, Serialize)]
pub struct XmpError {
    pub file: String,
    pub reason: String,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    Jpeg,
    Raw,
    Png,
    Webp,
    Tiff,
    Gif,
    Bmp,
    Ico,
    Tga,
    Pnm,
    Qoi,
}

impl FileKind {
    fn from_path(path: &Path) -> Option<Self> {
        let extension = path.extension()?.to_str()?.to_ascii_lowercase();
        if include_str!("../raw-extensions.txt")
            .split_ascii_whitespace()
            .any(|raw| raw == extension)
        {
            return Some(Self::Raw);
        }
        let format = include_str!("../raster-formats.txt")
            .lines()
            .find_map(|line| {
                let mut fields = line.split_ascii_whitespace();
                let format = fields.next()?;
                fields.any(|alias| alias == extension).then_some(format)
            })?;
        match format {
            "jpeg" => Some(Self::Jpeg),
            "png" => Some(Self::Png),
            "webp" => Some(Self::Webp),
            "tiff" => Some(Self::Tiff),
            "gif" => Some(Self::Gif),
            "bmp" => Some(Self::Bmp),
            "ico" => Some(Self::Ico),
            "tga" => Some(Self::Tga),
            "pnm" => Some(Self::Pnm),
            "qoi" => Some(Self::Qoi),
            _ => None,
        }
    }

    pub(crate) fn is_other_image(self) -> bool {
        !matches!(self, Self::Jpeg | Self::Raw)
    }

    pub(crate) fn image_format(self) -> Option<image::ImageFormat> {
        use image::ImageFormat;
        Some(match self {
            Self::Jpeg => ImageFormat::Jpeg,
            Self::Png => ImageFormat::Png,
            Self::Webp => ImageFormat::WebP,
            Self::Tiff => ImageFormat::Tiff,
            Self::Gif => ImageFormat::Gif,
            Self::Bmp => ImageFormat::Bmp,
            Self::Ico => ImageFormat::Ico,
            Self::Tga => ImageFormat::Tga,
            Self::Pnm => ImageFormat::Pnm,
            Self::Qoi => ImageFormat::Qoi,
            Self::Raw => return None,
        })
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoFile {
    pub kind: FileKind,
    pub name: String,
    #[serde(skip)]
    pub(crate) relative: PathBuf,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Photo {
    pub id: String,
    pub name: String,
    pub directory: String,
    pub files: Vec<PhotoFile>,
    pub marks: Marks,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Library {
    pub session: u32,
    pub folder: String,
    pub name: String,
    pub recursive: bool,
    pub photos: Vec<Photo>,
    pub last_viewed: Option<String>,
    pub skipped_entries: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedPhoto {
    pub id: String,
    pub file: usize,
}

pub struct Catalog {
    pub(crate) root: PathBuf,
    photos: Vec<Photo>,
    index: HashMap<String, usize>,
    skipped_entries: usize,
    recursive: bool,
    database: Mutex<Connection>,
}

fn normalized_key(path: &str) -> String {
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

fn display_path(path: &Path) -> String {
    #[cfg(windows)]
    {
        let path = path.to_string_lossy();
        if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned()
    }
    #[cfg(not(windows))]
    path.to_string_lossy().into_owned()
}

fn read_marks(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<Marks> {
    Ok(Marks {
        rating: row.get(offset)?,
        flag: Flag::from_db(&row.get::<_, String>(offset + 1)?),
        color: Color::from_db(&row.get::<_, String>(offset + 2)?),
    })
}

fn marks_for(database: &Connection, id: &str) -> Result<Marks> {
    Ok(database
        .prepare_cached("SELECT rating, flag, color FROM marks WHERE id = ?1")?
        .query_row([id], |row| read_marks(row, 0))
        .optional()?
        .unwrap_or_default())
}

fn apply_mark_patch(database: &Connection, id: &str, patch: &MarkPatch) -> Result<Marks> {
    ensure!(
        patch.rating.is_none_or(|rating| rating <= 5),
        "Ratings range from 0 to 5"
    );
    Ok(database
        .prepare_cached(
            "INSERT INTO marks (id, rating, flag, color)
             VALUES (?1, COALESCE(?2, 0), COALESCE(?3, 'none'), COALESCE(?4, 'none'))
             ON CONFLICT(id) DO UPDATE SET rating=COALESCE(?2, marks.rating),
                 flag=COALESCE(?3, marks.flag), color=COALESCE(?4, marks.color)
             RETURNING rating, flag, color",
        )?
        .query_row(
            params![
                id,
                patch.rating,
                patch.flag.map(Flag::as_str),
                patch.color.map(Color::as_str),
            ],
            |row| read_marks(row, 0),
        )?)
}

impl Catalog {
    pub fn open_file(path: &Path, data: &Path) -> Result<(Self, OpenedPhoto)> {
        let path = fs::canonicalize(path).context("Could not open the photo")?;
        ensure!(
            path.is_file() && FileKind::from_path(&path).is_some(),
            "Choose a supported image or RAW photo"
        );
        let parent = path.parent().context("The photo folder is unavailable")?;
        let catalog = Self::open(parent, false, data)?;
        let filename = path.file_name().context("Could not read the file name")?;
        let opened = catalog
            .photos
            .iter()
            .find_map(|photo| {
                let file = photo
                    .files
                    .iter()
                    .position(|file| file.relative.as_os_str() == filename)?;
                Some(OpenedPhoto {
                    id: photo.id.clone(),
                    file,
                })
            })
            .context("This photo is unavailable in its folder")?;
        Ok((catalog, opened))
    }

    pub fn open(folder: &Path, recursive: bool, data: &Path) -> Result<Self> {
        let root = fs::canonicalize(folder).context("Could not open the photo folder")?;
        ensure!(root.is_dir(), "Choose a photo folder");
        ensure!(
            root.to_str().is_some(),
            "The folder path cannot be represented as text"
        );
        let entries =
            WalkDir::new(&root)
                .min_depth(1)
                .max_depth(if recursive { usize::MAX } else { 1 });
        let mut groups = BTreeMap::<(String, Option<String>), Vec<PhotoFile>>::new();
        let mut skipped_entries = 0;
        for entry in entries {
            let Ok(entry) = entry else {
                skipped_entries += 1;
                continue;
            };
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(kind) = FileKind::from_path(entry.path()) else {
                continue;
            };
            let relative = entry.path().strip_prefix(&root)?.to_owned();
            let key = relative.with_extension("");
            let (Some(key), Some(relative_name), Some(name)) =
                (key.to_str(), relative.to_str(), entry.file_name().to_str())
            else {
                skipped_entries += 1;
                continue;
            };
            groups
                .entry((
                    normalized_key(key),
                    kind.is_other_image().then(|| normalized_key(relative_name)),
                ))
                .or_default()
                .push(PhotoFile {
                    kind,
                    name: name.to_owned(),
                    relative,
                });
        }

        fs::create_dir_all(data)?;
        let database_key = blake3::hash(normalized_key(&display_path(&root)).as_bytes());
        let database = Connection::open(data.join(format!("{database_key}.sqlite3")))?;
        database.busy_timeout(Duration::from_secs(3))?;
        database.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS marks (
                 id TEXT PRIMARY KEY NOT NULL,
                 rating INTEGER NOT NULL CHECK (rating BETWEEN 0 AND 5),
                 flag TEXT NOT NULL CHECK (flag IN ('none','pick','reject')),
                 color TEXT NOT NULL CHECK (color IN ('none','red','yellow','green','blue','purple'))
             );
             CREATE TABLE IF NOT EXISTS session (
                 singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                 last_viewed TEXT NOT NULL
             );",
        )?;
        let photos: Vec<_> = groups
            .into_iter()
            .map(|((key, image_path), mut files)| {
                files
                    .sort_unstable_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.name.cmp(&b.name)));
                let id = if let Some(path) = image_path {
                    blake3::Hasher::new()
                        .update(b"\0image:")
                        .update(path.as_bytes())
                        .finalize()
                } else {
                    blake3::hash(key.as_bytes())
                }
                .to_hex()
                .to_string();
                let first = &files[0].relative;
                Photo {
                    marks: Marks::default(),
                    id,
                    name: if files[0].kind.is_other_image() {
                        files[0].name.clone()
                    } else {
                        first
                            .file_stem()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned()
                    },
                    directory: first.parent().map(display_path).unwrap_or_default(),
                    files,
                }
            })
            .collect();
        let index = photos
            .iter()
            .enumerate()
            .map(|(i, photo)| (photo.id.clone(), i))
            .collect();

        Ok(Self {
            root,
            photos,
            index,
            skipped_entries,
            recursive,
            database: Mutex::new(database),
        })
    }

    pub fn library(&self, session: u32) -> Result<Library> {
        let database = self
            .database
            .lock()
            .map_err(|_| anyhow!("Library database is unavailable"))?;
        let last_viewed: Option<String> = database
            .query_row(
                "SELECT last_viewed FROM session WHERE singleton = 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let mut photos = self.photos.clone();
        let mut query = database.prepare("SELECT id, rating, flag, color FROM marks")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            if let Some(&index) = self.index.get(&id) {
                photos[index].marks = read_marks(row, 1)?;
            }
        }
        Ok(Library {
            session,
            folder: display_path(&self.root),
            name: self
                .root
                .file_name()
                .and_then(|part| part.to_str())
                .map(str::to_owned)
                .unwrap_or_else(|| display_path(&self.root)),
            recursive: self.recursive,
            last_viewed: last_viewed.filter(|id| self.index.contains_key(id)),
            photos,
            skipped_entries: self.skipped_entries,
        })
    }

    pub(crate) fn photo(&self, id: &str) -> Result<&Photo> {
        self.index
            .get(id)
            .map(|&i| &self.photos[i])
            .context("This photo is no longer in the library")
    }

    fn selected_photos(&self, ids: &[String]) -> Result<Vec<&Photo>> {
        let mut seen = HashSet::new();
        ids.iter()
            .filter(|id| seen.insert(id.as_str()))
            .map(|id| self.photo(id))
            .collect()
    }

    pub(crate) fn source(&self, file: &PhotoFile) -> Result<PathBuf> {
        let path = self.root.join(&file.relative);
        let canonical = fs::canonicalize(&path).context("The original file is unavailable")?;
        ensure!(
            canonical == path && canonical.is_file(),
            "The original file path has changed"
        );
        Ok(path)
    }

    pub fn mark(&self, id: &str, patch: MarkPatch) -> Result<Marks> {
        self.photo(id)?;
        let database = self
            .database
            .lock()
            .map_err(|_| anyhow!("Library database is unavailable"))?;
        apply_mark_patch(&database, id, &patch)
    }

    pub fn mark_batch(&self, ids: &[String], patch: MarkPatch) -> Result<Vec<MarkChange>> {
        let photos = self.selected_photos(ids)?;
        let mut database = self
            .database
            .lock()
            .map_err(|_| anyhow!("Library database is unavailable"))?;
        let transaction = database.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut changes = Vec::with_capacity(photos.len());
        for photo in photos {
            let before = marks_for(&transaction, &photo.id)?;
            let after = apply_mark_patch(&transaction, &photo.id, &patch)?;
            changes.push(MarkChange {
                id: photo.id.clone(),
                before,
                after,
            });
        }
        transaction.commit()?;
        Ok(changes)
    }

    pub fn restore_marks(&self, marks: &[(String, Marks)]) -> Result<()> {
        let mut database = self
            .database
            .lock()
            .map_err(|_| anyhow!("Library database is unavailable"))?;
        let transaction = database.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (id, marks) in marks {
            self.photo(id)?;
            let patch = MarkPatch {
                rating: Some(marks.rating),
                flag: Some(marks.flag),
                color: Some(marks.color),
            };
            apply_mark_patch(&transaction, id, &patch)?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn remember(&self, id: &str) -> Result<()> {
        self.photo(id)?;
        let database = self
            .database
            .lock()
            .map_err(|_| anyhow!("Library database is unavailable"))?;
        database.execute(
            "INSERT INTO session (singleton, last_viewed) VALUES (1, ?1)
             ON CONFLICT(singleton) DO UPDATE SET last_viewed=excluded.last_viewed",
            [id],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_marks_restore_the_original_values() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let source = temp.path().join("source");
        fs::create_dir(&source)?;
        fs::write(source.join("a.jpg"), [])?;
        fs::write(source.join("b.jpg"), [])?;
        let catalog = Catalog::open(&source, false, &temp.path().join("data"))?;
        let photos = catalog.library(1)?.photos;
        let original = catalog.mark(
            &photos[0].id,
            MarkPatch {
                rating: Some(5),
                flag: Some(Flag::Pick),
                color: Some(Color::Blue),
            },
        )?;
        let ids = [
            photos[0].id.clone(),
            photos[1].id.clone(),
            photos[0].id.clone(),
        ];
        let changes = catalog.mark_batch(
            &ids,
            MarkPatch {
                rating: None,
                flag: Some(Flag::Reject),
                color: None,
            },
        )?;
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].id, ids[0]);
        assert_eq!(changes[0].before, original);
        assert_eq!(changes[0].after.flag, Flag::Reject);
        assert_eq!(changes[0].after.rating, 5);
        assert_eq!(changes[0].after.color, Color::Blue);
        assert_eq!(changes[1].id, ids[1]);
        assert_eq!(changes[1].before, Marks::default());
        assert_eq!(catalog.library(1)?.photos[0].marks, changes[0].after);

        let undo: Vec<_> = changes
            .into_iter()
            .map(|change| (change.id, change.before))
            .collect();
        catalog.restore_marks(&undo)?;
        let reopened = Catalog::open(&source, false, &temp.path().join("data"))?.library(2)?;
        assert_eq!(reopened.photos[0].marks, original);
        assert_eq!(reopened.photos[1].marks, Marks::default());
        Ok(())
    }

    #[test]
    fn batch_and_restore_roll_back_when_a_later_write_fails() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let source = temp.path().join("source");
        fs::create_dir(&source)?;
        fs::write(source.join("a.jpg"), [])?;
        fs::write(source.join("b.jpg"), [])?;
        let catalog = Catalog::open(&source, false, &temp.path().join("data"))?;
        let photos = catalog.library(1)?.photos;
        let ids = [photos[0].id.clone(), photos[1].id.clone()];
        catalog.database.lock().unwrap().execute_batch(&format!(
            "CREATE TRIGGER reject_test_write BEFORE INSERT ON marks
             WHEN new.id = '{}' BEGIN SELECT RAISE(ABORT, 'test write failed'); END;",
            ids[1]
        ))?;
        let patch = MarkPatch {
            rating: Some(4),
            flag: None,
            color: None,
        };
        assert!(catalog.mark_batch(&ids, patch).is_err());
        let marks = Marks {
            rating: 5,
            ..Marks::default()
        };
        assert!(
            catalog
                .restore_marks(&[(ids[0].clone(), marks), (ids[1].clone(), marks)])
                .is_err()
        );
        assert!(
            catalog
                .library(1)?
                .photos
                .iter()
                .all(|photo| photo.marks == Marks::default())
        );
        Ok(())
    }
}
