# AGENTS.md

Repo-specific invariants and workflows for coding agents working in Fermata. See [docs/architecture.md](docs/architecture.md) for the high-level module map.

## Architectural Boundaries

- **`src/core/` stays pure TypeScript**: Never import Electron, React, DOM, WebGPU, or engine modules into `src/core/`.
- **Single renderer for preview and export**: Live playback (`StageCanvas.tsx`) and offline export (`exportCoordinator.ts`) both render through `WebGpuOffscreenRenderer` (`src/engines/renderer/offscreenRenderer.ts`). Any visual change must work identically in both paths and scale via `uiScale = Math.min(W, H) / 1080`.

## Time, Determinism & Rendering Invariants

- **Three time clocks**:
  - Score, waterfall notes, keyboard highlights, and particles evaluate at `perfMicros = compositionMicros - leadInMicros` (`src/core/model/timing.ts`).
  - Linked background video evaluates at absolute `compositionMicros`, including during trimmed exports (`exportCoordinator.ts`).
  - `audioOffsetMs` shifts only the external audio recording, never visuals or the score cursor.
- **Zero frame-to-frame mutable visual history**: All particle effects (`evaluateDeterministicParticlesAt` in `src/core/model/visualState.ts`, `packStardustEmitters` in `src/core/model/stardust.ts`) and animations must be pure functions of timestamp so scrubbing, playback, and offline export are bit-identical.
- **WGSL & buffer-layout coupling**:
  - Keep TypeScript buffer packing (`offscreenRenderer.ts`, `stardust.ts`, `visualState.ts`) strictly aligned with WGSL structs (`src/engines/renderer/shaders/*.wgsl`).
  - Avoid WGSL 1.0 reserved keywords (e.g., `meta`) as identifiers; `tsc` and `vitest` do **not** compile WGSL.
  - Keep SDR media backgrounds (`hasMedia`) composited outside foreground HDR bloom, and preserve optical backdrop capture for `acrylic` / `liquid-glass` notes and score backplates across both `score.layer` modes (`above-notes` / `below-notes`).

## State, Persistence, IPC & Localization

- **Persisted settings**: When adding or changing any `VisualPreset` or `ProjectDocument` field (`src/core/model/project.ts`), update defaults, strict validation, and backward-compatible legacy hydration for **both** `.fermata.json` projects and `.preset.json` presets in `src/core/model/persistence.ts`, and add round-trip/rejection cases in `tests/core/persistence.test.ts`.
- **Store safety**: Preserve undo/redo's in-memory asset state and the async request-generation guards in `src/renderer/store/useProjectStore.ts` (`tests/renderer/projectStore.test.ts`) so slow imports, audio decodes, or `play()` rejections never overwrite newer state.
- **Electron IPC & security**: Keep `electron/main/index.ts` handlers synchronized with `electron/preload/index.ts` and `electron/preload/index.d.ts`. Preserve `event.sender` checks, project-scoped asset authorization (`electron/main/assetAuth.ts`), and bounded byte-range video IPC reads (`electron/main/backgroundVideoFile.ts`).
- **Bilingual UI copy**: Any English UI label or diagnostic template added/changed in `src/renderer/` must have a matching Simplified Chinese entry in `src/shared/locale*.ts` (`tests/core/locale.test.ts` checks catalog integrity).

## Verification

- `pnpm typecheck` — runs `tsconfig.node.json` and `tsconfig.web.json`.
- `pnpm test` — runs Vitest in Node (`vitest.config.ts`). Real MuseScore CLI conversion tests are skipped unless `FERMATA_TEST_MUSESCORE_PATH` is set.
- **WebGPU / shader / export changes require Electron verification**: Run `pnpm build && pnpm ui:smoke` (validates real WebGPU compilation with zero `uncapturederror` via `webgpuContext.ts`, MXL save/reopen, undo/redo, and 16:9 / 9:16 MP4 export durations). When adding a new note/particle shader mode, exercise it in `StudioWorkbench.tsx`'s `--ui-smoke` routine.
- Run `pnpm build && pnpm p0:verify` when changing WebGPU device setup, codec probing, Verovio, or SpessaSynth primitives.
