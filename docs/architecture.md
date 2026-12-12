# Fermata v0.1 Architecture

## 1. Layering & Dependency Boundaries

Fermata enforces strict separation between musical/visual domain logic, media engines, Electron IPC, and UI:

```text
src/core/            Pure TypeScript domain model & interfaces (ZERO Electron/React/DOM/Engine imports)
  time/              Rational numbers, rational FPS, and integer-microsecond frame clocks
  model/             Three-domain TimelineIR, timing/lead-in resolution, stage layout,
                     per-track & stage-wide spatial gradients (noteGradient, stageColor),
                     deterministic particles & curl-noise stardust packing (visualState, stardust),
                     Unicode-safe filename helpers, versioned ProjectDocument/VisualPreset persistence
  interfaces/        Extension contracts: ScoreImporter, VideoExporter, PlatformAdapter,
                     BackgroundVideoFileAccess

src/shared/          Bilingual English / Simplified Chinese message catalogs & lookup helpers

src/engines/         Modular media & GPU backends
  score/             MusicXML/MXL parsing, MuseScore playback alignment, native MuseScore Studio 4
                     SVG/spos/mpos engraving (`museScoreSvg.ts`), transparent Verovio WASM, SVG
                     sanitization, deterministic scoreFollower (uniform system sizing, staff-clamped cursor)
  audio/             SpessaSynth deterministic offline PCM renderer, SMF builder,
                     PlaybackAudioEngine (Web Audio master clock) & slice/offset mixer
  renderer/          Native WebGPU context, synchronized linked background video decoder,
                     and WGSL live/offscreen 2D pipeline (background, bgBlur, beamLight, glassOptics,
                     instancedRect, keyboardLayer, hitLine, particle, stardust, scoreOverlay, bloom)
  export/            WebCodecs/Mediabunny codec probe, streaming VideoExporter,
                     frozen-snapshot exportCoordinator with BoundedBitmapCache

electron/            Restricted Electron Main & Preload shell
  main/              ProjectAssetAuthorizer (`assetAuth.ts`), bounded background video file IPC
                     (`backgroundVideoFile.ts`), native file dialogs, MuseScore Studio 4 CLI import,
                     hidden title-bar window controls IPC, streaming FileHandle IPC,
                     WindowsPlatformAdapter
  preload/           Typed contextBridge API (`window.fermata` + `webUtils.getPathForFile`)

src/renderer/        React + Tailwind Studio Workbench + Zustand undo/redo store + P0 harness
```

## 2. Three-Domain Time Architecture & Clocks

1. **Score Time (`ScoreTime`)**: Rational beat offsets (`{ measureIndex, beat: Rational, scoreElementId }`) and written `ScoreNote` entities.
2. **Performance Time (`PerformanceTimeMicros`)**: Branded integer microseconds after shared piecewise tempo-map evaluation, repeat/volta section expansion, and matched tie merging. `PerformanceNoteEvent` holds `scoreNoteIds: string[]` and `repeatOccurrence: number`.
3. **Composition Time (`CompositionTimeMicros`)**: Branded integer microseconds on the shared playback/export timeline.
   - **Lead-in & media alignment (`timing.ts`)**: Score following, falling notes, keyboard highlights, and particles evaluate at `perfMicros = compositionMicros - leadInMicros`. Linked background video tracks absolute `compositionMicros` (including during trimmed exports), while `audioOffsetMs` shifts only the external audio recording.
   - **Preview vs. export clocks (`playbackEngine.ts`, `exportCoordinator.ts`)**: Live preview follows the Web Audio master clock when audio playback is active and falls back to a monotonic wall clock otherwise (`Silent` or unbacked tracks). Offline export derives every frame timestamp purely from `trimStartMicros + frameIndexToMicros(frameIndex, fps)`, avoiding float drift across long 60 FPS renders.

## 3. Shared Live & Offline Rendering Pipeline

`WebGpuOffscreenRenderer` (`src/engines/renderer/offscreenRenderer.ts`) drives both the live `<canvas>` preview in `StageCanvas` and the `OffscreenCanvas` in `runFrozenExport`:

- **Uniform Logical Scaling & SDR/HDR Background Split (`offscreenRenderer.ts`, `bgBlur.wgsl`, `bloom.wgsl`):** Scales pixel-unit layout, waterfall, bloom, and particle parameters by `uiScale = Math.min(W, H) / 1080` so preview matches 1080p/1440p/4K exports visually. Image and decoded video backgrounds render into `bgHdrTexture` with optional 2-pass separable Gaussian blur (`bgBlurTexture`), stay outside foreground HDR bloom, and composite with the foreground after a 6-level Jimenez 13-tap downsample / 9-tap tent-filter upsample HDR bloom pyramid and tonemapping so media preserves accurate SDR color. Linked background video frames are decoded via bounded, project-authorized range reads through Electron IPC (`backgroundVideoFile.ts`, `backgroundVideo.ts`).
- **Configurable Score Layer & Glass Optics (`museScoreSvg.ts`, `scoreFollower.ts`, `scoreOverlay.wgsl`, `glassOptics.wgsl`):** `.mscz` imports render directly from MuseScore Studio 4's native exported SVGs plus `.mpos`/`.spos` position maps (preserving MuseScore's exact engraving, pedals, and system breaks, and embedding them in `.fermata.json` for offline reopen), while MusicXML/MXL and legacy `.mscz` files render via Verovio WASM. Both paths slice single systems with uniform cross-system staff sizing (`buildSingleSystemSvg`), optionally stack `1–8` systems into uniform-scale display pages (`buildScoreDisplayPageSvg` / `getScoreDisplayPages`) with page-turn fade, clamp cursor bounds symmetrically to the active system's staff lines (`cursorVMin..cursorVMax`), and highlight active notes solely on vector glyph ink (`texel.a > 0.05`) inside `highlightRects[16]`. `score.layer` (`above-notes` / `below-notes`) controls draw order relative to falling notes; frosted and liquid-glass score backplates blur/refract layers behind them, while `acrylic` and `liquid-glass` notes (`glassNotePipeline`) sample the stage and, when `below-notes`, a scratch copy containing the score.
- **Waterfall Materials, Spatial Gradients & Keyboard (`instancedRect.wgsl`, `keyboardLayer.wgsl`, `stageColor.ts`):** Dynamically reserves `fixedRectBudget` for keys, shadows, contact flares, and light bands before filling visible waterfall notes across all 9 materials (including blown-glass `glass-capsule` and cut-gemstone `crystal`). In `stage-gradient` mode, notes, active keys, hit-line light fields, flares, light bands, and particles sample the same multi-stop spatial gradient (`sRGB` interpolation converted to linear RGB). Translucent keyboards render into an isolated scratch layer (`keyboardLayerPipeline`) so white keys never bleed through black keys.
- **Deterministic Particles, Fluid Stardust & Aerodynamic Streamlines (`visualState.ts`, `stardust.ts`, `particle.wgsl`, `stardust.wgsl`):** All particle modes evaluate purely from `TimelineIR` at `perfMicros` with no mutable frame history. `stardustPipeline` advects up to 48,000 GPU grains and subtle volumetric mist puffs through an analytical C² 2D curl-noise field in 1080p logical space, paired with fast double-tapered aerodynamic streamlines (`ribbon`) driven by exponential air drag and the exact same 2D curl-noise wind field.
- **Audio Engine & Request Isolation (`playbackEngine.ts`, `spessaEngine.ts`, `useProjectStore.ts`):** Supports local or embedded `.sf2` / `.sf3` synthesis, imported recordings and MuseScore renders, or silent playback. Request-generation guards prevent stale async opens, decodes, or `play()` rejections from overwriting newer state.

## 4. Streaming Export, Persistence & Security Baseline

- **Frozen Snapshot, Bounded Bitmap Cache & Exact Probing (`exportCoordinator.ts`, `codecProbe.ts`, `webcodecsExporter.ts`):** Deep-clones `ProjectDocument` and shallow-copies the effective `TimelineIR` at export start, probes exact `(width, height, fps, bitrate, codec, container)` support, uses `BoundedBitmapCache` (`4` entries / `48 MiB` LRU with prompt `.close()`) so multi-system 4K exports stay bounded in memory, preserves Unicode score filenames via `buildDefaultExportFileName()`, and checks `AbortSignal` across preparation, encoding, and finalization.
- **Project-Scoped Authorization & Restricted IPC (`electron/main/index.ts`, `electron/main/assetAuth.ts`, `electron/main/backgroundVideoFile.ts`):** Verifies `event.sender === activeMainWindow.webContents`, resolves relative asset references against the active project directory with extension whitelists and `realpath` containment checks, serves linked video streams through bounded byte-range IPC reads, requires explicit `dialog.showMessageBox` confirmation for external asset paths, revokes prior grants when switching projects, and cleans up handles/temp `.part` files on failed export finalization.
- **Schema Validation & Sanitization:** Validates `ProjectDocument` and `VisualPreset` schemas with legacy hydration (`persistence.ts`), enforces manifest-driven streaming 32 MiB / 500-entry ZIP limits plus zip-slip traversal rejection on `.mxl` imports (`musicXmlImporter.ts`), and sanitizes Verovio SVGs while preserving hollow `<polyline fill="none">` hairpins and multi-staff pedal markings (`svgSanitizer.ts`, `verovioEngine.ts`).

## 5. Extension Interfaces

1. **`ScoreImporter`** (`src/core/interfaces/scoreImporter.ts`) — `MusicXmlImporter` parses MusicXML/MXL and normalized MuseScore Studio 4 notation.
2. **`VideoExporter`** (`src/core/interfaces/videoExporter.ts`) — `WebCodecsMediabunnyExporter` encodes fixed-timestep MP4/WebM streams.
3. **`PlatformAdapter`** (`src/core/interfaces/platformAdapter.ts`) — `WindowsPlatformAdapter` handles desktop integration and file dialogs.
4. **`BackgroundVideoFileAccess`** (`src/core/interfaces/backgroundVideoFileAccess.ts`) — provides bounded authorized range reads for linked background video decoding.
