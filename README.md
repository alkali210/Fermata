# Fermata

Fermata is an open-source, GPU-accelerated 2D MusicXML score and piano waterfall visualizer for desktop (Windows 10/11 x64 first, cross-platform core architecture). It renders MusicXML/MXL scores with transparent vector staves, synchronized playback cursors and notehead highlights, 2D waterfall notes, sculpted 3D piano keys, deterministic particle effects, and HDR Bloom, paired with custom SoundFont synthesis, external recording alignment, and zero-FFmpeg WebCodecs/Mediabunny offline video export.

## Features

- **MusicXML & MXL Import (`ScoreImporter`):** Offline import of `.musicxml`, `.xml`, and compressed `.mxl` (with zip-slip traversal protection, manifest-driven rootfile resolution including extensionless entries, and streaming 32 MiB / 500-entry decompression limits). Preserves grand-staff voices, chords, cross-staff notes, tie chains, independent repeat sections/volta endings, shared piecewise global tempo maps (including `<direction>` offsets and direct `<measure><sound tempo>`), and multi-part sustain pedal events.
- **MuseScore Studio Import:** Open or drop a `.mscz` file to import notation, tempo and dynamics from local MuseScore Studio. Fermata automatically lays out transparent score lines and imports embedded audio and SoundFonts or records MuseScore's playback with the locally installed sounds. Saved Fermata projects reopen without MuseScore. See the [user guide](docs/user-guide.md#1-importing-a-score) for setup.
- **Transparent Vector Notation (Verovio 6.4.1 WASM):** Native transparent SVG engraving with single-system SVG byte-slicing (`buildSingleSystemSvg`) and async bitmap pre-warming for stutter-free line changes, continuous multi-staff pedal bracket/symbol normalization, stroked hollow hairpins, layout-aware monotonic playback cursor clamped symmetrically to staff bounds, vector-only notehead glyph ink highlighting, zoom & vertical position controls, instant cut or smooth fade transitions, and an optional frosted-glass backplate.
- **Native WebGPU + WGSL 2D Stage:** Uniform logical canvas scaling (`Math.min(W, H) / 1080`) across live preview and export, 3-zone layout (Score / Waterfall / Keyboard), solid/gradient/image backgrounds (Cover/Contain + dim + 2-pass separable Gaussian blur), glossy falling waterfall notes passing behind transparent notation, 3D sculpted 88-key keyboard with fallboard rail and black-key cast shadows, additive per-key hit-line contact flares, deterministic rising spark/bokeh/star particles, and 4-level Dual Kawase HDR Bloom with ACES filmic tone mapping.
- **Audio Engine (SpessaSynth + Web Audio):** Local `.sf2` / `.sf3` SoundFont synthesis via SpessaSynth with multi-channel same-pitch isolation, external recording import (`WAV/MP3/FLAC/OGG/M4A`) with live millisecond offset sync, `Silent` default source for instrument-free score/video workflows, and request-generation cancellation across pause, seek, and project switches.
- **Fixed-Timestep Export (`VideoExporter`):** Supports 16:9 (`1080p`, `1440p`, `4K`) and 9:16 (`1080x1920`, `2160x3840`) at `30`/`60` FPS into MP4 (H.264/HEVC + AAC) or WebM (VP9 + Opus) with exact resolution/FPS codec probing, sub-second trim accuracy, bounded LRU export system bitmap cache (`BoundedBitmapCache`), Unicode-preserving default filenames derived from imported score names, and disk streaming via Electron `FileHandle` IPC.
- **Studio Workbench & Persistence:** Dark frameless-style desktop UI with hidden OS title bar and native-styled Windows 11 caption controls, drag-and-drop score and image background import, 50-step Undo/Redo, strictly validated `.fermata.json` project save/load (supporting embedded MXL/background restoration and project-scoped external asset authorization with user confirmation), `.preset.json` visual style presets, and Windows NSIS packaging via `electron-builder`.

## Keyboard Shortcuts

- `Space`: Play / Pause
- `Home`: Rewind to Trim In
- `Ctrl+Z`: Undo
- `Ctrl+Y` / `Ctrl+Shift+Z`: Redo

## Development

```bash
# Install dependencies
pnpm install

# Launch interactive Electron studio workbench in dev mode
pnpm dev

# Run TypeScript checks (node + web tsconfigs)
pnpm typecheck

# Run all Vitest unit tests (56 tests across 11 suites)
pnpm test

# Build main, preload, and renderer bundles
pnpm build

# Run empirical P0 verification (WebGPU, Codec Matrix, Verovio, SpessaSynth)
pnpm build && pnpm p0:verify

# Run end-to-end Studio Workbench UI, MXL reopen & 16:9 / 9:16 video/audio duration smoke check
pnpm build && pnpm ui:smoke

# Package unpacked Windows x64 directory or NSIS installer
pnpm dist:win:dir
pnpm dist:win
```

## License

[MIT](LICENSE)
