import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { readPhotoMetadata, type PhotoMetadata } from "./analysis";

export function PhotoDetails({ session, id, file, imageSize }: {
  session: number; id: string; file: number; imageSize: "full" | "camera";
}) {
  const [metadata, setMetadata] = useState<PhotoMetadata | null>();
  const [showHistogram, setShowHistogram] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void readPhotoMetadata(session, id, file).then(
      (value) => { if (!cancelled) setMetadata(value); },
      () => { if (!cancelled) setMetadata(null); },
    );
    return () => { cancelled = true; };
  }, [session, id, file]);

  const fields: [string, string | undefined | null][] = [
    ["Camera", metadata?.camera], ["Lens", metadata?.lens],
    ["ISO", metadata?.iso ? String(metadata.iso) : undefined],
    ["Aperture", metadata?.aperture ? `ƒ/${metadata.aperture.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : undefined],
    ["Shutter", metadata?.shutter?.toString()],
    ["Focal length", metadata?.focalLength ? `${metadata.focalLength} mm` : undefined],
    ["Taken", metadata?.takenAt?.replace("T", " ")],
  ];
  const available = fields.filter(([, value]) => value);

  return (
    <div className="inspector-section">
      <details>
        <summary>EXIF</summary>
        {available.length > 0
          ? <dl className="exif-fields">{available.map(([name, value]) => (
              <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
            ))}</dl>
          : <p className="inspector-note">{metadata === undefined ? "Reading metadata…" : "No EXIF metadata available."}</p>}
      </details>
      <details onToggle={(event) => setShowHistogram(event.currentTarget.open)}>
        <summary>Histogram</summary>
        {showHistogram && <Histogram key={imageSize} session={session} id={id} file={file} imageSize={imageSize} />}
      </details>
    </div>
  );
}

function Histogram({ session, id, file, imageSize }: { session: number; id: string; file: number; imageSize: "full" | "camera" }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    let cancelled = false;
    void invoke<number[][]>("photo_histogram", { session, id, file, size: imageSize }).then((channels) => {
      if (cancelled) return;
      const plot = canvas.current?.getContext("2d");
      if (!plot) { setStatus("failed"); return; }
      const peak = Math.max(1, ...channels.flat());
      plot.clearRect(0, 0, 256, 96);
      channels.forEach((channel, index) => {
        plot.strokeStyle = ["#f57983", "#66d899", "#70b8ff", "#e7e9ef"][index];
        plot.beginPath();
        channel.forEach((count, bin) => {
          const x = 2 + bin * 4;
          const y = 93 - Math.sqrt(count / peak) * 90;
          if (bin === 0) plot.moveTo(x, y);
          else plot.lineTo(x, y);
        });
        plot.stroke();
      });
      setStatus("ready");
    }, () => { if (!cancelled) setStatus("failed"); });
    return () => { cancelled = true; };
  }, [session, id, file, imageSize]);

  return (
    <>
      <canvas ref={canvas} hidden={status !== "ready"} width={256} height={96} className="histogram"
        aria-label="Red, green, blue and luminance histogram for the original preview" role="img" />
      {status === "ready" && <p className="inspector-note">RGB + luminance · original</p>}
      {status !== "ready" && <p className="inspector-note">{status === "failed" ? "Histogram unavailable." : "Reading image…"}</p>}
    </>
  );
}
