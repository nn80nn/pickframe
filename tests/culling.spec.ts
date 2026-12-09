import { expect, test, type Page } from "@playwright/test";

declare global {
  interface Window {
    fixtureDrag(event: string, paths: string[]): void;
  }
}

async function openLibrary(page: Page, withOtherImages = false, withRaw = false) {
  // Mock only native Tauri commands. The tests drive the built-in grid, viewer and culling controls.
  await page.addInitScript(({ withOtherImages, withRaw }) => {
    const photos = ["Frame A", "Frame B", "Frame C", "Frame D"].map((name, index) => ({
      id: String(index),
      name,
      directory: "",
      files: [{ kind: "jpeg", name: `${name}.jpg` }],
      marks: { rating: [0, 0, 4, 5][index], flag: "none", color: "none" },
    }));
    if (withOtherImages) {
      photos.push({
        id: "4", name: "logo.png", directory: "", files: [{ kind: "png", name: "logo.png" }],
        marks: { rating: 0, flag: "none", color: "none" },
      });
    }
    if (withRaw) photos[0].files.push({ kind: "raw", name: "Frame A.dng" });
    const preview = (width: number, height: number) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "steelblue";
      context.fillRect(0, 0, width, height);
      return canvas.toDataURL();
    };
    const fixtures = new Map([
      ["thumbnail", preview(160, 100)],
      ["wide", preview(1600, 1000)],
      ["portrait", preview(1200, 1800)],
      ["camera", preview(800, 500)],
    ]);
    const metadata = [
      { camera: "Sony A7", lens: "35 mm", takenAt: "2026-03-01T10:00:00", iso: 400 },
      { camera: "Sony A7", takenAt: "2026-03-01T10:00:02" },
      { camera: "Nikon Z6", takenAt: "2026-07-14T10:00:00" },
      { camera: "Sony A7", takenAt: "2026-07-15T10:00:00" },
    ];
    const library = () => ({
      session: 1, folder: "/photos", name: "Photos", photos: structuredClone(photos),
      recursive: true, lastViewed: null, skippedEntries: 0,
    });
    const records = new Map<number, (event: unknown) => void>();
    const listeners = new Map<string, number>();
    const calls: { command: string; args: unknown }[] = [];
    type Marks = typeof photos[0]["marks"];
    type Args = {
      id: string; ids: string[]; size: string; kind: string; patch: Partial<Marks>;
      items: { id: string; marks: Marks }[]; event: string; handler: number; path: string;
      options: { title: string };
    };

    Object.assign(window, {
      isTauri: true,
      fixtureCalls: calls,
      fixtureDrag(event: string, paths: string[]) {
        records.get(listeners.get(event)!)?.({ event, payload: { paths, position: { x: 200, y: 200 } } });
      },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback(callback: (event: unknown) => void) {
          const id = records.size + 1;
          records.set(id, callback);
          return id;
        },
        convertFileSrc: (path: string) => fixtures.get(path),
        async invoke(command: string, args: Args) {
          calls.push({ command, args });
          switch (command) {
            case "plugin:event|listen": listeners.set(args.event, args.handler); return args.handler;
            case "open_launch_file": return null;
            case "plugin:dialog|open": return args.options.title === "Open a photo folder" ? "/photos" : "/out";
            case "open_library": return library();
            case "open_path": return { library: { ...library(), session: 2 }, photo: args.path.endsWith(".jpg") ? { id: "2", file: 0 } : null };
            case "photo_image": return args.size === "thumbnail" ? "thumbnail"
              : args.size === "camera" ? "camera" : args.id === "1" ? "portrait" : "wide";
            case "remember_photo": return;
            case "mark_photos": return args.ids.map((id) => {
              const photo = photos.find((photo) => photo.id === id)!;
              const before = { ...photo.marks };
              photo.marks = { ...before, ...args.patch };
              return { id, before, after: { ...photo.marks } };
            });
            case "restore_marks": {
              for (const { id, marks } of args.items) photos[Number(id)].marks = { ...marks };
              return;
            }
            case "read_photo_metadata": return metadata[Number(args.id)];
            case "analyse_library": return args.ids.map((id) => ({
              id,
              ...(args.kind === "metadata" ? { metadata: metadata[Number(id)] } : {
                signature: { hash: "a1b2c3d4a1b2c3d4", timestamp: Number(id) <= 1 ? 1000 + Number(id) : 1500 + Number(id) * 100 },
              }),
            }));
            case "photo_histogram": return Array.from({ length: 4 }, () => Array.from({ length: 64 }, (_, bin) => bin));
            case "export_xmp": return { written: args.ids.length, errors: [] };
            case "transfer_photos": return { copied: args.ids.length, moved: 0, skippedPhotos: 0, errors: [] };
            case "export_adjusted": return "/out/Frame A.jpg.adjusted.jpg";
            case "export_edited": return { path: "/out/Frame A.dng.edited.png", width: 320, height: 320, bytes: 1024 };
            default: throw new Error(`Unhandled Tauri command: ${command}`);
          }
        },
      },
    });
  }, { withOtherImages, withRaw });
  await page.goto("/");
  await page.getByRole("button", { name: "Choose folder" }).click();
}

test("switches RAW source and exports a cropped, rotated and resized copy", async ({ page }) => {
  await openLibrary(page, false, true);
  await page.getByRole("button", { name: "Open Frame A" }).click();
  await page.getByRole("button", { name: "DNG", exact: true }).click();
  const image = page.getByRole("img", { name: "Frame A.dng" });
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1600);
  await page.getByLabel("RAW rendering").selectOption("camera");
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(800);
  await page.getByText("Histogram", { exact: true }).click();
  await expect(page.getByRole("img", { name: /luminance histogram/ })).toBeVisible();
  await page.getByRole("button", { name: "Edit image" }).click();

  const editor = page.getByRole("dialog", { name: "Edit image" });
  await editor.getByRole("button", { name: "Rotate right" }).click();
  await editor.getByRole("button", { name: "Flip horizontally" }).click();
  await editor.getByLabel("Aspect ratio").selectOption("1:1");
  await expect(editor.getByLabel("Crop width")).toHaveValue("500");
  await expect(editor.getByLabel("Crop height")).toHaveValue("500");
  await editor.getByLabel("Output width").fill("320");
  await expect(editor.getByLabel("Output height")).toHaveValue("320");
  await editor.getByRole("combobox", { name: "Format", exact: true }).selectOption("png");
  await editor.getByLabel("PNG compression").selectOption("100");
  await editor.getByRole("button", { name: "Choose folder…" }).click();
  await editor.getByRole("button", { name: "Export copy" }).click();
  await expect(editor.getByText("Edited copy saved")).toBeVisible();

  const calls = await page.evaluate(() => (window as unknown as {
    fixtureCalls: { command: string; args: unknown }[];
  }).fixtureCalls);
  expect(calls).toContainEqual({ command: "photo_histogram", args: { session: 1, id: "0", file: 1, size: "camera" } });
  expect(calls).toContainEqual({
    command: "export_edited",
    args: {
      session: 1, id: "0", file: 1, destination: "/out",
      options: {
        crop: { x: 0, y: 0.1875, width: 1, height: 0.625 },
        rotation: 1, flipHorizontal: true, width: 320, height: 320,
        format: "png", quality: 100, exposure: 0, warmth: 0, source: "camera",
      },
    },
  });
  await editor.getByRole("button", { name: "Done" }).click();
  await expect(editor).toHaveCount(0);
});

test("compares two selected frames and synchronizes zoom and pan", async ({ page }) => {
  await openLibrary(page);
  await page.getByRole("button", { name: "Open Frame A" }).click({ modifiers: ["Control"] });
  await page.getByRole("button", { name: "Open Frame B" }).click({ modifiers: ["Control"] });
  await page.getByRole("button", { name: "Compare" }).click();

  const left = page.getByRole("region", { name: "Left photo" });
  const right = page.getByRole("region", { name: "Right photo" });
  await expect(left.getByRole("button", { name: "Frame A" })).toBeVisible();
  await expect(right.getByRole("button", { name: "Frame B" })).toHaveAttribute("aria-pressed", "true");
  await left.getByRole("button", { name: "1:1", exact: true }).click();
  await expect(left.getByText("100%")).toBeVisible();
  await expect(right.getByText("100%")).toBeVisible();

  const leftImage = left.getByRole("img", { name: "Frame A.jpg" });
  const rightImage = right.getByRole("img", { name: "Frame B.jpg" });
  await expect(leftImage).toHaveCSS("width", "1600px");
  await expect(rightImage).toHaveCSS("width", "1200px");
  const viewport = await left.locator(".viewfinder").boundingBox();
  expect(viewport).not.toBeNull();
  const x = viewport!.x + viewport!.width / 2;
  const y = viewport!.y + viewport!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 80, y + 40);
  await page.mouse.up();
  await expect(leftImage).toHaveCSS("transform", "matrix(1, 0, 0, 1, -720, -460)");
  await expect(rightImage).toHaveCSS("transform", "matrix(1, 0, 0, 1, -540, -828)");

  await right.getByRole("button", { name: "Fit" }).click();
  await expect(left.getByRole("button", { name: "Fit" })).toHaveAttribute("aria-pressed", "true");
});

test("shows, filters, opens, and exports a PNG alongside photos", async ({ page }) => {
  await openLibrary(page, true);
  const png = page.getByRole("button", { name: "Open logo.png" });
  await expect(png.getByText("PNG", { exact: true })).toBeVisible();
  await page.getByLabel("Filter by format").selectOption("png");
  await expect(page.getByText("1 of 5 photos", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Frame A" })).toHaveCount(0);
  await png.click();
  await expect(page.locator(".viewfinder img")).toHaveClass(/full-photo image-transparency/);
  await expect(page.getByRole("button", { name: "PNG", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Files").selectOption("otherImages");
  await dialog.getByRole("button", { name: "Choose folder…" }).click();
  await dialog.getByRole("button", { name: "Copy files" }).click();
  await expect(dialog.getByText("1 copied", { exact: true })).toBeVisible();
});

test("replaces a comparison frame and marks the active side", async ({ page }) => {
  await openLibrary(page);
  await page.keyboard.press("c");
  const left = page.getByRole("region", { name: "Left photo" });
  const right = page.getByRole("region", { name: "Right photo" });
  await expect(left.getByRole("button", { name: "Frame A" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(left.getByRole("button", { name: "Frame C" })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(right.getByRole("button", { name: "Frame B" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("p");
  await page.keyboard.press("5");
  const inspector = page.getByRole("complementary", { name: "Photo details" });
  await expect(inspector.getByRole("button", { name: "Pick", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(inspector.getByRole("button", { name: "Rate 5 stars" })).toHaveAttribute("aria-pressed", "true");

  await page.keyboard.press("ArrowLeft");
  await expect(inspector.getByRole("button", { name: "Pick", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(inspector.getByRole("button", { name: "Rate 4 stars" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Open Frame B" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Open Frame C" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: /Favorites/ }).click();
  await expect(page.getByText("3 of 4 photos", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Frame A" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open Frame B" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Frame C" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Frame D" })).toBeVisible();
  await page.getByRole("button", { name: "Open Frame B" }).click();
  await page.keyboard.press("2");
  await expect(page.getByRole("heading", { name: "Frame C", level: 1 })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("2 of 4 photos", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Frame B" })).toHaveCount(0);
  await page.getByRole("button", { name: /All photos/ }).click();
  await expect(page.getByRole("button", { name: "Open Frame B" })).toBeVisible();
});

test("collapses similar shots, filters EXIF, and shows the original histogram", async ({ page }) => {
  await openLibrary(page);
  await page.getByRole("button", { name: "Group similar photos" }).click();
  const burst = page.getByRole("button", { name: "Expand series of 2 photos" });
  await expect(burst).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Frame B" })).toHaveCount(0);
  await burst.click();
  await expect(page.getByRole("button", { name: "Open Frame B" })).toBeVisible();
  await page.getByRole("button", { name: "Collapse series of 2 photos" }).click();
  await expect(page.getByRole("button", { name: "Open Frame B" })).toHaveCount(0);

  await page.getByLabel("Search filename").fill("frame c");
  await expect(page.getByText("1 of 4 photos", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByText("Camera and date", { exact: true }).click();
  await page.getByRole("searchbox", { name: "Camera" }).fill("sony");
  await page.getByLabel("From", { exact: true }).fill("2026-07-01");
  await expect(page.getByText("1 of 4 photos", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Frame D" })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();

  await page.getByRole("button", { name: "Open Frame A" }).click();
  await page.getByText("EXIF", { exact: true }).click();
  await expect(page.getByText("Sony A7", { exact: true })).toBeVisible();
  await expect(page.getByText("35 mm", { exact: true })).toBeVisible();
  await page.getByText("Histogram", { exact: true }).click();
  await expect(page.getByRole("img", { name: /luminance histogram/ })).toBeVisible();
});

test("applies batch marks, undoes them, and exports one sidecar per selected frame", async ({ page }) => {
  await openLibrary(page);
  await page.getByRole("button", { name: "Open Frame A" }).click({ modifiers: ["Control"] });
  await page.getByRole("button", { name: "Open Frame B" }).click({ modifiers: ["Control"] });
  await page.getByRole("button", { name: "Mark selected" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Rating").selectOption("4");
  await dialog.getByLabel("Flag").selectOption("pick");
  await dialog.getByLabel("Color label").selectOption("green");
  await dialog.getByRole("button", { name: "Apply marks" }).click();
  const picks = page.getByRole("button", { name: /Picks/ });
  await expect(picks).toHaveText("Picks2");

  await page.getByRole("button", { name: "Export" }).click();
  await dialog.getByLabel("Action").selectOption("xmp");
  await dialog.getByRole("button", { name: "Write sidecars" }).click();
  await expect(dialog.getByText("2 XMP sidecars written")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  await page.keyboard.press("Control+z");
  await expect(picks).toHaveText("Picks0");
  await expect(page.getByRole("button", { name: "Undo marks" })).toHaveCount(0);
});

test("rebinds a shortcut, opens a dropped photo, saves corrections and advances a slideshow", async ({ page }) => {
  await openLibrary(page);
  await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
  await page.getByRole("button", { name: "Change shortcut for Pick" }).click();
  await page.keyboard.press("k");
  await expect(page.getByRole("button", { name: "Change shortcut for Pick" })).toHaveText("K");
  await page.getByRole("button", { name: "Change shortcut for Rate four stars" }).click();
  await page.keyboard.press("j");
  await expect(page.getByRole("button", { name: "Change shortcut for Rate four stars" })).toHaveText("J");
  await page.getByRole("button", { name: "Close dialog" }).click();

  await page.evaluate(() => {
    window.fixtureDrag("tauri://drag-enter", ["/photos/Frame C.jpg"]);
  });
  await expect(page.getByText("Drop a photo or folder to open it")).toBeVisible();
  await page.evaluate(() => {
    window.fixtureDrag("tauri://drag-drop", ["/photos/Frame C.jpg"]);
  });
  await expect(page.getByRole("heading", { name: "Frame C", level: 1 })).toBeVisible();
  await page.keyboard.press("k");
  await expect(page.getByRole("button", { name: "Pick", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("j");
  await expect(page.getByRole("button", { name: "Rate 4 stars" })).toHaveAttribute("aria-pressed", "true");
  await page.getByText("Preview adjustments", { exact: true }).click();
  const crop = page.getByRole("slider", { name: "Crop border (%)" });
  await crop.fill("12");
  await expect(page.getByRole("img", { name: "Frame C.jpg" })).toHaveCSS("clip-path", "inset(12%)");
  await page.getByRole("button", { name: "Export adjusted JPEG" }).click();
  await expect(page.getByText(/Saved .*adjusted.jpg/)).toBeVisible();

  await page.getByRole("button", { name: "Play slideshow" }).click();
  await expect(page.getByRole("heading", { name: "Frame D", level: 1 })).toBeVisible({ timeout: 8000 });
  await page.getByRole("button", { name: "Pause slideshow" }).click();
  await page.getByRole("button", { name: "Previous photo" }).click();
  await page.getByText("Preview adjustments", { exact: true }).click();
  await expect(page.getByRole("slider", { name: "Crop border (%)" })).toHaveValue("12");
});

test("uses the available preview area and remembers hidden panels", async ({ page }) => {
  await openLibrary(page);
  await page.getByRole("button", { name: "Open Frame A" }).click();
  const viewer = page.locator(".viewfinder");
  const photo = viewer.getByRole("img", { name: "Frame A.jpg" });
  await expect(photo).toHaveClass("full-photo");
  await expect(page.getByRole("complementary", { name: "Library navigation" })).toHaveCount(0);
  const initialViewer = (await viewer.boundingBox())!;
  const initialPhoto = (await photo.boundingBox())!;
  await page.getByRole("button", { name: "Fill", exact: true }).click();
  await expect(page.getByRole("button", { name: "Fill", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await photo.boundingBox())!.width).toBeGreaterThanOrEqual(initialViewer.width - 1);
  await page.getByRole("button", { name: "Fit", exact: true }).click();

  const panels = page.getByRole("button", { name: "View panels" });
  await panels.click();
  const options = page.getByRole("group", { name: "Visible panels" });
  await options.getByLabel("Photo details").uncheck();
  await options.getByLabel("Zoom controls").uncheck();
  await options.getByLabel("Photo navigation").uncheck();
  await panels.click();
  await expect(page.getByRole("complementary", { name: "Photo details" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Fit" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Next photo" })).toHaveCount(0);
  await expect.poll(async () => (await viewer.boundingBox())!.width).toBeGreaterThan(initialViewer.width + 180);
  await expect.poll(async () => (await photo.boundingBox())!.width).toBeGreaterThan(initialPhoto.width + 80);

  await page.getByRole("button", { name: "Focus mode", exact: true }).click();
  await expect(page.getByRole("button", { name: "Exit focus mode" })).toBeVisible();
  await expect.poll(async () => (await viewer.boundingBox())!.height).toBe(820);
  await page.keyboard.press("Escape");
  await expect(panels).toBeVisible();
  await expect(page.getByRole("heading", { name: "Frame A", level: 1 })).toBeVisible();

  await panels.click();
  await options.getByLabel("Application toolbar").click();
  await expect(page.locator(".app-header")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open folder" })).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: "Choose folder" }).click();
  await expect(page.getByRole("complementary", { name: "Library navigation" })).toBeVisible();
  await page.getByRole("button", { name: "Open Frame A" }).click();
  await expect(page.locator(".app-header")).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Photo details" })).toHaveCount(0);
  await panels.click();
  await options.getByRole("button", { name: "Reset panels" }).click();
  await expect(page.getByRole("complementary", { name: "Photo details" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Fit" })).toBeVisible();
});
