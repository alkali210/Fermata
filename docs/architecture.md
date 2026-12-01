# Fermata v0.1 Architecture

## 1. Layering & Dependency Boundaries

Fermata enforces strict separation between musical/visual domain logic, media engines, Electron IPC, and UI:

```text
src/core/            Pure TypeScript domain model & interfaces (ZERO Electron/React/DOM/Engine imports)
  time/              Rational numbers, rational FPS, and integer-microsecond frame clocks
  model/             Three-domain TimelineIR, deterministic Mulberry32 particles,
                     Unicode-safe filename helpers, versioned ProjectDocument/VisualPreset persistence
  interfaces/        Extension contracts: ScoreImporter, VideoExporter, PlatformAdapter

src/engines/         Modular media & GPU backends
  score/             MusicXML/MXL parsing, MuseScore playback alignment, transparent Verovio WASM,
                     deterministic scoreFollower (system slicer, staff-clamped cursor, notehead index)
  audio/             SpessaSynth deterministic offline PCM renderer, SMF builder,
                     PlaybackAudioEngine (Web Audio master clock) & slice/offset mixer
  renderer/          Native WebGPU context & WGSL offscreen/live 2D pipeline
                     (background.wgsl, bgBlur.wgsl, instancedRect.wgsl, hitLine.wgsl,
                      particle.wgsl, scoreOverlay.wgsl, bloom.wgsl)
  export/            WebCodecs/Mediabunny codec probe, streaming VideoExporter,
                     frozen-snapshot exportCoordinator with BoundedBitmapCache

electron/            Restricted Electron Main & Preload shell
  main/              ProjectAssetAuthorizer (`assetAuth.ts`), native file dialogs,
                     MuseScore Studio CLI conversion,
                     hidden title-bar window controls IPC, streaming FileHandle IPC,
                     WindowsPlatformAdapter
  preload/           Typed contextBridge API (`window.fermata` + `webUtils.getPathForFile`)

src/renderer/        React + Tailwind Studio Workbench + Zustand undo/redo store + P0 harness
```

## 2. Three-Domain Time Architecture

1. **Score Time (`ScoreTime`)**: Rational beat offsets (`{ measureIndex, beat: Rational, scoreElementId }`) and written `ScoreNote` entities.
2. **Performance Time (`PerformanceTimeMicros`)**: Branded integer microseconds after shared piecewise tempo-map evaluation, repeat/volta section expansion, and matched tie merging. `PerformanceNoteEvent` holds `scoreNoteIds: string[]` and `repeatOccurrence: number`.
3. **Composition Time (`CompositionTimeMicros`)**: Branded integer microseconds derived from frame index and rational frame rate (`frameIndexToMicros(frameIndex, fps)`), avoiding single-frame float accumulation across long 60 FPS exports.

## 3. Shared Live & Offline Rendering Pipeline

`WebGpuOffscreenRenderer` (`src/engines/renderer/offscreenRenderer.ts`) drives both the live `<canvas>` preview in `StageCanvas` and the `OffscreenCanvas` in `runFrozenExport`:

- **Uniform Logical Canvas Scaling & 2-Pass Gaussian Background Blur (`offscreenRenderer.ts`, `bgBlur.wgsl`):** Scales pixel-unit layout, waterfall, bloom, and particle parameters by `uiScale = Math.min(W, H) / 1080` so live preview matches 1080p/4K exports visually. Image backgrounds render into `bgHdrTexture` and optionally run horizontal/vertical separable Gaussian convolution via a half-resolution `bgBlurTexture` target before copying to `hdrTexture`.
- **Transparent Notation Overlay (`scoreFollower.ts`, `scoreOverlay.wgsl`):** Slices each `<g class="system">` cleanly before rasterization (`buildSingleSystemSvg`), filters cross-system continuation outlier boxes, computes symmetric staff-line cursor bounds (`cursorVMin..cursorVMax`), and caches `CursorRun[]` in a two-level `WeakMap` keyed by `ScoreLayoutIndex` + `TimelineIR['timemap']`. `scoreOverlay.wgsl` draws after falling notes so notes pass cleanly behind transparent staves, and highlights active notes solely on vector glyph ink (`texel.a > 0.05`) inside `highlightRects[16]`.
- **3D Keyboard, Hit Flares & SeeMusic-Style Particles (`instancedRect.wgsl`, `particle.wgsl`, `visualState.ts`):** Reserves `RESERVED_FIXED_RECTS = 320` instances for the fallboard rail, sculpted 3D white/black keys, black-key cast shadows, sustain pedal bar, and additive per-key hit-line contact flares (`flarePipeline`). `evaluateDeterministicParticlesAt()` generates seek- and export-identical spark streaks, bokeh orbs, and diamond star glints with sinusoidal horizontal drift and held-note shimmer purely from `TimelineIR` at `compositionMicros`.
- **Audio Engine & Request Isolation (`playbackEngine.ts`, `spessaEngine.ts`, `useProjectStore.ts`):** Supports local or embedded `.sf2` / `.sf3` synthesis, imported recordings and MuseScore renders, or silent playback. Request sequence tokens prevent stale `play()` rejections or slow project opens from overwriting newer state.

## 4. Streaming Export, Persistence & Security Baseline

- **Frozen Snapshot, Bounded Bitmap Cache & Exact Probing (`exportCoordinator.ts`, `codecProbe.ts`, `webcodecsExporter.ts`):** Clones `ProjectDocument` and `TimelineIR` at export start, probes exact `(width, height, fps, bitrate, codec, container)` support, uses `BoundedBitmapCache` (`4` entries / `48 MiB` LRU with prompt `.close()`) so long multi-system 4K exports stay bounded in memory, preserves Unicode score filenames via `buildDefaultExportFileName()`, and checks `AbortSignal` across preparation, encoding, and finalization.
- **Project-Scoped Authorization & Restricted IPC (`electron/main/index.ts`, `electron/main/assetAuth.ts`):** Verifies `event.sender === activeMainWindow.webContents`, resolves relative asset references against the active project directory with extension whitelists and `realpath` containment checks, requires explicit `dialog.showMessageBox` confirmation for external asset paths, revokes prior project grants when switching projects, and cleans up handles/temp `.part` files on failed export finalization.
- **Schema Validation & Sanitization:** Validates `ProjectDocument` and `VisualPreset` schemas (`persistence.ts`), enforces manifest-driven streaming 32 MiB / 500-entry ZIP limits plus zip-slip traversal rejection on `.mxl` imports (`musicXmlImporter.ts`), and sanitizes Verovio SVGs while preserving hollow `<polyline fill="none">` hairpins and multi-staff pedal markings (`svgSanitizer.ts`, `verovioEngine.ts`).

## 5. Three Extension Interfaces (v0.1 -> v0.2+)

1. **`ScoreImporter`** (`src/core/interfaces/scoreImporter.ts`) — `MusicXmlImporter` parses MusicXML/MXL and the normalized notation from MuseScore Studio.
2. **`VideoExporter`** (`src/core/interfaces/videoExporter.ts`) — v0.1: `WebCodecsMediabunnyExporter`; v0.2: `LocalFfmpegExporter`.
3. **`PlatformAdapter`** (`src/core/interfaces/platformAdapter.ts`) — v0.1: `WindowsPlatformAdapter`; v0.2: macOS adapter.
