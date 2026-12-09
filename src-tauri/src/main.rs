#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
};

use pickframe_core::{
    Adjustments, Catalog, EditOptions, EditReport, FileChoice, ImageCache, ImageSize, Library,
    MarkChange, MarkPatch, Marks, OpenedPhoto, PhotoMetadata, PhotoSignature, TransferMode,
    TransferReport, XmpReport, export_edited as write_edited, photo_metadata, photo_signature,
};
use tauri::{Manager, State, async_runtime::spawn_blocking};
use tokio::sync::Semaphore;

type CommandResult<T> = Result<T, String>;

struct AppState {
    data: PathBuf,
    cache: Arc<ImageCache>,
    catalog: Arc<Mutex<Option<(u32, Arc<Catalog>)>>>,
    next_session: AtomicU32,
    thumbnails: Semaphore,
    previews: Semaphore,
    transfers: Semaphore,
    analysis: Semaphore,
    launch_file: Mutex<Option<PathBuf>>,
}

#[derive(serde::Serialize)]
struct FileLaunch {
    library: Library,
    photo: Option<OpenedPhoto>,
}

impl AppState {
    fn catalog(&self, session: u32) -> CommandResult<Arc<Catalog>> {
        self.catalog
            .lock()
            .map_err(|_| "The library is unavailable")?
            .as_ref()
            .filter(|(current, _)| *current == session)
            .map(|(_, catalog)| Arc::clone(catalog))
            .ok_or_else(|| "The photo belongs to a different library".to_owned())
    }
}

async fn background<T: Send + 'static>(
    task: impl FnOnce() -> CommandResult<T> + Send + 'static,
) -> CommandResult<T> {
    spawn_blocking(task)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn open_library(
    state: State<'_, AppState>,
    folder: String,
    recursive: bool,
) -> CommandResult<Library> {
    let store = Arc::clone(&state.catalog);
    let data = state.data.clone();
    let session = state.next_session.fetch_add(1, Ordering::Relaxed);
    background(move || {
        let catalog = Catalog::open(&PathBuf::from(folder), recursive, &data)
            .map_err(|error| format!("{error:#}"))?;
        let library = catalog
            .library(session)
            .map_err(|error| format!("{error:#}"))?;
        install_catalog(&store, session, catalog)?;
        Ok(library)
    })
    .await
}

fn install_catalog(
    store: &Mutex<Option<(u32, Arc<Catalog>)>>,
    session: u32,
    catalog: Catalog,
) -> CommandResult<()> {
    let mut current = store.lock().map_err(|_| "The library is unavailable")?;
    if current
        .as_ref()
        .is_some_and(|(active, _)| *active > session)
    {
        return Err("A newer library is already open".to_owned());
    }
    *current = Some((session, Arc::new(catalog)));
    Ok(())
}

#[tauri::command]
async fn open_launch_file(state: State<'_, AppState>) -> CommandResult<Option<FileLaunch>> {
    let Some(path) = state
        .launch_file
        .lock()
        .map_err(|_| "The launch file is unavailable")?
        .take()
    else {
        return Ok(None);
    };
    open_path(state, path).await.map(Some)
}

#[tauri::command]
async fn open_path(state: State<'_, AppState>, path: PathBuf) -> CommandResult<FileLaunch> {
    let store = Arc::clone(&state.catalog);
    let data = state.data.clone();
    let session = state.next_session.fetch_add(1, Ordering::Relaxed);
    background(move || {
        let (catalog, photo) = if path.is_dir() {
            let catalog =
                Catalog::open(&path, true, &data).map_err(|error| format!("{error:#}"))?;
            (catalog, None)
        } else {
            let (catalog, photo) =
                Catalog::open_file(&path, &data).map_err(|error| format!("{error:#}"))?;
            (catalog, Some(photo))
        };
        let library = catalog
            .library(session)
            .map_err(|error| format!("{error:#}"))?;
        install_catalog(&store, session, catalog)?;
        Ok(FileLaunch { library, photo })
    })
    .await
}

#[tauri::command]
async fn photo_image(
    state: State<'_, AppState>,
    session: u32,
    id: String,
    file: usize,
    size: ImageSize,
) -> CommandResult<PathBuf> {
    let queue = match size {
        ImageSize::Thumbnail => &state.thumbnails,
        ImageSize::Full | ImageSize::Camera => &state.previews,
    };
    let _permit = queue.acquire().await.map_err(|error| error.to_string())?;
    let catalog = state.catalog(session)?;
    let cache = Arc::clone(&state.cache);
    background(move || {
        cache
            .get(&catalog, &id, file, size)
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

#[tauri::command]
async fn mark_photos(
    state: State<'_, AppState>,
    session: u32,
    ids: Vec<String>,
    patch: MarkPatch,
) -> CommandResult<Vec<MarkChange>> {
    let catalog = state.catalog(session)?;
    background(move || {
        catalog
            .mark_batch(&ids, patch)
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

#[derive(serde::Deserialize)]
struct RestoreItem {
    id: String,
    marks: Marks,
}

#[tauri::command]
async fn restore_marks(
    state: State<'_, AppState>,
    session: u32,
    items: Vec<RestoreItem>,
) -> CommandResult<()> {
    let catalog = state.catalog(session)?;
    let items = items
        .into_iter()
        .map(|item| (item.id, item.marks))
        .collect::<Vec<_>>();
    background(move || {
        catalog
            .restore_marks(&items)
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

#[tauri::command]
async fn export_xmp(
    state: State<'_, AppState>,
    session: u32,
    ids: Vec<String>,
    destination: Option<PathBuf>,
) -> CommandResult<XmpReport> {
    let _permit = state
        .transfers
        .acquire()
        .await
        .map_err(|error| error.to_string())?;
    let catalog = state.catalog(session)?;
    background(move || {
        catalog
            .export_xmp(&ids, destination.as_deref())
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

#[tauri::command]
async fn read_photo_metadata(
    state: State<'_, AppState>,
    session: u32,
    id: String,
    file: usize,
) -> CommandResult<PhotoMetadata> {
    let catalog = state.catalog(session)?;
    background(move || photo_metadata(&catalog, &id, file).map_err(|error| format!("{error:#}")))
        .await
}

#[tauri::command]
async fn photo_histogram(
    state: State<'_, AppState>,
    session: u32,
    id: String,
    file: usize,
    size: Option<ImageSize>,
) -> CommandResult<[Vec<u32>; 4]> {
    let _permit = state
        .previews
        .acquire()
        .await
        .map_err(|error| error.to_string())?;
    let catalog = state.catalog(session)?;
    let cache = Arc::clone(&state.cache);
    background(move || {
        cache
            .histogram(&catalog, &id, file, size.unwrap_or(ImageSize::Full))
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

#[tauri::command]
async fn export_adjusted(
    state: State<'_, AppState>,
    session: u32,
    id: String,
    file: usize,
    destination: PathBuf,
    adjustments: Adjustments,
) -> CommandResult<PathBuf> {
    let _permit = state
        .previews
        .acquire()
        .await
        .map_err(|error| error.to_string())?;
    let catalog = state.catalog(session)?;
    let cache = Arc::clone(&state.cache);
    background(move || {
        cache
            .export_adjusted(&catalog, &id, file, &destination, adjustments)
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

#[tauri::command]
async fn export_edited(
    state: State<'_, AppState>,
    session: u32,
    id: String,
    file: usize,
    destination: PathBuf,
    options: EditOptions,
) -> CommandResult<EditReport> {
    let _permit = state
        .previews
        .acquire()
        .await
        .map_err(|error| error.to_string())?;
    let catalog = state.catalog(session)?;
    background(move || {
        write_edited(&catalog, &id, file, &destination, options)
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
enum AnalysisKind {
    Metadata,
    Similarity,
}

#[derive(serde::Serialize)]
struct AnalysisRow {
    id: String,
    metadata: Option<PhotoMetadata>,
    signature: Option<PhotoSignature>,
}

#[tauri::command]
async fn analyse_library(
    state: State<'_, AppState>,
    session: u32,
    ids: Vec<String>,
    kind: AnalysisKind,
) -> CommandResult<Vec<AnalysisRow>> {
    if ids.len() > 24 {
        return Err("Analyze no more than 24 photos at a time".to_owned());
    }
    let _permit = state
        .analysis
        .acquire()
        .await
        .map_err(|error| error.to_string())?;
    let catalog = state.catalog(session)?;
    let cache = Arc::clone(&state.cache);
    background(move || {
        Ok(ids
            .into_iter()
            .map(|id| {
                let (metadata, signature) = match kind {
                    AnalysisKind::Metadata => {
                        let mut first = photo_metadata(&catalog, &id, 0).unwrap_or_default();
                        if (first.camera.is_none() || first.taken_at.is_none())
                            && let Ok(second) = photo_metadata(&catalog, &id, 1)
                        {
                            first.camera = first.camera.or(second.camera);
                            first.taken_at = first.taken_at.or(second.taken_at);
                        }
                        (Some(first), None)
                    }
                    AnalysisKind::Similarity => (None, photo_signature(&cache, &catalog, &id).ok()),
                };
                AnalysisRow {
                    id,
                    metadata,
                    signature,
                }
            })
            .collect())
    })
    .await
}

#[tauri::command]
async fn remember_photo(state: State<'_, AppState>, session: u32, id: String) -> CommandResult<()> {
    let catalog = state.catalog(session)?;
    background(move || catalog.remember(&id).map_err(|error| format!("{error:#}"))).await
}

#[tauri::command]
async fn transfer_photos(
    state: State<'_, AppState>,
    session: u32,
    ids: Vec<String>,
    destination: String,
    choice: FileChoice,
    mode: TransferMode,
) -> CommandResult<TransferReport> {
    let _permit = state
        .transfers
        .acquire()
        .await
        .map_err(|error| error.to_string())?;
    let catalog = state.catalog(session)?;
    background(move || {
        catalog
            .transfer(&ids, &PathBuf::from(destination), choice, mode)
            .map_err(|error| format!("{error:#}"))
    })
    .await
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let paths = app.path();
            let cache = Arc::new(ImageCache::new(paths.app_cache_dir()?.join("images-v1"))?);
            let cleanup = Arc::clone(&cache);
            spawn_blocking(move || cleanup.prune());
            app.manage(AppState {
                data: paths.app_data_dir()?.join("libraries"),
                cache,
                catalog: Arc::new(Mutex::new(None)),
                next_session: AtomicU32::new(1),
                thumbnails: Semaphore::new(4),
                previews: Semaphore::new(1),
                transfers: Semaphore::new(1),
                analysis: Semaphore::new(1),
                launch_file: Mutex::new(std::env::args_os().nth(1).map(PathBuf::from)),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_library,
            open_launch_file,
            open_path,
            photo_image,
            read_photo_metadata,
            photo_histogram,
            export_adjusted,
            export_edited,
            analyse_library,
            mark_photos,
            restore_marks,
            export_xmp,
            remember_photo,
            transfer_photos
        ])
        .run(tauri::generate_context!())
        .expect("PickFrame could not start");
}
