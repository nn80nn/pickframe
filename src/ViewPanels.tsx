import { Maximize, Minimize, PanelTop, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const defaults = {
  libraryInGrid: true,
  libraryInViewer: false,
  details: true,
  zoom: true,
  navigation: true,
  statusInGrid: true,
  statusInViewer: false,
  toolbar: true,
};
export type PanelPreferences = typeof defaults;
type Panel = keyof PanelPreferences;
export type ViewerPanels = Pick<PanelPreferences, "details" | "zoom" | "navigation">;

export function usePanelPreferences() {
  const [values, setValues] = useState<PanelPreferences>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("pickframe.viewPanels") ?? "{}");
      const loaded = { ...defaults };
      for (const key of Object.keys(defaults) as Panel[]) {
        if (typeof saved?.[key] === "boolean") loaded[key] = saved[key];
      }
      return loaded;
    } catch {
      return defaults;
    }
  });

  useEffect(() => {
    try { localStorage.setItem("pickframe.viewPanels", JSON.stringify(values)); } catch {}
  }, [values]);

  return { values, set: (panel: Panel, visible: boolean) => setValues((current) => ({ ...current, [panel]: visible })),
    reset: () => setValues(defaults) };
}

export function ViewPanels({ grid, focused, preferences, onFocusMode }: {
  grid: boolean;
  focused: boolean;
  preferences: ReturnType<typeof usePanelPreferences>;
  onFocusMode: () => void;
}) {
  const [open, setOpen] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !controls.current?.contains(event.target)) setOpen(false);
    }
    function closeWithEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      setOpen(false);
      trigger.current?.focus();
    }
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("keydown", closeWithEscape, true);
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("keydown", closeWithEscape, true);
    };
  }, [open]);

  const options: [Panel, string][] = [
    [grid ? "libraryInGrid" : "libraryInViewer", "Library and filters"],
    ...(grid ? [] : [["details", "Photo details"], ["zoom", "Zoom controls"], ["navigation", "Photo navigation"]] as [Panel, string][]),
    [grid ? "statusInGrid" : "statusInViewer", "Status bar"],
    ["toolbar", "Application toolbar"],
  ];

  return (
    <div className="view-panels" ref={controls}>
      {!focused && <button type="button" className="icon-button" aria-label="View panels" title="View panels"
        ref={trigger} aria-expanded={open} onClick={() => setOpen((value) => !value)}><PanelTop size={17} /></button>}
      {!focused && open && (
        <div className="panel-popover" role="group" aria-label="Visible panels">
          {options.map(([id, label]) => (
            <label key={id}><input type="checkbox" checked={preferences.values[id]}
              onChange={(event) => {
                preferences.set(id, event.target.checked);
                if (id === "toolbar") setOpen(false);
              }} />{label}</label>
          ))}
          <button type="button" onClick={() => { preferences.reset(); setOpen(false); }}><RotateCcw size={15} /> Reset panels</button>
        </div>
      )}
      {!grid && <button type="button" className="icon-button" aria-label={focused ? "Exit focus mode" : "Focus mode"}
        title={focused ? "Exit focus mode (Esc)" : "Focus mode (F11)"} aria-pressed={focused}
        onClick={() => { setOpen(false); onFocusMode(); }}>{focused ? <Minimize size={17} /> : <Maximize size={17} />}</button>}
    </div>
  );
}
