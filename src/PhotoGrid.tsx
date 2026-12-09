import { useLayoutEffect, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, Flag, ImageOff, Image as ImageIcon, Star, X } from "lucide-react";
import { type LibraryImages, type Photo } from "./api";
import { useElementSize, usePhotoImage } from "./hooks";

interface GridProps {
  images: LibraryImages;
  photos: Photo[];
  activeId?: string;
  activeIndex: number;
  selection: Set<string>;
  cardWidth: number;
  onPhotoClick: (index: number, event: React.MouseEvent<HTMLButtonElement>) => void;
  onGeometry: (columns: number, page: number) => void;
  groups: Map<string, string[]>;
  expanded: Set<string>;
  onToggleGroup: (id: string) => void;
}

export function PhotoGrid({
  images, photos, activeId, activeIndex, selection, cardWidth, onPhotoClick, onGeometry, groups, expanded, onToggleGroup,
}: GridProps) {
  const container = useRef<HTMLDivElement>(null);
  const { width, height } = useElementSize(container);
  const gap = 14;
  const padding = 22;
  const columns = Math.max(1, Math.floor((width - padding * 2 + gap) / (cardWidth + gap)));
  const innerWidth = Math.max(1, width - padding * 2);
  const tileWidth = (innerWidth - gap * (columns - 1)) / columns;
  const rowHeight = Math.round(tileWidth * 0.69) + 56;
  const virtual = useVirtualizer({
    count: Math.ceil(photos.length / columns),
    getScrollElement: () => container.current,
    estimateSize: () => rowHeight,
    overscan: 2,
    paddingStart: 8,
    paddingEnd: 8,
  });
  const page = Math.max(columns, Math.floor(height / rowHeight) * columns);

  useLayoutEffect(() => virtual.measure(), [rowHeight, virtual]);
  useLayoutEffect(() => {
    if (activeIndex >= 0) virtual.scrollToIndex(Math.floor(activeIndex / columns), { align: "auto" });
  }, [activeIndex, columns, virtual]);
  useLayoutEffect(() => onGeometry(columns, page), [columns, page, onGeometry]);

  return (
    <div className="grid-scroll" ref={container} data-testid="photo-grid">
      <div className="virtual-canvas" style={{ height: virtual.getTotalSize(), marginInline: padding }}>
        {virtual.getVirtualItems().map((row) => {
          const start = row.index * columns;
          return (
            <div className="grid-row" key={row.key} style={{
              transform: `translateY(${row.start}px)`, gap,
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              height: rowHeight - gap,
            }}>
              {photos.slice(start, start + columns).map((photo, column) => (
                <div className="photo-cell" key={photo.id}>
                <button
                  type="button"
                  className={`photo-card ${photo.id === activeId ? "current" : ""} ${selection.has(photo.id) ? "selected" : ""}`}
                  aria-label={`Open ${photo.name}`}
                  aria-pressed={selection.has(photo.id)}
                  title={photo.directory ? `${photo.directory} / ${photo.name}` : photo.name}
                  onClick={(event) => onPhotoClick(start + column, event)}
                >
                  <Thumbnail images={images} photo={photo} />
                  <div className="photo-caption">
                    <span className="photo-name">{photo.name}</span>
                    {photo.marks.rating > 0 && <span className="rating-badge"><Star size={12} fill="currentColor" />{photo.marks.rating}</span>}
                    <FlagGlyph photo={photo} />
                  </div>
                </button>
                {groups.has(photo.id) && <button type="button" className="burst-toggle"
                  aria-expanded={expanded.has(photo.id)} onClick={() => onToggleGroup(photo.id)}
                  aria-label={`${expanded.has(photo.id) ? "Collapse" : "Expand"} series of ${groups.get(photo.id)?.length} photos`}>
                  {groups.get(photo.id)?.length} photos
                </button>}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Thumbnail({ images, photo }: { images: LibraryImages; photo: Photo }) {
  const [jpeg, raw] = fileKinds(photo);
  return (
    <div className="thumbnail">
      <ThumbnailImage images={images} photo={photo} file={0} />
      <span className="format-badge">{jpeg && raw ? "JPEG + RAW" : photo.files[0].kind.toUpperCase()}</span>
      {photo.marks.color !== "none" && <span className={`photo-color color-${photo.marks.color}`} />}
    </div>
  );
}

function ThumbnailImage({ images, photo, file }: { images: LibraryImages; photo: Photo; file: number }) {
  const image = usePhotoImage(images, photo.id, file, "thumbnail");
  if (image.url) return <img src={image.url} alt="" draggable={false} />;
  if (image.error && file + 1 < photo.files.length) {
    return <ThumbnailImage images={images} photo={photo} file={file + 1} />;
  }
  return <span className="thumbnail-placeholder" title={image.error}>{image.error ? <ImageOff size={23} /> : <ImageIcon size={23} />}</span>;
}

export function fileKinds(photo: Photo): [boolean, boolean] {
  return [photo.files.some((file) => file.kind === "jpeg"), photo.files.some((file) => file.kind === "raw")];
}

function FlagGlyph({ photo }: { photo: Photo }) {
  if (photo.marks.flag === "pick") return <Flag className="pick-color" size={14} fill="currentColor" aria-label="Pick" />;
  if (photo.marks.flag === "reject") return <X className="reject-color" size={15} aria-label="Reject" />;
  return null;
}

export function FlagIcon({ flag, size = 16 }: { flag: "pick" | "reject" | "none"; size?: number }) {
  if (flag === "pick") return <Check size={size} />;
  if (flag === "reject") return <X size={size} />;
  return <Flag size={size} />;
}
