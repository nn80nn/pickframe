export interface Dimensions {
  width: number;
  height: number;
}

export interface Crop extends Dimensions {
  x: number;
  y: number;
}

export type Corner = "nw" | "ne" | "sw" | "se";
export const fullCrop: Crop = { x: 0, y: 0, width: 1, height: 1 };

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function pixels(crop: Crop, image: Dimensions): Crop {
  const x = clamp(Math.round(crop.x * image.width), 0, image.width - 1);
  const y = clamp(Math.round(crop.y * image.height), 0, image.height - 1);
  const right = clamp(Math.round((crop.x + crop.width) * image.width), x + 1, image.width);
  const bottom = clamp(Math.round((crop.y + crop.height) * image.height), y + 1, image.height);
  return { x, y, width: right - x, height: bottom - y };
}

export function normalize(crop: Crop, image: Dimensions): Crop {
  return {
    x: crop.x / image.width,
    y: crop.y / image.height,
    width: crop.width / image.width,
    height: crop.height / image.height,
  };
}

export function flipCrop(crop: Crop): Crop {
  return { ...crop, x: 1 - crop.x - crop.width };
}

export function rotateCrop(crop: Crop, clockwise: boolean): Crop {
  return {
    x: clockwise ? 1 - crop.y - crop.height : crop.y,
    y: clockwise ? crop.x : 1 - crop.x - crop.width,
    width: crop.height,
    height: crop.width,
  };
}

export function fitCrop(crop: Crop, ratio: number): Crop {
  const maxWidth = Math.min(1, ratio);
  const area = crop.width * crop.height;
  const width = Math.min(maxWidth, Math.sqrt(area * ratio));
  const height = width / ratio;
  return {
    x: clamp(crop.x + (crop.width - width) / 2, 0, 1 - width),
    y: clamp(crop.y + (crop.height - height) / 2, 0, 1 - height),
    width,
    height,
  };
}

export function dragCrop(
  crop: Crop, handle: Corner | "move", dx: number, dy: number, image: Dimensions, ratio: number | null,
): Crop {
  if (handle === "move") {
    return { ...crop, x: clamp(crop.x + dx, 0, 1 - crop.width), y: clamp(crop.y + dy, 0, 1 - crop.height) };
  }

  const left = handle.endsWith("w");
  const top = handle.startsWith("n");
  const anchorX = left ? crop.x + crop.width : crop.x;
  const anchorY = top ? crop.y + crop.height : crop.y;
  const maxWidth = left ? anchorX : 1 - anchorX;
  const maxHeight = top ? anchorY : 1 - anchorY;
  let width = clamp(crop.width + (left ? -dx : dx), 1 / image.width, maxWidth);
  let height = clamp(crop.height + (top ? -dy : dy), 1 / image.height, maxHeight);
  if (ratio) {
    const max = Math.min(maxWidth, maxHeight * ratio);
    const min = Math.max(1 / image.width, ratio / image.height);
    // Project the pointer onto the aspect-locked diagonal using equal weights in image pixels.
    const slope = image.height / (ratio * image.width);
    width = clamp((width + height * ratio * slope ** 2) / (1 + slope ** 2), min, max);
    height = width / ratio;
  }
  return { x: left ? anchorX - width : anchorX, y: top ? anchorY - height : anchorY, width, height };
}
