# Fermata v0.1 User Guide

## 1. Importing a Score
- Click **Open score** in the frameless-style top bar (or drag and drop directly onto the stage) to load `.musicxml`, `.xml`, or `.mxl` files.
- Click **Demo** to load the built-in *Prelude in C* grand-staff piano piece immediately.
- Drag the empty area of the top bar to reposition the window, double-click it to maximize/restore, or use the top-right window controls (`Minimize`, `Maximize`, `Close`).

## 2. Styling the Stage & Score
- **Stage tab:** Toggle visibility of the Score, Waterfall, and Keyboard zones, adjust keyboard height and zone gaps/padding, and select a **Solid**, **Linear**, **Radial**, or **Image** background. You can drag and drop `.png`/`.jpg`/`.webp` images onto the preview and smooth them cleanly with the **Background blur** slider.
- **Score tab:** Toggle dark-mode ink inversion, customize notation color, **Zoom scale**, **Vertical position**, active-note highlight color (highlights only vector notehead strokes), staff-clamped playback cursor line, **Fade on line change**, and an optional frosted-glass translucent backplate.
- **Notes tab:** Toggle individual staff visibility (`Eye`) independently from audio muting (`Speaker`), customize per-hand colors, fall speed, rounded corners, emissive glow, key-strike pulse, hit-line beam, and sustain pedal bar.
- **FX tab:** Configure deterministic, seek-consistent key-strike particles (spark streaks, bokeh orbs, diamond glints; count, velocity sensitivity, size, speed, gravity, damping, dual-tone palette) and HDR Bloom (threshold, intensity, radius).

## 3. Audio Preview & External Recording Sync
- **Audio tab:** Choose **Synth** (with a user-loaded local `.sf2` SoundFont file, plus a **Clear** button to unload it), **External** (`WAV/MP3/FLAC/OGG/M4A`), or **Silent** (the default when creating a new project). Switching sources or dragging **Audio offset (ms)** (`-2000` to `+2000 ms`) updates active playback immediately without shifting the score cursor or waterfall.
- Use **Trim in / Trim out** sliders in the bottom transport bar to define exact sub-second or multi-second export intervals.

## 4. Saving Projects, Presets & Exporting Video
- Use **Save / Open project** to store and atomically restore complete `.fermata.json` projects (including `.mxl`/MusicXML scores, track settings, embedded or disk-referenced backgrounds/audio/SF2 assets with external-path security confirmation and missing-file warnings, trim range, and export settings).
- Use **Save preset / Load preset** to reuse visual styles across different pieces.
- In the **Export** tab (or top-bar **16:9 / 9:16** toggle), choose `1080p`, `1440p`, or `4K` at `30` or `60` FPS, select MP4 or WebM, and click **Export**. Default export filenames follow your imported score name with full Unicode support (including Chinese, Japanese, Korean, and Latin characters).
