import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { type Photo, readableError } from "./api";

export interface PhotoMetadata {
  camera?: string | null;
  lens?: string | null;
  iso?: number | null;
  aperture?: number | null;
  shutter?: string | number | null;
  focalLength?: number | null;
  takenAt?: string | null;
}

export interface Signature {
  hash: string;
  timestamp: number;
}

interface AnalysisRow {
  id: string;
  metadata?: PhotoMetadata | null;
  signature?: Signature | null;
}
const emptyRows = new Map<string, AnalysisRow>();

export function readPhotoMetadata(session: number, id: string, file: number) {
  return invoke<PhotoMetadata>("read_photo_metadata", { session, id, file });
}

export function useLibraryAnalysis(session: number | undefined, ids: string[], kind: "metadata" | "similarity", enabled: boolean) {
  const [result, setResult] = useState<{ session?: number; rows: Map<string, AnalysisRow>; done: number; error?: string }>(
    { rows: new Map(), done: 0 },
  );
  useEffect(() => {
    if (!enabled || session === undefined || result.session === session && result.done === ids.length) return;
    let cancelled = false;
    const starting = result.session === session ? result.done : 0;
    const rows = new Map(result.session === session ? result.rows : undefined);
    async function run() {
      const batchSize = kind === "metadata" ? 24 : 6;
      for (let offset = starting; offset < ids.length && !cancelled; offset += batchSize) {
        const batch = ids.slice(offset, offset + batchSize);
        try {
          const answers = await invoke<AnalysisRow[]>("analyse_library", { session, ids: batch, kind });
          if (cancelled) return;
          for (const row of answers) rows.set(row.id, row);
          setResult({ session, rows: new Map(rows), done: offset + batch.length });
        } catch (error) {
          if (!cancelled) setResult({ session, rows, done: offset, error: readableError(error) });
          return;
        }
      }
    }
    void run();
    return () => { cancelled = true; };
    // Progress is local to this run. On re-enabling, resume the latest completed batch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, ids, kind, enabled]);
  return result.session === session ? result : { rows: emptyRows, done: 0 };
}

export function useBursts(photos: Photo[], signatures: Map<string, AnalysisRow>, enabled: boolean) {
  return useMemo(() => {
    const groups = new Map<string, string[]>();
    const memberOf = new Map<string, string>();
    if (!enabled) return { groups, memberOf };
    const byFolder = new Map<string, { id: string; seconds: number; hash: bigint }[]>();
    for (const photo of photos) {
      const signature = signatures.get(photo.id)?.signature;
      if (!signature) continue;
      const folder = byFolder.get(photo.directory) ?? [];
      folder.push({ id: photo.id, seconds: signature.timestamp, hash: BigInt(`0x${signature.hash}`) });
      byFolder.set(photo.directory, folder);
    }

    for (const folder of byFolder.values()) {
      folder.sort((a, b) => a.seconds - b.seconds);
      let start = 0;
      for (let end = 1; end <= folder.length; end++) {
        const anchor = folder[start];
        const candidate = folder[end];
        if (candidate && candidate.seconds - anchor.seconds <= 5 && distance(candidate.hash, anchor.hash) <= 10) continue;
        if (end - start > 1) {
          const members = folder.slice(start, end).map((photo) => photo.id);
          groups.set(anchor.id, members);
          for (const member of members) memberOf.set(member, anchor.id);
        }
        start = end;
      }
    }
    return { groups, memberOf };
  }, [photos, signatures, enabled]);
}

function distance(a: bigint, b: bigint) {
  let bits = a ^ b;
  let count = 0;
  while (bits && count <= 10) {
    bits &= bits - 1n;
    count++;
  }
  return count;
}
