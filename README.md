# Fermata

Fermata is an open-source, GPU-accelerated 2D MusicXML score and piano waterfall visualizer for desktop (Windows 10/11 x64 first, cross-platform core architecture). It renders MusicXML, MXL, and MuseScore `.mscz` scores with transparent vector staves, synchronized playback cursors and notehead highlights, 2D/3D-styled waterfall notes, sculpted piano keys, deterministic particle effects, and HDR bloom, paired with custom SoundFont synthesis, external recording alignment, and zero-FFmpeg WebCodecs/Mediabunny offline video export.

See the [User Guide](docs/user-guide.md) for usage and [Architecture](docs/architecture.md) for system design.

## Features

- **MusicXML & MXL Import (`ScoreImporter`):** Offline import of `.musicxml`, `.xml`, and compressed `.mxl` (with zip-slip traversal protection, manifest-driven rootfile resolution including extensionless entries, and streaming 32 MiB / 500-entry decompression limits). Preserves grand-staff voices, chords, cross-staff notes, tie chains, independent repeat sections/volta endings, shared piecewise global tempo maps (including `<direction>` offsets and direct `<measure><sound tempo>`), and multi-part sustain pedal events.
- **MuseScore Studio 4 Import:** Open or drop a `.mscz` file to import notation, tempo, and dynamics via local MuseScore Studio 4. Fermata lays out transparent score lines and imports embedded audio/SoundFonts or renders MuseScore's playback with locally installed sounds. Saved Fermata projects reopen without MuseScore. See the [user guide](docs/user-guide.md#1-importing-a-score) for setup.
- **Transparent Vector Notation (Verovio 6.4.1 WASM):** Native transparent SVG engraving with single-system SVG byte-slicing (`buildSingleSystemSvg`) that preloads upcoming score systems asynchronously, continuous multi-staff pedal bracket/symbol normalization, stroked hollow hairpins, layout-aware monotonic playback cursor clamped symmetrically to staff bounds, vector-only notehead glyph ink highlighting, zoom & vertical position controls, configurable **Score layer** (`Above notes` / `Below notes`), instant cut or smooth fade transitions, and optional frosted-glass or refractive liquid-glass backplates.
- **Native WebGPU Stage:** A shared 3-zone layout (Score / Waterfall / Keyboard) for preview and export; solid, gradient, image, and synchronized linked video backgrounds; 9 waterfall note styles (including opal glass, frosted acrylic, refractive liquid glass, blown-glass capsule, and faceted crystal); per-track gradients or stage-wide multi-stop spatial gradient coloring; a sculpted keyboard with width/offset positioning; configurable hit-line beams (including filament), contact effects, and animated light bands; 10 deterministic particle styles (including GPU curl-noise **Fluid stardust** with subtle volumetric mist and aerodynamic curl-field **Ribbons**); and HDR bloom.
- **Audio Engine (SpessaSynth + Web Audio):** Local `.sf2` / `.sf3` SoundFont synthesis via SpessaSynth with multi-channel same-pitch isolation, external recording import (`WAV/MP3/FLAC/OGG/M4A`) with live millisecond offset sync, `Silent` default source for instrument-free score/video workflows, and request-generation cancellation across pause, seek, and project switches.
- **Fixed-Timestep Export (`VideoExporter`):** Supports 16:9 (`1080p`, `1440p`, `4K`) and 9:16 (`1080x1920`, `2160x3840`) at `30`/`60` FPS into MP4 (H.264/HEVC + AAC) or WebM (VP9 + Opus) with exact resolution/FPS codec probing, sub-second trim accuracy, bounded LRU export system bitmap cache (`BoundedBitmapCache`), Unicode-preserving default filenames derived from imported score names, and disk streaming via Electron `FileHandle` IPC.
- **Studio Workbench & Persistence:** Dark desktop UI with Windows 11 caption controls, drag-and-drop import, 50-step Undo/Redo, `.fermata.json` projects with embedded asset support and project-scoped authorization for external files, `.preset.json` visual presets, and Windows NSIS packaging. Choose English, Simplified Chinese, or the system default from the toolbar.

## Keyboard Shortcuts

- `Space`: Play / Pause
- `Home`: Rewind to Trim In
- `Ctrl+Z`: Undo
- `Ctrl+Y` / `Ctrl+Shift+Z`: Redo

## Development

Requires **Node.js 22.12+**, **pnpm**, and a **WebGPU-capable GPU** (Windows x64 for the Electron harnesses and packaging).

```bash
# Install dependencies
pnpm install

# Launch interactive Electron studio workbench in dev mode
pnpm dev

# Run TypeScript checks (node + web tsconfigs)
pnpm typecheck

# Run Vitest unit tests (set FERMATA_TEST_MUSESCORE_PATH to enable live MuseScore CLI tests)
pnpm test

# Build main, preload, and renderer bundles
pnpm build

# Run empirical P0 verification (WebGPU, Codec Matrix, Verovio, SpessaSynth)
pnpm build && pnpm p0:verify

# Run end-to-end Studio Workbench UI, MXL reopen & 16:9 / 9:16 export smoke check
pnpm build && pnpm ui:smoke

# Package unpacked Windows x64 directory or NSIS installer
pnpm dist:win:dir
pnpm dist:win
```

## License

[MIT](LICENSE)
