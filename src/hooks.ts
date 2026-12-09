import { type RefObject, useEffect, useLayoutEffect, useState } from "react";
import { type ImageResult, type ImageSize, LibraryImages } from "./api";

export function useElementSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const { clientWidth: width, clientHeight: height } = element;
      setSize((current) => current.width === width && current.height === height ? current : { width, height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

export function usePhotoImage(images: LibraryImages, id: string, file: number, size: ImageSize): ImageResult {
  const [result, setResult] = useState<{
    images: LibraryImages;
    id: string;
    file: number;
    size: ImageSize;
    url?: string;
    error?: string;
  }>();
  useEffect(() => images.subscribe(id, file, size, (data) => {
    setResult({ images, id, file, size, ...data });
  }), [images, id, file, size]);
  return result?.images === images && result.id === id && result.file === file && result.size === size
    ? result
    : {};
}
