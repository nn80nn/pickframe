import { useId, useRef, useState, type PointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowDownToLine, FlipHorizontal, FolderOpen, ImageOff, LoaderCircle, RotateCcw, RotateCw } from "lucide-react";
import { type Adjustments } from "./adjustments";
import { chooseFolder, readableError, type ImageResult, type LibraryImages, type Photo } from "./api";
import { Modal } from "./Dialogs";
import { useElementSize, usePhotoImage } from "./hooks";
import {
  clamp, type Corner, type Crop, type Dimensions, dragCrop, fitCrop, flipCrop, fullCrop, normalize, pixels, rotateCrop,
} from "./editorCrop";
import "./editor.css";

type Source = "developed" | "camera";
type Format = "jpeg" | "png" | "webp";
type EditReport = Dimensions & { path: string; bytes: number };
type CropDraft = Partial<Record<keyof Crop, string>>;
type Drag = { pointer: number; handle: Corner | "move"; x: number; y: number; crop: Crop };

interface ImageEditorProps {
  session: number;
  images: LibraryImages;
  photo: Photo;
  file: number;
  source: Source;
  adjustments: Adjustments;
  onClose: () => void;
}

const aspectPresets = {
  free: "Free", original: "Original", "1:1": "1:1", "3:2": "3:2", "2:3": "2:3",
  "4:3": "4:3", "3:4": "3:4", "16:9": "16:9", "9:16": "9:16",
};
type Aspect = keyof typeof aspectPresets;
const cropFields = { x: "X", y: "Y", width: "Width", height: "Height" } as const;
const corners = { nw: "Top left", ne: "Top right", sw: "Bottom left", se: "Bottom right" } as const;
const number = new Intl.NumberFormat();
// Keep these in sync with the native encoder and resize limits.
const maxEdge = 32_768;
const maxWebpEdge = 16_384;
const maxPixels = 64_000_000;
const maxScratchPixels = 33_554_432;

function cropRatio(aspect: Aspect, image: Dimensions) {
  if (aspect === "free") return null;
  if (aspect === "original") return 1;
  const [width, height] = aspect.split(":").map(Number);
  return (width * image.height) / (height * image.width);
}

function readCrop(crop: Crop, draft: CropDraft, image: Dimensions): Crop | null {
  const x = draft.x === undefined ? crop.x : parseInteger(draft.x);
  const y = draft.y === undefined ? crop.y : parseInteger(draft.y);
  const width = draft.width === undefined ? crop.width : parseInteger(draft.width);
  const height = draft.height === undefined ? crop.height : parseInteger(draft.height);
  if (x === null || y === null || width === null || height === null
    || x < 0 || y < 0 || width < 1 || height < 1 || x + width > image.width || y + height > image.height) return null;
  return { x, y, width, height };
}

function parseInteger(value: string) {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function outputDimensions(crop: Dimensions, widthInput: string, heightInput: string): Dimensions | null {
  const width = widthInput === "" ? undefined : parseInteger(widthInput);
  const height = heightInput === "" ? undefined : parseInteger(heightInput);
  if (width === null || height === null || (width ?? 1) < 1 || (height ?? 1) < 1) return null;
  if (width === undefined && height === undefined) return { width: crop.width, height: crop.height };
  return {
    width: width ?? Math.max(1, Math.round((height ?? crop.height) * crop.width / crop.height)),
    height: height ?? Math.max(1, Math.round((width ?? crop.width) * crop.height / crop.width)),
  };
}

export function ImageEditor(props: ImageEditorProps) {
  const { session, images, photo, file, source } = props;
  const preview = usePhotoImage(images, photo.id, file, source === "camera" ? "camera" : "full");
  return <EditorDialog key={`${session}:${photo.id}:${file}:${source}`} {...props} preview={preview} />;
}

function EditorDialog({ session, photo, file, source, adjustments, onClose, preview }: ImageEditorProps & {
  preview: ImageResult;
}) {
  const [native, setNative] = useState<Dimensions>();
  const [displayError, setDisplayError] = useState(false);
  const [crop, setCrop] = useState<Crop>(() => {
    const inset = adjustments.crop / 100;
    return { x: inset, y: inset, width: 1 - 2 * inset, height: 1 - 2 * inset };
  });
  const [draft, setDraft] = useState<CropDraft>({});
  const [aspect, setAspect] = useState<Aspect>("free");
  const [rotation, setRotation] = useState(0);
  const [flipHorizontal, setFlipHorizontal] = useState(false);
  const [widthInput, setWidth] = useState("");
  const [heightInput, setHeight] = useState("");
  const [linked, setLinked] = useState(true);
  const [resizeAnchor, setResizeAnchor] = useState<keyof Dimensions>("width");
  const [format, setFormat] = useState<Format>("jpeg");
  const [jpegQuality, setJpegQuality] = useState(95);
  const [pngCompression, setPngCompression] = useState(50);
  const [exposure, setExposure] = useState(adjustments.exposure);
  const [warmth, setWarmth] = useState(adjustments.warmth);
  const [destination, setDestination] = useState("");
  const [pending, setPending] = useState<"folder" | "export" | null>(null);
  const [error, setError] = useState("");
  const [report, setReport] = useState<EditReport>();

  const stage = useRef<HTMLDivElement>(null);
  const stageSize = useElementSize(stage);
  const drag = useRef<Drag>(null);
  const filterId = useId();
  const turned = rotation % 2 !== 0;
  const image = native && (turned ? { width: native.height, height: native.width } : native);
  const scale = image ? Math.min(stageSize.width / image.width, stageSize.height / image.height) : 0;
  const baseCrop = image ? pixels(crop, image) : null;
  const editedCrop = image && baseCrop ? readCrop(baseCrop, draft, image) : null;
  const shownCrop = image && editedCrop ? normalize(editedCrop, image) : crop;
  const derivedWidth = linked && resizeAnchor === "height";
  const derivedHeight = linked && resizeAnchor === "width";
  const output = editedCrop && outputDimensions(editedCrop, derivedWidth ? "" : widthInput, derivedHeight ? "" : heightInput);
  const sizeLimit = format === "webp" ? maxWebpEdge : maxEdge;
  let resizeError = "";
  if (editedCrop && !output) resizeError = "Enter positive whole-pixel output dimensions.";
  if (output && editedCrop) {
    if (output.width > sizeLimit || output.height > sizeLimit || output.width * output.height > maxPixels) {
      resizeError = `Output is limited to ${number.format(sizeLimit)} px per side and 64 megapixels.`;
    } else if ((editedCrop.width !== output.width || editedCrop.height !== output.height)
      && Math.min(editedCrop.width * output.height, editedCrop.height * output.width) > maxScratchPixels) {
      resizeError = "Resizing to these dimensions would require too much memory.";
    }
  }
  const imageError = preview.error ?? (displayError ? "The preview could not be displayed." : "");
  const sourceTooLarge = image && (image.width > maxEdge || image.height > maxEdge || image.width * image.height > maxPixels);
  const editable = Boolean(image && !imageError && !pending);
  const canExport = Boolean(editable && editedCrop && output && destination && !resizeError && !sourceTooLarge);
  const quality = format === "jpeg" ? jpegQuality : format === "png" ? pngCompression : 100;

  function applyCrop(next: Crop) {
    setCrop(next);
    setDraft({});
  }

  function turn(direction: -1 | 1) {
    setRotation((rotation + direction + 4) % 4);
    applyCrop(rotateCrop(shownCrop, (direction === 1) !== flipHorizontal));
    if (aspect.includes(":")) {
      const [width, height] = aspect.split(":");
      setAspect(`${height}:${width}` as Aspect);
    }
  }

  function changeAspect(next: Aspect) {
    if (!image) return;
    setAspect(next);
    const ratio = cropRatio(next, image);
    if (ratio) applyCrop(fitCrop(shownCrop, ratio));
  }

  function beginDrag(event: PointerEvent<HTMLDivElement>) {
    if (!editable || event.button !== 0 || drag.current) return;
    const target = event.target as HTMLElement;
    const corner = target.dataset.editorHandle as Corner | undefined;
    if (!corner && !target.closest(".editor-crop")) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, handle: corner ?? "move", x: event.clientX, y: event.clientY, crop: shownCrop };
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId || !image || !editable) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const dx = (event.clientX - start.x) / bounds.width;
    const dy = (event.clientY - start.y) / bounds.height;
    applyCrop(dragCrop(start.crop, start.handle, dx, dy, image, cropRatio(aspect, image)));
  }

  function changeResize(axis: keyof Dimensions, value: string) {
    setResizeAnchor(axis);
    if (axis === "width") setWidth(value);
    else setHeight(value);
  }

  function toggleResizeLink() {
    if (linked) {
      if (derivedWidth) setWidth(heightInput && output ? String(output.width) : "");
      if (derivedHeight) setHeight(widthInput && output ? String(output.height) : "");
    } else if (widthInput && !heightInput) {
      setResizeAnchor("width");
    } else if (heightInput && !widthInput) {
      setResizeAnchor("height");
    }
    setLinked(!linked);
  }

  async function selectDestination() {
    setPending("folder");
    setError("");
    try {
      const folder = await chooseFolder("Choose edited image destination", destination || undefined);
      if (folder) setDestination(folder);
    } catch (error) {
      setError(readableError(error));
    } finally {
      setPending(null);
    }
  }

  async function exportImage() {
    if (!canExport || !image || !editedCrop || !output) return;
    const resize = Boolean(derivedWidth ? heightInput : derivedHeight ? widthInput : widthInput || heightInput);
    setPending("export");
    setError("");
    try {
      setReport(await invoke<EditReport>("export_edited", {
        session, id: photo.id, file, destination,
        options: {
          crop: normalize(editedCrop, image), rotation, flipHorizontal,
          width: resize ? output.width : null, height: resize ? output.height : null,
          format, quality, exposure, warmth, source,
        },
      }));
    } catch (error) {
      setError(readableError(error));
    } finally {
      setPending(null);
    }
  }

  return (
    <Modal title="Edit image" onClose={onClose} busy={Boolean(pending)}>
      <div className="image-editor">
        {report ? (
          <div className="editor-report">
            <div role="status">
              <strong>Edited copy saved</strong>
              <p>{number.format(report.width)} × {number.format(report.height)} px · {number.format(report.bytes)} bytes</p>
              <p className="editor-export-path">{report.path}</p>
            </div>
            <div className="dialog-actions"><button type="button" className="primary-button" onClick={onClose}>Done</button></div>
          </div>
        ) : (
          <form onSubmit={(event) => { event.preventDefault(); void exportImage(); }}>
            <div className="editor-workspace">
              <div className="editor-preview">
                <div className="editor-toolbar" aria-label="Image orientation">
                  <button type="button" className="icon-button" disabled={!editable} title="Rotate left" aria-label="Rotate left" onClick={() => turn(-1)}><RotateCcw size={17} /></button>
                  <button type="button" className="icon-button" disabled={!editable} title="Rotate right" aria-label="Rotate right" onClick={() => turn(1)}><RotateCw size={17} /></button>
                  <button type="button" className="icon-button" disabled={!editable} title="Flip horizontally" aria-label="Flip horizontally" aria-pressed={flipHorizontal} onClick={() => {
                    applyCrop(flipCrop(shownCrop));
                    setFlipHorizontal(!flipHorizontal);
                  }}><FlipHorizontal size={17} /></button>
                  <span className="editor-file" title={photo.files[file].name}>{photo.files[file].name}</span>
                </div>
                <div className="editor-stage" ref={stage}>
                  {!imageError && preview.url && (
                    <div className="editor-photo" data-testid="editor-photo" style={{ width: (image?.width ?? 0) * scale, height: (image?.height ?? 0) * scale }}
                      onPointerDown={beginDrag} onPointerMove={moveDrag} onLostPointerCapture={(event) => {
                        if (drag.current?.pointer === event.pointerId) drag.current = null;
                      }}>
                      <svg className="editor-effects" width="0" height="0" aria-hidden="true">
                        <filter id={filterId} colorInterpolationFilters="linearRGB">
                          <feComponentTransfer>
                            <feFuncR type="linear" slope={2 ** exposure * (1 + warmth / 400)} />
                            <feFuncG type="linear" slope={2 ** exposure} />
                            <feFuncB type="linear" slope={2 ** exposure * (1 - warmth / 400)} />
                          </feComponentTransfer>
                        </filter>
                      </svg>
                      <img src={preview.url} alt={photo.files[file].name} draggable={false} style={{
                        width: (native?.width ?? 0) * scale, height: (native?.height ?? 0) * scale,
                        transform: `translate(-50%, -50%) scaleX(${flipHorizontal ? -1 : 1}) rotate(${rotation * 90}deg)`,
                        filter: exposure || warmth ? `url(#${filterId})` : undefined,
                      }} onLoad={(event) => setNative({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
                        onError={() => setDisplayError(true)} />
                      {image && scale > 0 && (
                        <div className="editor-crop" data-testid="editor-crop" style={{
                          left: `${shownCrop.x * 100}%`, top: `${shownCrop.y * 100}%`,
                          width: `${shownCrop.width * 100}%`, height: `${shownCrop.height * 100}%`,
                        }}>
                          <div className="editor-thirds" aria-hidden="true" />
                          {(Object.keys(corners) as Corner[]).map((corner) => (
                            <span key={corner} className={`editor-handle editor-handle-${corner}`}
                              data-editor-handle={corner} data-testid={`editor-handle-${corner}`} title={`Resize ${corners[corner].toLowerCase()}`} />
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {!native && !imageError && <p className="editor-preview-message" role="status"><LoaderCircle size={17} className="spin" /> Loading preview…</p>}
                  {imageError && <p className="editor-preview-message" role="alert"><ImageOff size={17} /> {imageError}</p>}
                </div>
              </div>

              <div className="editor-settings">
                <fieldset disabled={!editable}>
                  <legend>Crop</legend>
                  <div className="editor-aspect">
                    <label className="editor-field">Aspect ratio
                      <select value={aspect} onChange={(event) => changeAspect(event.target.value as Aspect)}>
                        {Object.entries(aspectPresets).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                      </select>
                    </label>
                    <button type="button" className="secondary-button" onClick={() => { setAspect("free"); applyCrop(fullCrop); }}>Reset crop</button>
                  </div>
                  <div className="editor-crop-fields">
                    {(Object.keys(cropFields) as (keyof Crop)[]).map((field) => (
                      <label key={field} className="editor-field">{cropFields[field]}
                        <input type="text" inputMode="numeric" aria-label={`Crop ${cropFields[field].toLowerCase()}`}
                          aria-invalid={draft[field] !== undefined && !editedCrop}
                          value={draft[field] ?? baseCrop?.[field] ?? ""} onChange={(event) => {
                            setDraft({ ...draft, [field]: event.target.value });
                            if (field === "width" || field === "height") setAspect("free");
                          }} onBlur={() => { if (editedCrop && image && Object.keys(draft).length) applyCrop(normalize(editedCrop, image)); }} />
                      </label>
                    ))}
                  </div>
                  {image && !editedCrop && <p className="inline-warning">Enter a crop within the {image.width} × {image.height} px image.</p>}
                </fieldset>

                <fieldset disabled={!editable}>
                  <legend>Resize</legend>
                  <div className="editor-pair">
                    <label className="editor-field">Width (px)
                      <input type="text" inputMode="numeric" aria-label="Output width" placeholder={editedCrop ? String(editedCrop.width) : undefined}
                        value={derivedWidth ? (heightInput ? output?.width ?? "" : "") : widthInput}
                        aria-invalid={!!resizeError && !derivedWidth}
                        onChange={(event) => changeResize("width", event.target.value)} />
                    </label>
                    <label className="editor-field">Height (px)
                      <input type="text" inputMode="numeric" aria-label="Output height" placeholder={editedCrop ? String(editedCrop.height) : undefined}
                        value={derivedHeight ? (widthInput ? output?.height ?? "" : "") : heightInput}
                        aria-invalid={!!resizeError && !derivedHeight}
                        onChange={(event) => changeResize("height", event.target.value)} />
                    </label>
                  </div>
                  <label className="editor-check"><input type="checkbox" checked={linked} onChange={toggleResizeLink} /> Link dimensions</label>
                  {resizeError && <p className="inline-warning">{resizeError}</p>}
                </fieldset>

                <fieldset disabled={!editable}>
                  <legend>File settings</legend>
                  <label className="editor-field">Format
                    <select value={format} onChange={(event) => setFormat(event.target.value as Format)}>
                      <option value="jpeg">JPEG</option><option value="png">PNG</option><option value="webp">WebP (lossless)</option>
                    </select>
                  </label>
                  {format === "jpeg" && <label className="editor-slider">
                    <span>JPEG quality</span><span>{jpegQuality}</span>
                    <input type="range" min="1" max="100" value={jpegQuality} aria-label="JPEG quality" onChange={(event) => setJpegQuality(event.target.valueAsNumber)} />
                  </label>}
                  {format === "png" && <label className="editor-field editor-option">PNG compression
                    <select value={pngCompression} onChange={(event) => setPngCompression(Number(event.target.value))}>
                      <option value={1}>Fast</option><option value={50}>Balanced</option><option value={100}>Maximum</option>
                    </select>
                  </label>}
                </fieldset>

                <fieldset disabled={!editable}>
                  <legend>Color</legend>
                  <label className="editor-slider">
                    <span>Exposure</span><span>{exposure.toFixed(2)} EV</span>
                    <input type="range" min="-3" max="3" step="0.05" value={exposure} aria-label="Exposure"
                      onChange={(event) => setExposure(clamp(event.target.valueAsNumber, -3, 3))} />
                  </label>
                  <label className="editor-slider">
                    <span>White balance warmth</span><span>{warmth}</span>
                    <input type="range" min="-100" max="100" value={warmth} aria-label="White balance warmth" onChange={(event) => setWarmth(event.target.valueAsNumber)} />
                  </label>
                </fieldset>
              </div>
            </div>
            {(error || sourceTooLarge) && <p className="inline-warning editor-export-error" role="alert">
              {error || "The source image exceeds the editing size limit."}
            </p>}
            <div className="editor-footer">
              <button type="button" className="destination-button" disabled={Boolean(pending)} onClick={() => void selectDestination()}>
                <FolderOpen size={16} /><span title={destination}>{destination || "Choose folder…"}</span>
              </button>
              <output className="editor-output" data-testid="editor-output">{output ? `${number.format(output.width)} × ${number.format(output.height)} px` : "—"}</output>
              <button type="submit" className="primary-button" disabled={!canExport}>
                {pending === "export" ? <LoaderCircle className="spin" size={16} /> : <ArrowDownToLine size={16} />}
                {pending === "export" ? "Exporting…" : "Export copy"}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
