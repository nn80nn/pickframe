import { useId, useRef, useState } from "react";
import {
  ChevronLeft, ChevronRight, CircleOff, ImageOff, LoaderCircle, Maximize, Minus, Plus, Star,
} from "lucide-react";
import { chooseFolder, colors, type LibraryImages, type Marks, type Photo, readableError } from "./api";
import { useElementSize, usePhotoImage } from "./hooks";
import { FlagIcon } from "./PhotoGrid";
import { PhotoDetails } from "./PhotoDetails";
import { type Adjustments, defaultAdjustments, exportAdjusted, readAdjustments, saveAdjustments } from "./adjustments";
import { type ViewerPanels } from "./ViewPanels";
import { ImageEditor } from "./ImageEditor";

interface PreviewProps {
  initialFile: number;
  session: number;
  folder: string;
  images: LibraryImages;
  photo: Photo;
  index: number;
  total: number;
  panels: ViewerPanels;
  editing: boolean;
  onCloseEditor: () => void;
  onMark: (patch: Partial<Marks>) => void;
  onNavigate: (delta: number) => void;
}

export function Preview({ images, photo, index, total, onMark, onNavigate, initialFile, session, folder, panels, editing, onCloseEditor }: PreviewProps) {
  const [file, setFile] = useState(initialFile);
  const [rawSource, setRawSource] = useState<"developed" | "camera">("developed");
  const isRaw = photo.files[file].kind === "raw";
  const source = isRaw ? rawSource : "developed";
  const [adjustments, setAdjustments] = useState(() => readAdjustments(folder, photo.id));
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  function adjust(value: Adjustments) {
    setAdjustments(value);
    saveAdjustments(folder, photo.id, value);
  }
  async function saveJpeg() {
    setSaving(true);
    setSaveMessage("");
    try {
      const destination = await chooseFolder("Save adjusted JPEG");
      if (!destination) return;
      const path = await exportAdjusted(session, photo.id, file, destination, adjustments);
      setSaveMessage(`Saved ${path.split(/[\\/]/).at(-1)}`);
    } catch (error) {
      setSaveMessage(readableError(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={`preview-layout ${panels.details ? "" : "without-inspector"}`}>
      <div className="preview-main">
        <PhotoViewer images={images} photo={photo} file={file} key={`${file}:${source}`} adjustments={adjustments}
          showZoom={panels.zoom} imageSize={source === "camera" ? "camera" : "full"} />
        {panels.navigation && <div className="preview-navigation">
          <button type="button" className="icon-button" disabled={index <= 0} onClick={() => onNavigate(-1)} aria-label="Previous photo"><ChevronLeft size={19} /></button>
          <span>{index + 1} / {total.toLocaleString()}</span>
          <button type="button" className="icon-button" disabled={index >= total - 1} onClick={() => onNavigate(1)} aria-label="Next photo"><ChevronRight size={19} /></button>
        </div>}
      </div>
      {panels.details && <PhotoInspector session={session} photo={photo} file={file} onFileChange={setFile} onMark={onMark} imageSize={source === "camera" ? "camera" : "full"}>
        {isRaw && <div className="inspector-section">
          <label className="raw-source">RAW rendering
            <select value={source} onChange={(event) => {
              setRawSource(event.target.value === "camera" ? "camera" : "developed");
              setSaveMessage("");
            }}>
              <option value="developed">Developed RAW</option>
              <option value="camera">Camera preview</option>
            </select>
          </label>
        </div>}
        <div className="inspector-section">
          <details>
            <summary>Preview adjustments</summary>
            {([
              ["exposure", "Exposure (EV)", -3, 3, 0.1],
              ["warmth", "White balance", -100, 100, 1],
              ["crop", "Crop border (%)", 0, 35, 1],
            ] as const).map(([field, label, min, max, step]) => (
              <label className="adjustment-control" key={field}>
                <span>{label}</span><output>{adjustments[field]}</output>
                <input type="range" aria-label={label} min={min} max={max} step={step} value={adjustments[field]}
                  onChange={(event) => adjust({ ...adjustments, [field]: Number(event.target.value) })} />
              </label>
            ))}
            <button type="button" className="text-button" onClick={() => adjust(defaultAdjustments)}>Reset adjustments</button>
            {source === "developed" && <button type="button" className="text-button" disabled={saving} onClick={() => void saveJpeg()}>Export adjusted JPEG</button>}
            {saveMessage && <p className="inspector-note" role="status">{saveMessage}</p>}
          </details>
        </div>
      </PhotoInspector>}
      {editing && <ImageEditor session={session} images={images} photo={photo} file={file} source={source}
        adjustments={adjustments} onClose={onCloseEditor} />}
    </div>
  );
}

export function PhotoInspector({ session, photo, file, onFileChange, onMark, children, imageSize = "full" }: {
  session: number; photo: Photo; file: number; onFileChange: (file: number) => void;
  onMark: (patch: Partial<Marks>) => void; children?: React.ReactNode; imageSize?: "full" | "camera";
}) {
  return (
    <aside className="inspector" aria-label="Photo details">
      <div className="inspector-section photo-detail">
        <h2 title={photo.name}>{photo.name}</h2>
        {photo.directory && <p title={photo.directory}>{photo.directory}</p>}
        <div className="versions" aria-label="Photo variants">
          {photo.files.map((variant, index) => (
            <button type="button"
              key={variant.name}
              title={variant.name}
              className={index === file ? "variant active" : "variant"}
              aria-pressed={index === file}
              onClick={() => onFileChange(index)}
            >{variant.name.split(".").at(-1)?.toUpperCase()}</button>
          ))}
        </div>
        <p className="detail-filename" title={photo.files[file].name}>{photo.files[file].name}</p>
      </div>
      <div className="inspector-section">
        <h3>Rating</h3>
        <div className="star-picker" aria-label="Rating">
          {[1, 2, 3, 4, 5].map((rating) => (
            <button type="button"
              key={rating}
              className={photo.marks.rating >= rating ? "star-set" : ""}
              aria-pressed={photo.marks.rating === rating}
              aria-label={`Rate ${rating} ${rating === 1 ? "star" : "stars"}`}
              title={`Rate ${rating} ${rating === 1 ? "star" : "stars"}`}
              onClick={() => onMark({ rating: photo.marks.rating === rating ? 0 : rating })}
            ><Star size={21} fill={photo.marks.rating >= rating ? "currentColor" : "none"} /></button>
          ))}
        </div>
      </div>
      <div className="inspector-section">
        <h3>Flag</h3>
        <div className="flag-picker" aria-label="Flag">
          {([
            ["pick", "Pick"],
            ["reject", "Reject"],
            ["none", "Clear"],
          ] as const).map(([flag, label]) => (
            <button type="button"
              key={flag}
              className={photo.marks.flag === flag ? `active flag-${flag}` : ""}
              title={label}
              aria-pressed={photo.marks.flag === flag}
              onClick={() => onMark({ flag })}
            ><FlagIcon flag={flag} />{label}</button>
          ))}
        </div>
      </div>
      <div className="inspector-section">
        <h3>Color label</h3>
        <div className="color-picker" aria-label="Color label">
          {colors.map((color) => (
            <button type="button"
              key={color}
              aria-label={color === "none" ? "Clear color label" : `${color} label`}
              aria-pressed={photo.marks.color === color}
              title={color === "none" ? "Clear color label" : color}
              className={`color-option ${photo.marks.color === color ? "active" : ""}`}
              onClick={() => onMark({ color })}
            >{color === "none" ? <CircleOff size={16} /> : <span className={`color-dot color-${color}`} />}</button>
          ))}
        </div>
      </div>
      <PhotoDetails key={`${session}:${photo.id}:${file}`} session={session} id={photo.id} file={file} imageSize={imageSize} />
      {children}
    </aside>
  );
}

export interface ViewPosition {
  zoom: number | "fill" | null;
  pan: { x: number; y: number };
}

export const fittedView: ViewPosition = { zoom: null, pan: { x: 0, y: 0 } };

export function PhotoViewer({ images, photo, file, position, onPositionChange, adjustments = defaultAdjustments, showZoom, imageSize = "full" }: {
  images: LibraryImages;
  photo: Photo;
  file: number;
  position?: ViewPosition;
  onPositionChange?: React.Dispatch<React.SetStateAction<ViewPosition>>;
  adjustments?: Adjustments;
  showZoom: boolean;
  imageSize?: "full" | "camera";
}) {
  const primary = usePhotoImage(images, photo.id, file, imageSize);
  // For a pair, the grid's JPEG thumbnail supplies an immediate preview during RAW decoding.
  const placeholder = usePhotoImage(images, photo.id, 0, "thumbnail");
  const [displayError, setDisplayError] = useState<string>();
  const [native, setNative] = useState({ width: 0, height: 0 });
  const [localPosition, setLocalPosition] = useState(fittedView);
  const { zoom, pan } = position ?? localPosition;
  const setPosition = onPositionChange ?? setLocalPosition;
  const filterId = useId();
  const exposure = 2 ** adjustments.exposure;
  const warmth = adjustments.warmth / 400;
  const useFilter = !!(adjustments.exposure || adjustments.warmth);
  const imageEffects = {
    filter: useFilter ? `url(#${filterId})` : undefined,
    clipPath: adjustments.crop ? `inset(${adjustments.crop}%)` : undefined,
  };
  const drag = useRef<{ pointer: number; x: number; y: number; panX: number; panY: number }>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const { width, height } = useElementSize(viewport);
  const fit = native.width && native.height
    ? Math.max(0.01, Math.min(width / native.width, height / native.height))
    : 1;
  const fill = native.width && native.height
    ? Math.max(0.01, width / native.width, height / native.height)
    : 1;
  const scale = zoom === "fill" ? fill : zoom ?? fit;
  const maxX = Math.max(0, (native.width * scale - width) / 2);
  const maxY = Math.max(0, (native.height * scale - height) / 2);
  const clamp = (value: number, max: number) => Math.min(max, Math.max(-max, value));
  const panX = clamp(pan.x * native.width * scale, maxX);
  const panY = clamp(pan.y * native.height * scale, maxY);
  const error = displayError ?? primary.error;
  const showingFull = !!primary.url && !displayError;
  const image = showingFull ? primary.url : imageSize === "camera" && error ? undefined : placeholder.url;
  const isOtherImage = !["jpeg", "raw"].includes(photo.files[file].kind);
  const limitZoom = (value: number) => Math.max(Math.min(fit, 0.1), Math.min(Math.max(4, fill), value));
  const changeZoom = (factor: number) => {
    if (!native.width || !showingFull) return;
    setPosition((current) => {
      const currentScale = current.zoom === "fill" ? fill : current.zoom ?? fit;
      return { ...current, zoom: limitZoom(currentScale * factor) };
    });
  };
  const reset = (zoom: ViewPosition["zoom"]) => {
    setPosition({ zoom, pan: fittedView.pan });
  };

  return (
    <>
      {showZoom && <div className="zoom-toolbar" aria-label="Zoom controls">
        <button type="button" className="icon-button" title="Zoom out" aria-label="Zoom out" disabled={!native.width || !showingFull} onClick={() => changeZoom(0.8)}><Minus size={17} /></button>
        <span className="zoom-level">{native.width && showingFull ? `${Math.round(scale * 100)}%` : "—"}</span>
        <button type="button" className="icon-button" title="Zoom in" aria-label="Zoom in" disabled={!native.width || !showingFull} onClick={() => changeZoom(1.25)}><Plus size={17} /></button>
        <span className="toolbar-divider" />
        <button type="button" className={`zoom-mode ${zoom === null ? "active" : ""}`} title="Fit to window" aria-pressed={zoom === null} onClick={() => reset(null)}><Maximize size={14} /> Fit</button>
        <button type="button" className={`zoom-mode ${zoom === "fill" ? "active" : ""}`} title="Fill the photo area" aria-pressed={zoom === "fill"} onClick={() => reset("fill")}>Fill</button>
        <button type="button" className={`zoom-mode ${zoom === 1 ? "active" : ""}`} disabled={!native.width || !showingFull} title="Actual size" aria-pressed={zoom === 1} onClick={() => reset(1)}>1:1</button>
      </div>}
      <div
        ref={viewport}
        className={`viewfinder ${showingFull && (maxX > 0 || maxY > 0) ? "pannable" : ""}`}
        onWheel={(event) => changeZoom(event.deltaY < 0 ? 1.12 : 1 / 1.12)}
        onDoubleClick={() => { if (native.width && showingFull) reset(zoom === null ? 1 : null); }}
        onPointerDown={(event) => {
          if (event.button !== 0 || !showingFull || (!maxX && !maxY)) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            pointer: event.pointerId, x: event.clientX, y: event.clientY,
            panX, panY,
          };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start || start.pointer !== event.pointerId) return;
          const x = clamp(start.panX + event.clientX - start.x, maxX) / (native.width * scale);
          const y = clamp(start.panY + event.clientY - start.y, maxY) / (native.height * scale);
          setPosition((current) => ({
            ...current,
            pan: { x: maxX ? x : current.pan.x, y: maxY ? y : current.pan.y },
          }));
        }}
        onLostPointerCapture={() => { drag.current = null; }}
      >
        {useFilter && (
          <svg width="0" height="0" className="image-effect-definitions" aria-hidden="true">
            <filter id={filterId} colorInterpolationFilters="linearRGB">
              <feComponentTransfer>
                <feFuncR type="linear" slope={exposure * (1 + warmth)} />
                <feFuncG type="linear" slope={exposure} />
                <feFuncB type="linear" slope={exposure * (1 - warmth)} />
              </feComponentTransfer>
            </filter>
          </svg>
        )}
        {image && (
          <img
            className={`${showingFull && native.width ? "full-photo" : "preview-placeholder-img"}${isOtherImage ? " image-transparency" : ""}`}
            src={image}
            alt={photo.files[file].name}
            draggable={false}
            style={showingFull && native.width ? {
              ...imageEffects,
              width: native.width * scale,
              height: native.height * scale,
              transform: `translate(calc(-50% + ${panX}px), calc(-50% + ${panY}px))`,
            } : imageEffects}
            onLoad={(event) => {
              if (showingFull) setNative({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight });
            }}
            onError={() => { if (showingFull) setDisplayError("The preview could not be displayed"); }}
          />
        )}
        {!primary.url && !error && (
          <div className="preview-message" role="status"><LoaderCircle className="spin" size={17} />{photo.files[file].kind === "raw" ? "Decoding RAW…" : "Loading preview…"}</div>
        )}
        {error && <div className="preview-message preview-error" role="status"><ImageOff size={18} /><span>{error}</span></div>}
      </div>
    </>
  );
}
