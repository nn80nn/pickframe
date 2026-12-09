import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { ArrowDownToLine, FolderOpen, LoaderCircle, X } from "lucide-react";
import {
  chooseFolder, colors, type FileChoice, type Marks, readableError, type TransferMode, type TransferReport, type XmpReport,
} from "./api";
import { defaultShortcuts, shortcutCode, shortcutLabel, shortcuts, type ShortcutAction, type ShortcutMap } from "./shortcuts";

export function Modal({ title, children, onClose, busy = false }: {
  title: string; children: ReactNode; onClose: () => void; busy?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      className="dialog"
      ref={dialog}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="dialog-heading">
        <h2>{title}</h2>
        <button type="button" className="icon-button" disabled={busy} onClick={onClose} aria-label="Close dialog"><X size={18} /></button>
      </div>
      {children}
    </dialog>
  );
}

export function TransferDialog({ selectedCount, visibleCount, onClose, onTransfer, onXmp }: {
  selectedCount: number;
  visibleCount: number;
  onClose: () => void;
  onTransfer: (scope: "selected" | "visible", destination: string, choice: FileChoice, mode: TransferMode) => Promise<TransferReport>;
  onXmp: (scope: "selected" | "visible", destination: string | null) => Promise<XmpReport>;
}) {
  const [scope, setScope] = useState<"selected" | "visible">("selected");
  const [mode, setMode] = useState<TransferMode | "xmp">("copy");
  const [alongside, setAlongside] = useState(true);
  const [choice, setChoice] = useState<FileChoice>("both");
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [report, setReport] = useState<TransferReport | XmpReport>();
  const [error, setError] = useState("");
  const count = scope === "selected" ? selectedCount : visibleCount;
  const needsDestination = mode !== "xmp" || !alongside;

  async function selectDestination() {
    setChoosing(true);
    setError("");
    try {
      const nativeFolder = await chooseFolder("Choose export destination", destination || undefined);
      if (nativeFolder) setDestination(nativeFolder);
    } catch (error) {
      setError(readableError(error));
    } finally {
      setChoosing(false);
    }
  }

  return (
    <Modal title="Export photos" onClose={onClose} busy={busy || choosing}>
      {report ? (
        <div className="export-report">
          <div className="report-numbers" role="status">
            {"written" in report ? <span><strong>{report.written}</strong> XMP sidecars written</span> : <>
              <span><strong>{report.copied}</strong> copied</span>
              <span><strong>{report.moved}</strong> moved</span>
              {report.skippedPhotos > 0 && <span><strong>{report.skippedPhotos}</strong> without matching files</span>}
            </>}
          </div>
          {report.errors.length > 0 && (
            <details open>
              <summary>{report.errors.length} {report.errors.length === 1 ? "file needs" : "files need"} attention</summary>
              <ul>{report.errors.map(({ file, reason }, index) => <li key={index}><strong>{file}</strong><br />{reason}</li>)}</ul>
            </details>
          )}
          <div className="dialog-actions"><button type="button" className="primary-button" onClick={onClose}>Done</button></div>
        </div>
      ) : (
        <form className="export-form" onSubmit={(event) => {
          event.preventDefault();
          if (needsDestination && !destination || busy || choosing || count === 0) return;
          setError("");
          setBusy(true);
          const transfer = mode === "xmp" ? onXmp(scope, alongside ? null : destination) : onTransfer(scope, destination, choice, mode);
          void transfer
            .then(setReport, (error) => setError(readableError(error)))
            .finally(() => setBusy(false));
        }}>
          <div className="field-pair">
            <label>Photos
              <select aria-label="Photos" value={scope} disabled={busy} onChange={(event) => setScope(event.target.value as typeof scope)}>
                <option value="selected">Selected ({selectedCount})</option>
                <option value="visible">All filtered ({visibleCount})</option>
              </select>
            </label>
            {mode !== "xmp" && <label>Files
              <select aria-label="Files" value={choice} disabled={busy} onChange={(event) => setChoice(event.target.value as FileChoice)}>
                <option value="both">All original files</option>
                <option value="jpeg">JPEG only</option>
                <option value="raw">RAW only</option>
                <option value="otherImages">Other image formats</option>
              </select>
            </label>}
          </div>
          <label>Action
            <select aria-label="Action" value={mode} disabled={busy} onChange={(event) => setMode(event.target.value as typeof mode)}>
              <option value="copy">Copy files</option>
              <option value="move">Move files</option>
              <option value="xmp">Write XMP sidecars</option>
            </select>
          </label>
          {mode === "move" && <p className="inline-warning">The chosen originals are removed from the source folder after all chosen files for each photo are saved.</p>}
          {mode === "xmp" && (
            <label className="xmp-destination">
              <input type="checkbox" checked={alongside} onChange={(event) => setAlongside(event.target.checked)} disabled={busy} />
              Write next to the photos
            </label>
          )}
          {needsDestination && <div className="field">
            <span>Destination</span>
            <button type="button" className="destination-button" disabled={busy || choosing} onClick={() => void selectDestination()}>
              <FolderOpen size={17} /> <span title={destination}>{destination || "Choose folder…"}</span>
            </button>
          </div>}
          {error && <p className="inline-warning" role="alert">{error}</p>}
          <div className="dialog-actions">
            <button type="button" className="secondary-button" disabled={busy || choosing} onClick={onClose}>Cancel</button>
            <button type="submit" className="primary-button" disabled={busy || choosing || needsDestination && !destination || !count}>
              {busy ? <LoaderCircle className="spin" size={16} /> : <ArrowDownToLine size={16} />}
              {busy ? "Exporting…" : mode === "xmp" ? "Write sidecars" : mode === "move" ? "Move files" : "Copy files"}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

export function BatchDialog({ count, onClose, onApply }: {
  count: number; onClose: () => void; onApply: (patch: Partial<Marks>) => void;
}) {
  const [patch, setPatch] = useState<Partial<Marks>>({});
  return (
    <Modal title={`Mark ${count} selected photos`} onClose={onClose}>
      <form className="export-form" onSubmit={(event) => { event.preventDefault(); onApply(patch); }}>
        <label>Rating
          <select value={patch.rating ?? ""} onChange={(event) => {
            const value = event.target.value;
            setPatch({ ...patch, rating: value === "" ? undefined : Number(value) });
          }}>
            <option value="">Keep rating</option>
            <option value={0}>Clear rating</option>
            {[1, 2, 3, 4, 5].map((rating) => <option key={rating} value={rating}>{rating} ★</option>)}
          </select>
        </label>
        <label>Flag
          <select value={patch.flag ?? ""} onChange={(event) => setPatch({ ...patch, flag: (event.target.value || undefined) as Marks["flag"] | undefined })}>
            <option value="">Keep flag</option><option value="none">Clear flag</option>
            <option value="pick">Pick</option><option value="reject">Reject</option>
          </select>
        </label>
        <label>Color label
          <select value={patch.color ?? ""} onChange={(event) => setPatch({ ...patch, color: (event.target.value || undefined) as Marks["color"] | undefined })}>
            <option value="">Keep color</option>
            {colors.map((color) => <option key={color} value={color}>{color === "none" ? "Clear color" : color}</option>)}
          </select>
        </label>
        <div className="dialog-actions">
          <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary-button" disabled={!Object.values(patch).some((value) => value !== undefined)}>Apply marks</button>
        </div>
      </form>
    </Modal>
  );
}

export function ShortcutsDialog({ value, onChange, onClose }: {
  value: ShortcutMap; onChange: (value: ShortcutMap) => void; onClose: () => void;
}) {
  const [recording, setRecording] = useState<ShortcutAction>();
  const [message, setMessage] = useState("");
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose}>
      <dl className="shortcut-list">
        {shortcuts.map(([action, label]) => (
          <div key={action}><dt>{label}</dt><dd>
            <button type="button" className="secondary-button shortcut-binding" aria-label={`Change shortcut for ${label}`}
              onClick={() => { setRecording(action); setMessage(""); }}
              onBlur={() => setRecording(undefined)}
              onKeyDown={(event) => {
                if (recording !== action || event.key === "Tab") return;
                event.preventDefault();
                if (event.key === "Escape") { setRecording(undefined); return; }
                const code = shortcutCode(event.nativeEvent);
                if (!code) { setMessage("Use a letter, digit, navigation key, Space or an F key."); return; }
                if (shortcuts.some(([other]) => other !== action && value[other] === code)) {
                  setMessage("This shortcut is already assigned.");
                  return;
                }
                onChange({ ...value, [action]: code });
                setMessage("");
                setRecording(undefined);
              }}>{recording === action ? "Press shortcut…" : shortcutLabel(value[action])}</button>
          </dd></div>
        ))}
        <div><dt>Return to grid</dt><dd><kbd>Esc</kbd></dd></div>
        <div><dt>Toggle selection in the grid</dt><dd><kbd>Ctrl</kbd> / <kbd>⌘</kbd> + Click</dd></div>
        <div><dt>Select a range in the grid</dt><dd><kbd>Shift</kbd> + Click</dd></div>
      </dl>
      <div className="shortcuts-footer">
        {message && <p className="inline-warning" role="status">{message}</p>}
        <button type="button" className="secondary-button" onClick={() => { onChange(defaultShortcuts); setMessage(""); }}>Restore defaults</button>
      </div>
    </Modal>
  );
}
