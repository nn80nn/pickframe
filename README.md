[Русская версия](README.ru.md)

<img src="assets/icon.svg" width="64" height="64" alt="">

# PickFrame

PickFrame is a desktop photo viewer, culling tool, and editor for Windows. JPEG and RAW files with the same base name in the same folder share one thumbnail. Open either version from the viewer, compare shots side by side, and export your picks or edited copies.

[Download PickFrame for Windows x64](https://github.com/nn80nn/pickframe/releases/latest)

![PickFrame photo viewer with JPG and DNG variants and culling controls](assets/screenshots/viewer.webp)

## Interface

| Library | EXIF and histogram |
| --- | --- |
| ![Library grid with four JPEG and RAW pairs](assets/screenshots/library.webp) | ![Sunset photo with EXIF metadata and a histogram](assets/screenshots/details.webp) |

## Supported formats

- JPEG and JFIF, PNG and APNG, WebP, TIFF, GIF, BMP, ICO, TGA, PNM (PBM, PGM, PPM, PAM), and QOI.
- RAW, including CR2, CR3, NEF, ARW, RAF, DNG, ORF, RW2, and PEF. Coverage depends on the camera and shooting mode.

GIF, APNG, and animated WebP play in the viewer and use static thumbnails in the library. The viewer shows the first page of a multipage TIFF.

## Build from source

On Windows, install Node.js 22.12 or later, stable Rust, Microsoft C++ Build Tools with **Desktop development with C++**, and WebView2 Runtime.

```sh
npm ci
npm run tauri dev
```

On Windows, `npm run tauri build` creates an NSIS installer in `src-tauri/target/release/bundle/nsis/`. On Linux, development requires GTK 3 and WebKitGTK 4.1 development headers, pkg-config, and a system compiler. Use `npm run tauri build -- --no-bundle` for a local Linux build.

## Open files in Windows

After installation, right-click a supported file and choose **Open with → PickFrame** or **Preview with PickFrame** in the classic context menu. Select **Choose another app** if PickFrame is missing from the short list. For manual selection, the default installation path is `%LOCALAPPDATA%\PickFrame\pickframe.exe`. Windows keeps your current default app. You can also drag a file or folder into PickFrame.

In File Explorer, use the large icon view to see thumbnails. Windows handles JPEG thumbnails, and PickFrame supplies thumbnails from embedded RAW previews for extensions that lack a thumbnail handler. Explorer shows a file icon when the RAW file has no readable embedded preview. Full RAW viewing in PickFrame depends on Rawler's decoding support.

## Cull and export photos

1. Open a folder. PickFrame scans subfolders by default and shows each JPEG + RAW pair on a single tile.
2. Use the arrow keys to navigate or click a photo to open it. Pick an extension in the viewer. Use the scroll wheel to zoom, drag to pan, and use **Fit** or **1:1** to set the scale.
3. Press **P** to pick, **X** to reject, or **U** to clear the flag. Use **1–5** to rate a photo and **0** to clear its rating. Choose a color label in the photo details panel or open the keyboard shortcuts dialog from the toolbar.
4. Use **Ctrl/⌘ + click** to select individual photos or **Shift + click** for a range. You can also filter the library. Open **Export** to choose which photos and file variants to transfer and where to save them.
5. Rating and flag shortcuts apply to the entire selection. **Mark selected** also lets you set color labels. **Ctrl/⌘ + Z** undoes the last marking action in the open library. The keyboard shortcuts dialog lets you reassign navigation, ratings, flags, and other commands.

PickFrame keeps ratings, flags, color labels, and the last viewed photo in a separate SQLite database per folder. On Windows, those databases live in `%APPDATA%\app.pickframe.desktop\libraries`. PickFrame generates thumbnails and previews on demand and caches them separately.

Photo export preserves the subfolder structure and the original file bytes. **Copy** keeps the files in their original location. **Move** removes the originals after all selected variants of that photo have been saved. PickFrame reports a conflict when the destination name is already in use.

**Write XMP sidecars** creates one `.xmp` file per JPEG/RAW pair beside the originals or under matching subfolders at the destination. For other image formats, PickFrame appends `.xmp` to the full file name, for example `logo.png.xmp`. The sidecar includes the rating and color label and represents **Reject** with a rating of `-1`. Existing sidecars are preserved.

## Compare, organize, and view

Select two photos with **Ctrl/⌘ + click**, then choose **Compare** or press **C**. With one photo selected, PickFrame adds the neighboring shot. Zoom and pan stay in sync. Use **←/→** to choose which side receives ratings and flags, and **↑/↓** to change the photo on that side. Press **Esc** to return to the grid with both photos selected.

**Favorites** shows photos rated four or five stars. **Group similar photos** collapses similar shots from the same folder taken within five seconds. Click the photo count to expand the group. Ratings and filtered export apply to individual photos, including photos in collapsed groups. Search by file name, camera model, or capture date range.

The viewer includes **EXIF**, a histogram of the selected preview before adjustments, and a slideshow that advances every 3.5 seconds. Use **Preview adjustments** for exposure, white balance warmth, and symmetric crop. PickFrame saves these settings per photo. **Export adjusted JPEG** saves a separate copy with those adjustments.

Use **View panels** to hide the library and filters, photo details, zoom controls, navigation, status bar, or top bar. PickFrame remembers your choices across sessions. Press **F11** to hide the panels and **Esc** to restore the previous layout. **Fit** shows the entire photo, while **Fill** fills the viewer area.

## Edit an image

Open a photo and choose **Edit image**. Drag the crop box or its corners, enter pixel coordinates and dimensions, or choose an aspect ratio such as **1:1**, **3:2**, or **16:9**. You can also rotate in 90° steps, flip horizontally, adjust exposure and white balance warmth, and resize with linked or independent dimensions.

**Export copy** saves a separate file such as `IMG_001.DNG.edited.jpg`. Choose JPEG with adjustable quality, PNG with adjustable lossless compression, or lossless WebP. The editor exports a static 8-bit image and preserves the source file.

## Why RAW can look different

![DNG developed by PickFrame. The paired JPEG of the same scene appears at the top of this README](assets/screenshots/raw.webp)

RAW files contain camera data that needs to be rendered into an image. **Developed RAW** uses Rawler to render that data. **Camera preview** shows the embedded image when the RAW file includes a readable preview. You can also select the paired JPG separately. Embedded previews can have lower resolution than the RAW image.

Microsoft Photos may show an embedded preview or render the RAW with its own decoder. White balance, color profiles, tone curves, and highlight handling can change the result. To compare the same file, start by switching **RAW rendering** to **Camera preview** in PickFrame.

## Publish a release

Push a version tag such as `v0.6.1` that matches the versions in `package.json` and `src-tauri/tauri.conf.json`. GitHub Actions runs the tests, builds the Windows x64 NSIS installer, and attaches it to the GitHub release. Rerunning the workflow replaces the installer for the same tag.

## Run tests

```sh
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml -p pickframe-core
npx playwright install chromium
npm run test:ui
```

To test RAW decoding, metadata, thumbnails, and indexing performance against sample files, set `PICKFRAME_RAW_SAMPLES` to the sample directory and run `cargo test --locked --manifest-path src-tauri/Cargo.toml -p pickframe-core -- --include-ignored --nocapture`.

The RAW decoder is distributed under LGPL-2.1. [Rawler](https://github.com/dnglab/dnglab/tree/main/rawler)

Windows Explorer context menus, RAW thumbnails, and registry cleanup on uninstall still need verification on a Windows installation.
