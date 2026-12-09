export const shortcuts = [
  ["open", "Open folder", "Mod+KeyO"],
  ["compare", "Compare two photos", "KeyC"],
  ["slideshow", "Play / pause slideshow", "Space"],
  ["pick", "Pick", "KeyP"],
  ["reject", "Reject", "KeyX"],
  ["clear", "Clear flag", "KeyU"],
  ["undo", "Undo last marks", "Mod+KeyZ"],
  ["left", "Previous photo / left comparison side", "ArrowLeft"],
  ["right", "Next photo / right comparison side", "ArrowRight"],
  ["up", "Move up / previous comparison photo", "ArrowUp"],
  ["down", "Move down / next comparison photo", "ArrowDown"],
  ["first", "First photo", "Home"],
  ["last", "Last photo", "End"],
  ["previousPage", "Previous page", "PageUp"],
  ["nextPage", "Next page", "PageDown"],
  ["preview", "Open photo preview", "Enter"],
  ["rate0", "Clear rating", "Digit0"],
  ["rate1", "Rate one star", "Digit1"],
  ["rate2", "Rate two stars", "Digit2"],
  ["rate3", "Rate three stars", "Digit3"],
  ["rate4", "Rate four stars", "Digit4"],
  ["rate5", "Rate five stars", "Digit5"],
] as const;

export type ShortcutAction = typeof shortcuts[number][0];
export type ShortcutMap = Record<ShortcutAction, string>;

export const defaultShortcuts = Object.fromEntries(shortcuts.map(([id, , code]) => [id, code])) as ShortcutMap;
const allowedCode = /^(Mod\+)?(Shift\+)?(Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-2])|Space|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|Enter)$/;

export function loadShortcuts(): ShortcutMap {
  try {
    const saved: Partial<ShortcutMap> | null = JSON.parse(localStorage.getItem("pickframe.shortcuts") ?? "null");
    const result = { ...defaultShortcuts };
    if (saved) {
      for (const [action] of shortcuts) {
        const value = saved[action];
        if (typeof value === "string" && allowedCode.test(value)) result[action] = value;
      }
    }
    return new Set(Object.values(result)).size === shortcuts.length ? result : defaultShortcuts;
  } catch {
    return defaultShortcuts;
  }
}

export function shortcutCode(event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "code" | "key">) {
  if (event.altKey) return;
  const key = /^Numpad[0-9]$/.test(event.code) && /^[0-9]$/.test(event.key) ? `Digit${event.key}` : event.code;
  const code = `${event.ctrlKey || event.metaKey ? "Mod+" : ""}${event.shiftKey ? "Shift+" : ""}${key}`;
  if (allowedCode.test(code)) return code;
}

export function shortcutLabel(code: string) {
  return code.replace("Mod+", "Ctrl/⌘ + ").replace("Shift+", "Shift + ").replace(/Key|Digit|Arrow/, "");
}
