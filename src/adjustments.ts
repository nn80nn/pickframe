import { invoke } from "@tauri-apps/api/core";

export interface Adjustments {
  exposure: number;
  warmth: number;
  crop: number;
}

export const defaultAdjustments: Adjustments = { exposure: 0, warmth: 0, crop: 0 };

export function exportAdjusted(session: number, id: string, file: number, destination: string, adjustments: Adjustments) {
  return invoke<string>("export_adjusted", { session, id, file, destination, adjustments });
}

function storageKey(folder: string, id: string) {
  return `pickframe.adjustments:${folder}:${id}`;
}

export function readAdjustments(folder: string, id: string): Adjustments {
  try {
    const saved: Partial<Adjustments> | null = JSON.parse(localStorage.getItem(storageKey(folder, id)) ?? "null");
    if (saved && typeof saved.exposure === "number" && typeof saved.warmth === "number" && typeof saved.crop === "number") {
      return {
        exposure: Math.max(-3, Math.min(3, saved.exposure)),
        warmth: Math.max(-100, Math.min(100, saved.warmth)),
        crop: Math.max(0, Math.min(35, saved.crop)),
      };
    }
  } catch {
    // The preview can still use its defaults when preferences are unavailable.
  }
  return defaultAdjustments;
}

export function saveAdjustments(folder: string, id: string, value: Adjustments) {
  try {
    const key = storageKey(folder, id);
    if (!value.exposure && !value.warmth && !value.crop) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The current view remains usable without local storage.
  }
}
