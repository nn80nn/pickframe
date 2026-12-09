import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { type LibraryImages, type Marks, type Photo } from "./api";
import { fittedView, PhotoInspector, PhotoViewer } from "./Preview";
import { type ViewerPanels } from "./ViewPanels";

export type CompareSide = 0 | 1;

interface CompareProps {
  session: number;
  panels: ViewerPanels;
  images: LibraryImages;
  photos: [Photo, Photo];
  active: CompareSide;
  onActivate: (side: CompareSide) => void;
  onMark: (id: string, patch: Partial<Marks>) => void;
  onNavigate: (delta: number) => void;
  canNavigate: (delta: number) => boolean;
}

export function Compare({ session, images, photos, active, onActivate, onMark, onNavigate, canNavigate, panels }: CompareProps) {
  const [position, setPosition] = useState(fittedView);
  const [variants, setVariants] = useState<Record<string, number>>({});
  const current = photos[active];

  return (
    <div className={`compare-layout ${panels.details ? "" : "without-inspector"}`}>
      <div className={`comparison-panes ${panels.navigation ? "with-navigation" : ""}`}>
        {([0, 1] as const).map((side) => {
          const photo = photos[side];
          const file = variants[photo.id] ?? 0;
          const name = side === 0 ? "Left" : "Right";
          return (
            <section
              className={`comparison-pane ${active === side ? "active" : ""}`}
              aria-label={`${name} photo`}
              key={side}
              onPointerDown={() => onActivate(side)}
              onFocus={() => onActivate(side)}
            >
              <button type="button" className="comparison-title" aria-pressed={active === side}
                onClick={() => onActivate(side)} title={photo.name}>{photo.name}</button>
              <PhotoViewer key={`${photo.id}:${file}`} photo={photo} file={file} images={images}
                position={position} onPositionChange={setPosition} showZoom={panels.zoom} />
            </section>
          );
        })}
        {panels.navigation && <div className="preview-navigation comparison-navigation">
          <button type="button" className="icon-button" disabled={!canNavigate(-1)} onClick={() => onNavigate(-1)}
            aria-label="Previous comparison photo"><ChevronLeft size={19} /></button>
          <span>Replace {active === 0 ? "left" : "right"} photo</span>
          <button type="button" className="icon-button" disabled={!canNavigate(1)} onClick={() => onNavigate(1)}
            aria-label="Next comparison photo"><ChevronRight size={19} /></button>
        </div>}
      </div>
      {panels.details && <PhotoInspector session={session} photo={current} file={variants[current.id] ?? 0}
        onFileChange={(file) => setVariants((previous) => ({ ...previous, [current.id]: file }))}
        onMark={(patch) => onMark(current.id, patch)} />}
    </div>
  );
}
