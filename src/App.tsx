import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine, ChevronRight, CircleAlert, Flag, Folder, FolderOpen, Grid2X2, Image as ImageIcon,
  Columns2, Images, Keyboard, Layers, ListFilter, LoaderCircle, Pause, Play, RefreshCw, SlidersHorizontal, Star, Undo2, X,
} from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isTauri } from "@tauri-apps/api/core";
import {
  chooseFolder, type FileChoice, type FileKind, type Flag as PhotoFlag, type Library, LibraryImages, type Marks,
  markPhotos, openLaunchFile, openLibrary, openPath, type MarkChange, type OpenedPhoto, type Photo, readableError, rememberPhoto, restoreMarks, exportXmp,
  otherImageFormats, type TransferMode, transferPhotos,
} from "./api";
import { BatchDialog, ShortcutsDialog, TransferDialog } from "./Dialogs";
import { useBursts, useLibraryAnalysis } from "./analysis";
import { loadShortcuts, shortcutCode, type ShortcutMap } from "./shortcuts";
import { Compare, type CompareSide } from "./Compare";
import { fileKinds, PhotoGrid } from "./PhotoGrid";
import { Preview } from "./Preview";
import { ViewPanels, usePanelPreferences } from "./ViewPanels";
import brandIcon from "../assets/icon.svg?no-inline";

type FlagFilter = PhotoFlag | "all";
type FormatFilter = FileKind | "both" | "all";
type Focus = { id?: string; index: number };
type Recent = { folder: string; recursive: boolean };
type RatingFilter = number | "favorites";

function recentFolder(): Recent | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem("pickframe.lastFolder") ?? "null");
    if (value && typeof value === "object" && "folder" in value && "recursive" in value
      && typeof value.folder === "string" && typeof value.recursive === "boolean") {
      return { folder: value.folder, recursive: value.recursive };
    }
  } catch {
    // The catalog works independently of the recent-folder preference.
  }
  return null;
}

function plural(count: number, noun: string) {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

export function App() {
  const [library, setLibrary] = useState<Library | null>(null);
  const [recent, setRecent] = useState(recentFolder);
  const [loading, setLoading] = useState(false);
  const opening = useRef(false);
  const [openedPhoto, setOpenedPhoto] = useState<OpenedPhoto>();
  const [flag, setFlag] = useState<FlagFilter>("all");
  const [rating, setRating] = useState<RatingFilter>(-1);
  const [format, setFormat] = useState<FormatFilter>("all");
  const [cardWidth, setCardWidth] = useState(205);
  const [focus, setFocus] = useState<Focus>({ index: 0 });
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<"grid" | "preview" | "compare">("grid");
  const [compareIds, setCompareIds] = useState<[string, string]>();
  const [compareSide, setCompareSide] = useState<CompareSide>(0);
  const [dialog, setDialog] = useState<"shortcuts" | "transfer" | "batch" | "editor" | null>(null);
  const [shortcuts, setShortcuts] = useState(loadShortcuts);
  const [nameQuery, setNameQuery] = useState("");
  const [cameraQuery, setCameraQuery] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [grouping, setGrouping] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [playing, setPlaying] = useState(false);
  const [undoCount, setUndoCount] = useState(0);
  const undoStack = useRef<MarkChange[][]>([]);
  const [dragging, setDragging] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const panelPreferences = usePanelPreferences();
  const [notice, setNotice] = useState("");
  const geometry = useRef({ columns: 1, page: 10 });
  const workspace = useRef<HTMLElement>(null);
  const pendingWrites = useRef(Promise.resolve());
  const session = library?.session;
  const images = useMemo(() => session === undefined ? null : new LibraryImages(session), [session]);
  // Catalogue IDs stay fixed while culling marks change.
  const ids = useMemo(() => library?.photos.map((photo) => photo.id) ?? [], [session]);
  const metadataFilters = !!(cameraQuery.trim() || dateFrom || dateTo);
  const metadata = useLibraryAnalysis(session, ids, "metadata", metadataFilters);
  const signatures = useLibraryAnalysis(session, ids, "similarity", grouping);

  const counts = useMemo(() => {
    const result = { all: 0, pick: 0, reject: 0, none: 0, favorites: 0 };
    if (library) {
      result.all = library.photos.length;
      for (const photo of library.photos) {
        result[photo.marks.flag]++;
        if (photo.marks.rating >= 4) result.favorites++;
      }
    }
    return result;
  }, [library]);

  const filtered = useMemo(() => library?.photos.filter((photo) => {
    if (flag !== "all" && photo.marks.flag !== flag) return false;
    if (rating === "favorites" ? photo.marks.rating < 4 : rating >= 0 && photo.marks.rating !== rating) return false;
    const query = nameQuery.trim().toLocaleLowerCase();
    if (query && !photo.files.some((file) => file.name.toLocaleLowerCase().includes(query))) return false;
    if (metadataFilters) {
      const value = metadata.rows.get(photo.id)?.metadata;
      if (cameraQuery.trim() && !value?.camera?.toLocaleLowerCase().includes(cameraQuery.trim().toLocaleLowerCase())) return false;
      if (dateFrom || dateTo) {
        const date = value?.takenAt?.slice(0, 10);
        if (!date || dateFrom && date < dateFrom || dateTo && date > dateTo) return false;
      }
    }
    if (format === "all") return true;
    const [jpeg, raw] = fileKinds(photo);
    if (format === "both") return jpeg && raw;
    if (format === "jpeg") return jpeg && !raw;
    if (format === "raw") return raw && !jpeg;
    return photo.files.some((file) => file.kind === format);
  }) ?? [], [library, flag, rating, format, nameQuery, metadataFilters, metadata.rows, cameraQuery, dateFrom, dateTo]);
  const bursts = useBursts(filtered, signatures.rows, grouping);
  const visible = useMemo(() => mode === "grid" && grouping ? filtered.filter((photo) => {
    const leader = bursts.memberOf.get(photo.id);
    return !leader || photo.id === leader || expanded.has(leader);
  }) : filtered, [filtered, mode, grouping, bursts, expanded]);

  const focusIndex = visible.findIndex((photo) => photo.id === focus.id);
  const currentIndex = focusIndex >= 0 ? focusIndex : Math.min(focus.index, visible.length - 1);
  const current = visible[currentIndex];
  const selectedIds = selection.size ? filtered.filter((photo) => selection.has(photo.id)).map((photo) => photo.id) : [];
  const left = mode === "compare" ? library?.photos.find((photo) => photo.id === compareIds?.[0]) : undefined;
  const right = mode === "compare" ? library?.photos.find((photo) => photo.id === compareIds?.[1]) : undefined;
  const comparison: [Photo, Photo] | undefined = left && right ? [left, right] : undefined;
  const active = comparison?.[compareSide] ?? current;
  const transferIds = comparison ? [comparison[0].id, comparison[1].id]
    : selectedIds.length ? selectedIds : current ? [current.id] : [];
  const canCompare = visible.length >= 2 && selectedIds.length <= 2;
  const hasFilters = flag !== "all" || rating !== -1 || format !== "all" || !!nameQuery.trim() || metadataFilters;
  const inGrid = mode === "grid";
  const focused = focusMode && !inGrid && !!active;
  const showToolbar = panelPreferences.values.toolbar && !focused;
  const showLibraryPanel = !focused && panelPreferences.values[inGrid ? "libraryInGrid" : "libraryInViewer"];
  const showStatus = !focused && panelPreferences.values[inGrid ? "statusInGrid" : "statusInViewer"];
  const viewerPanels = focused ? { details: false, zoom: false, navigation: false } : panelPreferences.values;
  const panelControls = <ViewPanels grid={inGrid} focused={focused} preferences={panelPreferences}
    onFocusMode={() => { workspace.current?.focus(); setFocusMode((value) => !value); }} />;

  function clearFilters() {
    setFlag("all");
    setRating(-1);
    setFormat("all");
    setNameQuery("");
    setCameraQuery("");
    setDateFrom("");
    setDateTo("");
    setSelection(new Set());
  }

  function showLibrary(next: Library, preserve = false, photo?: OpenedPhoto) {
    setLibrary(next);
    const nextRecent = { folder: next.folder, recursive: next.recursive };
    setRecent(nextRecent);
    try {
      localStorage.setItem("pickframe.lastFolder", JSON.stringify(nextRecent));
    } catch {
      // Saving the photo library itself uses SQLite.
    }
    setFocus({ id: photo?.id ?? next.lastViewed ?? undefined, index: 0 });
    setOpenedPhoto(photo);
    setPlaying(false);
    setFocusMode(false);
    setExpanded(new Set());
    undoStack.current = [];
    setUndoCount(0);
    setSelection(new Set());
    setMode(photo ? "preview" : "grid");
    if (!preserve) clearFilters();
    if (next.skippedEntries) setNotice(`${plural(next.skippedEntries, "entry")} could not be read while scanning.`);
  }

  async function loadLibrary(folder: string, recursive: boolean, preserve = false) {
    await pendingWrites.current;
    showLibrary(await openLibrary(folder, recursive), preserve);
  }

  const handleDrop = useRef<(path: string) => Promise<void>>(async () => {});
  handleDrop.current = async (path) => {
    if (opening.current || dialog) return;
    opening.current = true;
    setLoading(true);
    setNotice("");
    try {
      await pendingWrites.current;
      const opened = await openPath(path);
      showLibrary(opened.library, false, opened.photo ?? undefined);
    } catch (error) {
      setNotice(readableError(error));
    } finally {
      opening.current = false;
      setLoading(false);
    }
  };
  useEffect(() => {
    if (!isTauri()) return;
    const listener = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "enter") setDragging(true);
      if (payload.type === "leave" || payload.type === "drop") setDragging(false);
      if (payload.type === "drop" && payload.paths[0]) void handleDrop.current(payload.paths[0]);
    });
    void listener.catch((error) => setNotice(readableError(error)));
    return () => { void listener.then((unlisten) => unlisten(), () => {}); };
  }, []);

  useEffect(() => {
    opening.current = true;
    setLoading(true);
    void openLaunchFile()
      .then((launch) => { if (launch) showLibrary(launch.library, false, launch.photo ?? undefined); })
      .catch((error) => setNotice(readableError(error)))
      .finally(() => {
        opening.current = false;
        setLoading(false);
      });
  }, []);

  async function openFolder(path?: Recent, preserve = false) {
    if (opening.current) return;
    opening.current = true;
    setLoading(true);
    setNotice("");
    try {
      if (path) {
        await loadLibrary(path.folder, path.recursive, preserve);
      } else {
        const folder = await chooseFolder("Open a photo folder", library?.folder ?? recent?.folder);
        if (folder) await loadLibrary(folder, library?.recursive ?? true);
      }
    } catch (error) {
      setNotice(readableError(error));
    } finally {
      setLoading(false);
      opening.current = false;
    }
  }

  const queueWrite = useCallback((write: () => Promise<void>) => {
    pendingWrites.current = pendingWrites.current.then(write).catch((error) => setNotice(readableError(error)));
  }, []);

  useEffect(() => {
    if (session === undefined || !active?.id) return;
    const id = active.id;
    queueWrite(() => rememberPhoto(session, id));
  }, [session, active?.id, queueWrite]);

  useEffect(() => {
    if (session !== undefined) workspace.current?.focus();
  }, [session]);

  function applyMarks(items: { id: string; marks: Marks }[]) {
    const byId = new Map(items.map(({ id, marks }) => [id, marks]));
    setLibrary((current) => current && current.session === session ? {
      ...current,
      photos: current.photos.map((photo) => {
        const marks = byId.get(photo.id);
        return marks ? { ...photo, marks } : photo;
      }),
    } : current);
  }

  function mark(photoIds: string[], patch: Partial<Marks>) {
    if (opening.current || session === undefined || !photoIds.length) return;
    queueWrite(async () => {
      const changes = await markPhotos(session, photoIds, patch);
      if (!changes.length) return;
      undoStack.current.push(changes);
      if (undoStack.current.length > 50) undoStack.current.shift();
      setUndoCount(undoStack.current.length);
      applyMarks(changes.map(({ id, after }) => ({ id, marks: after })));
    });
  }

  function undoMarks() {
    if (opening.current || session === undefined) return;
    queueWrite(async () => {
      const last = undoStack.current.at(-1);
      if (!last) return;
      const restore = last.map(({ id, before }) => ({ id, marks: before }));
      await restoreMarks(session, restore);
      undoStack.current.pop();
      setUndoCount(undoStack.current.length);
      applyMarks(restore);
    });
  }

  useEffect(() => {
    if (!playing || mode !== "preview" || dialog || loading || !current) return;
    const next = visible[currentIndex + 1];
    const timer = window.setTimeout(() => {
      if (!next) { setPlaying(false); return; }
      setFocus({ id: next.id, index: currentIndex + 1 });
      setOpenedPhoto(undefined);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [playing, mode, dialog, loading, current?.id, currentIndex, visible]);

  function toggleSlideshow() {
    if (!current || opening.current || mode === "compare") return;
    if (mode === "grid") setMode("preview");
    setPlaying((previous) => !previous);
    workspace.current?.focus();
  }

  function beginCompare() {
    if (!canCompare || !current || opening.current) return;
    const first = selectedIds[0] ?? current.id;
    const firstIndex = filtered.findIndex((photo) => photo.id === first);
    const second = selectedIds[1] ?? filtered[firstIndex + 1]?.id ?? filtered[firstIndex - 1].id;
    setCompareIds([first, second]);
    setCompareSide(first === current.id || second !== current.id ? 0 : 1);
    setMode("compare");
    setPlaying(false);
    workspace.current?.focus();
  }

  function comparisonNeighbor(delta: number) {
    if (!comparison) return;
    const index = visible.findIndex((photo) => photo.id === active?.id);
    const other = comparison[compareSide === 0 ? 1 : 0].id;
    const next = index === -1 && delta < 0 ? visible.length - 1 : index + delta;
    const candidate = visible[next];
    return candidate?.id === other ? visible[next + delta] : candidate;
  }

  function navigateComparison(delta: number) {
    const next = comparisonNeighbor(delta);
    if (!next || !comparison) return;
    setCompareIds(compareSide === 0 ? [next.id, comparison[1].id] : [comparison[0].id, next.id]);
  }

  function returnToGrid() {
    if (comparison && active) {
      const index = visible.findIndex((photo) => photo.id === active.id);
      if (index >= 0) setFocus({ id: active.id, index });
      setSelection(new Set(comparison.map((photo) => photo.id)));
    }
    setMode("grid");
    setPlaying(false);
    setFocusMode(false);
    workspace.current?.focus();
  }

  function goTo(index: number) {
    if (opening.current || !visible.length) return;
    const position = Math.max(0, Math.min(visible.length - 1, index));
    setFocus({ id: visible[position].id, index: position });
    setOpenedPhoto(undefined);
    setSelection(new Set());
  }

  function clickPhoto(index: number, event: React.MouseEvent<HTMLButtonElement>) {
    if (opening.current) return;
    const photo = visible[index];
    if (event.shiftKey) {
      const start = Math.min(index, Math.max(currentIndex, 0));
      const end = Math.max(index, currentIndex);
      setSelection(new Set(visible.slice(start, end + 1).map((photo) => photo.id)));
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      const next = new Set(selection);
      if (next.has(photo.id)) next.delete(photo.id);
      else next.add(photo.id);
      setSelection(next);
      setFocus({ id: photo.id, index });
      return;
    }
    goTo(index);
    setMode("preview");
  }

  function changeFlag(next: FlagFilter) {
    setFlag(next);
    if (rating === "favorites") setRating(-1);
    setSelection(new Set());
  }

  const reportGeometry = useCallback((columns: number, page: number) => {
    geometry.current = { columns, page };
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (dialog || loading || event.altKey || event.isComposing) return;
      const code = shortcutCode(event);
      if ((event.key === "Escape" && focused)
        || (code === "F11" && !inGrid && active && !Object.values(shortcuts).includes("F11"))) {
        event.preventDefault();
        if (!event.repeat) setFocusMode((value) => !value);
        workspace.current?.focus();
        return;
      }
      if (code === shortcuts.open && !event.repeat) {
        event.preventDefault();
        void openFolder();
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, select, textarea, [contenteditable=true]")) return;
      if (code === shortcuts.undo && !event.repeat) {
        event.preventDefault();
        undoMarks();
        return;
      }
      if (code === shortcuts.slideshow && !event.repeat && active && !comparison && !(code === "Space" && target?.closest("button, summary"))) {
        event.preventDefault();
        toggleSlideshow();
        return;
      }
      if (code === shortcuts.compare && !event.repeat && mode !== "compare" && canCompare) {
        event.preventDefault();
        beginCompare();
        return;
      }
      if (active && !event.repeat) {
        const keyFlags = [["pick", "pick"], ["reject", "reject"], ["clear", "none"]] as const;
        const match = keyFlags.find(([action]) => shortcuts[action] === code);
        if (match) {
          event.preventDefault();
          mark(mode === "grid" && selectedIds.length ? selectedIds : [active.id], { flag: match[1] });
          return;
        }
      }
      if (event.key === "Escape" && mode !== "grid") {
        event.preventDefault();
        returnToGrid();
        return;
      }
      if (!active) return;
      if (comparison && [shortcuts.left, shortcuts.right, shortcuts.up, shortcuts.down].some((key) => key === code)) {
        event.preventDefault();
        if (target?.closest("button")) workspace.current?.focus();
        if (code === shortcuts.left || code === shortcuts.right) setCompareSide(code === shortcuts.left ? 0 : 1);
        else navigateComparison(code === shortcuts.up ? -1 : 1);
        return;
      }
      const { columns, page } = geometry.current;
      const vertical = mode === "grid" ? columns : 1;
      const next: Record<string, number> = {
        [shortcuts.left]: currentIndex - 1, [shortcuts.right]: currentIndex + 1,
        [shortcuts.up]: currentIndex - vertical, [shortcuts.down]: currentIndex + vertical,
        [shortcuts.first]: 0, [shortcuts.last]: visible.length - 1,
        [shortcuts.previousPage]: currentIndex - page, [shortcuts.nextPage]: currentIndex + page,
      };
      const stars = ([0, 1, 2, 3, 4, 5] as const).find((rating) => code === shortcuts[`rate${rating}`]);
      if (!comparison && code && Object.hasOwn(next, code)) {
        event.preventDefault();
        if (target?.closest("button")) target.blur();
        goTo(next[code]);
      } else if (code === shortcuts.preview && mode === "grid" && !(code === "Enter" && target?.closest("button, summary"))) {
        event.preventDefault();
        setMode("preview");
      } else if (stars !== undefined && !event.repeat) {
        event.preventDefault();
        mark(mode === "grid" && selectedIds.length ? selectedIds : [active.id], { rating: stars });
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function runTransfer(scope: "selected" | "visible", destination: string, choice: FileChoice, transferMode: TransferMode) {
    if (!library) throw new Error("Open a photo folder first");
    await pendingWrites.current;
    const ids = scope === "selected" ? transferIds : filtered.map((photo) => photo.id);
    const report = await transferPhotos(library.session, ids, destination, choice, transferMode);
    if (report.moved > 0) {
      try {
        await loadLibrary(library.folder, library.recursive, true);
      } catch (error) {
        setNotice(`Could not refresh the folder after moving files. ${readableError(error)}`);
      }
    }
    return report;
  }

  async function runXmp(scope: "selected" | "visible", destination: string | null) {
    if (session === undefined) throw new Error("Open a photo folder first");
    await pendingWrites.current;
    return exportXmp(session, scope === "selected" ? transferIds : filtered.map((photo) => photo.id), destination);
  }

  function updateShortcuts(value: ShortcutMap) {
    setShortcuts(value);
    try { localStorage.setItem("pickframe.shortcuts", JSON.stringify(value)); } catch {}
  }

  return (
    <div className={`app-shell ${showToolbar ? "" : "without-toolbar"} ${showLibraryPanel ? "" : "without-library"} ${inGrid ? "" : "viewer-shell"} ${focused ? "focus-shell" : ""}`}>
      {showToolbar && <header className="app-header">
        <div className="brand"><img src={brandIcon} alt="" /><span>PickFrame</span></div>
        <div className="header-actions">
          <button type="button" className="icon-button" title="Keyboard shortcuts" aria-label="Keyboard shortcuts" onClick={() => setDialog("shortcuts")}><Keyboard size={20} /></button>
          <button type="button" className="primary-button" disabled={loading} onClick={() => void openFolder()}>
            {loading ? <LoaderCircle className="spin" size={17} /> : <FolderOpen size={17} />}
            <span>Open folder</span>
          </button>
        </div>
      </header>}

      {showLibraryPanel && <aside className="sidebar" aria-label="Library navigation">
        <div className="sidebar-section">
          <h2>Library</h2>
          {([
            ["all", "All photos", Images],
            ["pick", "Picks", Flag],
            ["reject", "Rejects", X],
            ["none", "Unflagged", ImageIcon],
          ] as const).map(([id, label, Icon]) => (
            <button type="button" key={id}
              className={`nav-item ${flag === id && rating !== "favorites" ? "active" : ""}`}
              aria-pressed={flag === id && rating !== "favorites"}
              disabled={!library || loading}
              onClick={() => changeFlag(id)}
            ><Icon size={16} /><span>{label}</span>{library && <span className="nav-count">{counts[id].toLocaleString()}</span>}</button>
          ))}
          <button type="button" className={`nav-item ${rating === "favorites" ? "active" : ""}`}
            aria-pressed={rating === "favorites"} disabled={!library || loading}
            onClick={() => { clearFilters(); setRating("favorites"); }}>
            <Star size={16} /><span>Favorites</span>{library && <span className="nav-count">{counts.favorites.toLocaleString()}</span>}
          </button>
        </div>
        <div className="sidebar-section sidebar-filters">
          <h2><ListFilter size={14} /> Filters</h2>
          <label className="filter-field">
            <span>Filename</span>
            <input type="search" aria-label="Search filename" value={nameQuery} disabled={!library}
              onChange={(event) => { setNameQuery(event.target.value); setSelection(new Set()); }} />
          </label>
          <label className="filter-field">
            <span><Star size={15} /> Rating</span>
            <select aria-label="Filter by rating" disabled={!library || loading} value={rating} onChange={(event) => {
              setRating(event.target.value === "favorites" ? "favorites" : Number(event.target.value)); setSelection(new Set());
            }}>
              <option value={-1}>Any rating</option>
              <option value={0}>Unrated</option>
              <option value="favorites">4 stars and up</option>
              {[5, 4, 3, 2, 1].map((stars) => <option value={stars} key={stars}>{stars} {stars === 1 ? "star" : "stars"}</option>)}
            </select>
          </label>
          {library && (
            <details className="advanced-filters">
              <summary>Camera and date</summary>
              <label className="filter-field"><span>Camera</span>
                <input type="search" value={cameraQuery} onChange={(event) => { setCameraQuery(event.target.value); setSelection(new Set()); }} />
              </label>
              <label className="filter-field"><span>From</span>
                <input type="date" value={dateFrom} onChange={(event) => { setDateFrom(event.target.value); setSelection(new Set()); }} />
              </label>
              <label className="filter-field"><span>To</span>
                <input type="date" value={dateTo} onChange={(event) => { setDateTo(event.target.value); setSelection(new Set()); }} />
              </label>
            </details>
          )}
          <label className="filter-field">
            <span><ImageIcon size={15} /> Format</span>
            <select aria-label="Filter by format" disabled={!library || loading} value={format} onChange={(event) => {
              setFormat(event.target.value as FormatFilter); setSelection(new Set());
            }}>
              <option value="all">Any format</option>
              <option value="both">JPEG + RAW pairs</option>
              <option value="jpeg">JPEG only</option>
              <option value="raw">RAW only</option>
              {otherImageFormats.map((kind) => <option key={kind} value={kind}>{kind.toUpperCase()}</option>)}
            </select>
          </label>
          {hasFilters && <button type="button" className="text-button" onClick={clearFilters}>Clear filters</button>}
        </div>
        {library && (
          <section className="sidebar-folder" aria-label="Folder options">
            <div className="current-folder" title={library.folder}><Folder size={17} /><span>{library.name}</span></div>
            <label className="checkbox-field">
              <input type="checkbox" checked={library.recursive} disabled={loading} onChange={(event) => {
                void openFolder({ folder: library.folder, recursive: event.target.checked }, true);
              }} />
              Include subfolders
            </label>
          </section>
        )}
      </aside>}

      <main className="workspace" ref={workspace} tabIndex={-1}>
        {!focused && <div className="workspace-header">
          <div className="workspace-title">
            {mode !== "grid" && active ? (
              <>
                <button type="button" className="breadcrumb" onClick={returnToGrid}><Grid2X2 size={16} /> Grid</button>
                <ChevronRight className="crumb-chevron" size={15} />
                <h1 title={comparison ? "Compare" : active.name}>{comparison ? "Compare" : active.name}</h1>
              </>
            ) : <h1 title={library?.folder}>{library?.name ?? "Photo library"}</h1>}
          </div>
          <div className="workspace-actions">
            {!showToolbar && <>
              <button type="button" className="icon-button" aria-label="Open folder" title="Open folder"
                disabled={loading} onClick={() => void openFolder()}><FolderOpen size={17} /></button>
              <button type="button" className="icon-button" aria-label="Keyboard shortcuts" title="Keyboard shortcuts"
                onClick={() => setDialog("shortcuts")}><Keyboard size={18} /></button>
            </>}
            {library && mode === "grid" && visible.length > 0 && (
              <label className="grid-scale" title="Thumbnail size">
                <Grid2X2 size={16} />
                <input type="range" min={145} max={320} step={15} value={cardWidth} aria-label="Thumbnail size" onChange={(event) => setCardWidth(Number(event.target.value))} />
              </label>
            )}
            {library && <button type="button" className="icon-button" aria-label="Refresh folder" title="Refresh folder" disabled={loading} onClick={() => void openFolder(library, true)}><RefreshCw size={17} /></button>}
            {library && mode === "grid" && <button type="button" className={`icon-button ${grouping ? "tool-active" : ""}`}
              aria-label="Group similar photos" title="Group similar photos" aria-pressed={grouping}
              onClick={() => setGrouping((value) => !value)}><Layers size={18} /></button>}
            {library && mode !== "compare" && <button type="button" className="icon-button" disabled={!current}
              title={playing ? "Pause slideshow" : "Play slideshow"} aria-label={playing ? "Pause slideshow" : "Play slideshow"}
              onClick={toggleSlideshow}>{playing ? <Pause size={17} /> : <Play size={17} />}</button>}
            {mode === "preview" && current && <button type="button" className="icon-button"
              aria-label="Edit image" title="Edit image" onClick={() => setDialog("editor")}><SlidersHorizontal size={17} /></button>}
            {!!undoCount && <button type="button" className="icon-button" aria-label="Undo marks" title="Undo marks"
              onClick={undoMarks}><Undo2 size={17} /></button>}
            {mode === "grid" && selectedIds.length > 1 && <button type="button" className="icon-button"
              aria-label="Mark selected" title="Mark selected" onClick={() => setDialog("batch")}><Flag size={17} /></button>}
            {library && mode !== "compare" && (
              <button type="button" className="secondary-button" disabled={loading || !canCompare}
                title="Compare two photos" onClick={beginCompare}><Columns2 size={16} /> Compare</button>
            )}
            <button type="button" className="secondary-button export-button" disabled={loading || !active} onClick={() => setDialog("transfer")}>
              <ArrowDownToLine size={17} /> Export
            </button>
            {panelControls}
          </div>
        </div>}

        {notice && <div className="notice" role="alert"><CircleAlert size={18} /><span>{notice}</span><button type="button" className="icon-button" aria-label="Dismiss message" onClick={() => setNotice("")}><X size={17} /></button></div>}
        <div className="workspace-content">
          {focused && <div className="focus-panel-controls">{panelControls}</div>}
          {dragging && <div className="drop-indicator">Drop a photo or folder to open it</div>}
          {loading && <div className="busy-indicator" role="status"><LoaderCircle className="spin" size={16} /> Opening folder…</div>}
          {!library ? (
            <div className="empty-state">
              <div className="empty-icon"><Images size={31} strokeWidth={1.5} /></div>
              <h2>Open a photo folder</h2>
              <p>Browse photos and images, then use flags and stars to make your picks.</p>
              <button type="button" className="primary-button" disabled={loading} onClick={() => void openFolder()}><FolderOpen size={17} /> Choose folder</button>
              {recent && <button type="button" className="text-button recent-button" title={recent.folder} disabled={loading} onClick={() => void openFolder(recent)}>Reopen {recent.folder.split(/[\\/]/).filter(Boolean).at(-1) ?? recent.folder}</button>}
            </div>
          ) : comparison && images ? (
            <Compare panels={viewerPanels} session={library.session} images={images} photos={comparison} active={compareSide} onActivate={setCompareSide}
              onMark={(id, patch) => mark([id], patch)} onNavigate={navigateComparison} canNavigate={(delta) => !!comparisonNeighbor(delta)} />
          ) : !current ? (
            <div className="empty-state">
              <div className="empty-icon">{hasFilters ? <ListFilter size={29} /> : <Folder size={29} />}</div>
              <h2>{metadataFilters && metadata.done < ids.length && !metadata.error ? "Searching photo metadata…" : hasFilters ? "No photos match these filters" : "No photos in this folder"}</h2>
              <p>{hasFilters ? "Change your filters to see more photos." : "Choose a folder containing supported images."}</p>
              {hasFilters && <button type="button" className="secondary-button" onClick={clearFilters}>Clear filters</button>}
            </div>
          ) : images && (
            mode === "preview"
              ? <Preview
                  key={`${session}:${current.id}`}
                  panels={viewerPanels}
                  editing={dialog === "editor"}
                  onCloseEditor={() => setDialog(null)}
                  session={library.session}
                  folder={library.folder}
                  initialFile={openedPhoto?.id === current.id ? openedPhoto.file : 0}
                  images={images}
                  photo={current}
                  index={currentIndex}
                  total={visible.length}
                  onMark={(patch) => mark([current.id], patch)}
                  onNavigate={(delta) => goTo(currentIndex + delta)}
                />
              : <PhotoGrid
                  key={session}
                  images={images}
                  photos={visible}
                  activeId={current.id}
                  activeIndex={currentIndex}
                  selection={selection}
                  cardWidth={cardWidth}
                  onPhotoClick={clickPhoto}
                  onGeometry={reportGeometry}
                  groups={bursts.groups}
                  expanded={expanded}
                  onToggleGroup={(id) => setExpanded((previous) => {
                    const next = new Set(previous);
                    if (next.has(id)) next.delete(id);
                    else next.add(id);
                    return next;
                  })}
                />
          )}
        </div>
        {showStatus && <footer className="status-bar" aria-label="Status bar">
          <div aria-live="polite">
            {library ? (
              <><span>{hasFilters ? `${filtered.length.toLocaleString()} of ${plural(counts.all, "photo")}` : plural(counts.all, "photo")}</span>
              {selectedIds.length > 0 && <span className="status-selection">{selectedIds.length.toLocaleString()} selected</span>}</>
            ) : null}
          </div>
          <div className="status-hints">
            {grouping && <span title={signatures.error}>{signatures.error ? "Grouping paused" : signatures.done < ids.length
              ? `Analysing ${signatures.done}/${ids.length}` : plural(bursts.groups.size, "series")}</span>}
            {metadataFilters && metadata.done < ids.length && <span title={metadata.error}>{metadata.error ? "Search paused" : `Metadata ${metadata.done}/${ids.length}`}</span>}
            {playing && <span>Slideshow</span>}
          </div>
        </footer>}
      </main>

      {dialog === "shortcuts" && <ShortcutsDialog value={shortcuts} onChange={updateShortcuts} onClose={() => setDialog(null)} />}
      {dialog === "transfer" && <TransferDialog selectedCount={transferIds.length} visibleCount={filtered.length}
        onClose={() => setDialog(null)} onTransfer={runTransfer} onXmp={runXmp} />}
      {dialog === "batch" && <BatchDialog count={selectedIds.length} onClose={() => setDialog(null)}
        onApply={(patch) => { mark(selectedIds, patch); setDialog(null); }} />}
    </div>
  );
}
