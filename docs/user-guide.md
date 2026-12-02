# Fermata v0.1 User Guide

Use the **Interface language** menu next to **Export** to choose **System default**, **English**, or **简体中文**. Changes apply immediately and are remembered when you reopen Fermata. **System default** uses Simplified Chinese for Chinese system languages, including Traditional Chinese locales, and English otherwise.

## 1. Importing a Score
- Click **Open score** or drop a score onto the stage. Fermata accepts `.musicxml`, `.xml`, `.mxl`, and MuseScore `.mscz` files.
  - `.mscz` requires a local installation of [MuseScore Studio](https://musescore.org/). Fermata checks standard installation folders and `PATH`. For a custom installation, set `FERMATA_MUSESCORE_PATH` to the absolute path of the MuseScore executable before launching Fermata.
  - Fermata automatically lays out the score in separate systems with a transparent background. It uses MuseScore's playback data for tempo and note velocity.
  - If the score contains a supported recording, Fermata imports it; otherwise it renders a recording with the local MuseScore installation. This preserves the sound of installed MuseSounds and other instruments without copying their libraries. Embedded `.sf2` / `.sf3` banks are available under **Audio → Synth**.
- Click **Demo** to load the built-in *Prelude in C* grand-staff piano piece immediately.
- Drag the empty area of the top bar to reposition the window, double-click it to maximize/restore, or use the top-right window controls (`Minimize`, `Maximize`, `Close`).

## 2. Styling the Stage & Score
- **Stage tab:** Toggle Score, Waterfall, and Keyboard zones and adjust their layout. Under **Background**, select **Solid**, **Linear**, **Radial**, **Image**, or **Video**. Images and videos support **Cover / Contain**, **Dim overlay**, and **Background blur**. You can also drop `.png`/`.jpg`/`.webp` images onto the preview.
  - Choose a local `.mp4`, `.mov`, or `.webm` video. It loops from the beginning of the project timeline and stays synchronized when you scrub or export a trimmed section. Its audio is not used. Fermata saves a link to the video in the project, so keep the video file available.
- **Score tab:** Toggle dark-mode ink inversion, customize notation color, **Zoom scale**, **Vertical position**, active-note highlight color (highlights only vector notehead strokes), staff-clamped playback cursor line, **Fade on line change**, and an optional frosted-glass translucent backplate.
- **Notes tab:** Adjust staff visibility separately from audio muting, set per-hand colors, and choose a waterfall note style: **Flat**, **Glossy 3D**, **Neon**, **Capsule**, or **Outline**. The **Hit line beam** is separate from the per-note **Contact response** and **Light band**. Try **Shockwave** for a ring on each strike or **Contact current** for a glow that flows along the line while a note is held. **Streamlines** sends pulses of light up from held keys. Adjust the effects' strengths independently and set the light band height.
  - Under **Keyboard & hit line → Beam style**, choose **Steady beam** or **Floating wave**. Both stay on the key edge; strikes brighten the beam in their track color and softly illuminate the nearby key surfaces. **Floating wave** animates the glow without moving the strike position. Adjust **Beam halo spread** for a tighter edge or a wider glow. **Beam animation speed** at `0×` freezes the pattern without disabling strike lighting.
- **FX tab:** Choose **Mixed**, **Sparks**, **Bokeh**, **Glints**, **Mist**, **Comets**, **Ribbons**, **Cinders** (hot fragments that cool as they scatter), or **Fireflies** (slow, pulsing motes). Use **Held-note stream** to set how much particles continue to flow while a note is held; set it to zero for strike bursts only. You can also adjust velocity sensitivity, size, speed, gravity, damping, the dual-tone palette, and HDR Bloom. Effects look the same at the same timestamp when scrubbing or exporting.
- With the velocity-responsive controls enabled, stronger attacks brighten the waterfall notes and strike lights, and produce brighter, faster particle bursts. **Ribbons** draw tapered trails behind moving particles. A MuseScore score whose notes all have the same playback velocity will not show note-to-note brightness differences unless its dynamics or per-note velocities are edited in MuseScore.

## 3. Audio Preview & External Recording Sync
- **Audio tab:** Choose **Synth** (with a local or embedded `.sf2` / `.sf3` SoundFont, plus **Clear** to unload it), **External** (`WAV/MP3/FLAC/OGG/M4A`), or **Silent** (the default for a new project). Switching sources or dragging **Audio offset (ms)** (`-2000` to `+2000 ms`) updates active playback without shifting the score cursor or waterfall.
- Use **Trim in / Trim out** sliders in the bottom transport bar to define exact sub-second or multi-second export intervals.

## 4. Saving Projects, Presets & Exporting Video
- Use **Save / Open project** to store and restore complete `.fermata.json` projects. For an imported `.mscz`, the converted score and imported audio assets are embedded; reopening does not require the original score file or MuseScore. Disk-referenced assets retain external-path security confirmation and missing-file warnings.
- Use **Save preset / Load preset** to reuse visual styles across different pieces.
- In the **Export** tab (or top-bar **16:9 / 9:16** toggle), choose `1080p`, `1440p`, or `4K` at `30` or `60` FPS, select MP4 or WebM, and click **Export**. Default export filenames follow your imported score name with full Unicode support (including Chinese, Japanese, Korean, and Latin characters).
