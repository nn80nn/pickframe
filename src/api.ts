import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

export type Flag = "pick" | "reject" | "none";
export const colors = ["red", "yellow", "green", "blue", "purple", "none"] as const;
export type Color = (typeof colors)[number];
export const otherImageFormats = ["png", "webp", "tiff", "gif", "bmp", "ico", "tga", "pnm", "qoi"] as const;
export type FileKind = "jpeg" | "raw" | typeof otherImageFormats[number];
export type FileChoice = "jpeg" | "raw" | "both" | "otherImages";
export type TransferMode = "copy" | "move";
export type ImageSize = "thumbnail" | "full" | "camera";

export interface Marks {
  rating: number;
  flag: Flag;
  color: Color;
}

export interface Photo {
  id: string;
  name: string;
  directory: string;
  files: { kind: FileKind; name: string }[];
  marks: Marks;
}

export interface Library {
  session: number;
  folder: string;
  name: string;
  recursive: boolean;
  photos: Photo[];
  lastViewed: string | null;
  skippedEntries: number;
}

export interface TransferReport {
  copied: number;
  moved: number;
  skippedPhotos: number;
  errors: { file: string; reason: string }[];
}

export function chooseFolder(title: string, defaultPath?: string) {
  return open({ title, directory: true, multiple: false, defaultPath });
}

export function openLibrary(folder: string, recursive: boolean) {
  return invoke<Library>("open_library", { folder, recursive });
}

export interface OpenedPhoto {
  id: string;
  file: number;
}

export function openLaunchFile() {
  return invoke<{ library: Library; photo: OpenedPhoto | null } | null>("open_launch_file");
}

export function openPath(path: string) {
  return invoke<{ library: Library; photo: OpenedPhoto | null }>("open_path", { path });
}

export interface MarkChange {
  id: string;
  before: Marks;
  after: Marks;
}

export function markPhotos(session: number, ids: string[], patch: Partial<Marks>) {
  return invoke<MarkChange[]>("mark_photos", { session, ids, patch });
}

export function restoreMarks(session: number, items: { id: string; marks: Marks }[]) {
  return invoke<void>("restore_marks", { session, items });
}

export interface XmpReport {
  written: number;
  errors: { file: string; reason: string }[];
}

export function exportXmp(session: number, ids: string[], destination: string | null) {
  return invoke<XmpReport>("export_xmp", { session, ids, destination });
}

export function rememberPhoto(session: number, id: string) {
  return invoke<void>("remember_photo", { session, id });
}

export function transferPhotos(
  session: number, ids: string[], destination: string, choice: FileChoice, mode: TransferMode,
) {
  return invoke<TransferReport>("transfer_photos", { session, ids, destination, choice, mode });
}

export interface ImageResult {
  url?: string;
  error?: string;
}
type Listener = (result: ImageResult) => void;

interface ImageRequest {
  key: string;
  id: string;
  file: number;
  size: ImageSize;
  listeners: Set<Listener>;
  started: boolean;
}

export class LibraryImages {
  private results = new Map<string, ImageResult>();
  private requests = new Map<string, ImageRequest>();
  private running = { thumbnail: 0, full: 0, camera: 0 };
  private scheduled = false;

  constructor(private session: number) {}

  subscribe(id: string, file: number, size: ImageSize, listener: Listener) {
    const key = `${id}:${file}:${size}`;
    const cached = this.results.get(key);
    if (cached) {
      this.results.delete(key);
      this.results.set(key, cached);
      listener(cached);
      return () => {};
    }
    const request = this.requests.get(key) ?? { key, id, file, size, listeners: new Set(), started: false };
    request.listeners.add(listener);
    this.requests.set(key, request);
    this.schedule();

    return () => {
      request.listeners.delete(listener);
      if (!request.started && !request.listeners.size) this.requests.delete(key);
    };
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.pump();
    });
  }

  private pump() {
    const limits = { thumbnail: 4, full: 1, camera: 1 };
    for (const request of this.requests.values()) {
      if (request.started || this.running[request.size] >= limits[request.size]) continue;
      request.started = true;
      this.running[request.size]++;
      void invoke<string>("photo_image", {
        session: this.session, id: request.id, file: request.file, size: request.size,
      }).then(
        (path) => this.finish(request, { url: convertFileSrc(path) }),
        (error) => this.finish(request, { error: readableError(error) }),
      );
    }
  }

  private finish(request: ImageRequest, result: ImageResult) {
    this.results.set(request.key, result);
    if (this.results.size > 768) {
      const oldest = this.results.keys().next().value;
      if (oldest !== undefined) this.results.delete(oldest);
    }
    this.requests.delete(request.key);
    this.running[request.size]--;
    for (const listener of request.listeners) listener(result);
    this.pump();
  }
}

export function readableError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
