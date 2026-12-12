# Canvas and Three.js backgrounds

Choose **Stage → Background → Scene**. Aurora starts immediately. Use **Choose scene module** to load a trusted, self-contained JavaScript ES module (`.mjs` or `.js`, UTF-8, up to 8 MiB). **Use Aurora** restores the built-in animation. Background color, opacity and blur apply to either source.

A project or preset stores the module's filename and SHA-256 digest. It never embeds the script. Only the built-in scene and files selected in this session can run. After restarting, select the same module again to enable preview and export. Selecting a modified file replaces the reference. Share custom modules separately with the project.

## A first scene

Save this as `pulse.mjs` and select it in the app. It moves a light across the stage and changes its radius when notes are held.

```js
export function render({ canvas, width, height, time, activeNotes }) {
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#070d1b'
  ctx.fillRect(0, 0, width, height)
  const x = width * (0.5 + 0.32 * Math.sin(time))
  const y = height * 0.56
  const radius = Math.min(width, height) * (0.2 + 0.02 * activeNotes.length)
  const light = ctx.createRadialGradient(x, y, 0, x, y, radius)
  light.addColorStop(0, '#196488')
  light.addColorStop(1, '#19648800')
  ctx.fillStyle = light
  ctx.fillRect(0, 0, width, height)
}
```

## Module contract

- Optional `init({ canvas, width, height, seed })` runs once per instance. The seed is currently 1. Preview and export create separate instances. Allocate geometry, textures and static resources here.
- Required `render(frame)` draws one complete frame into the supplied `OffscreenCanvas`. Both functions may return promises. The first frame including initialization, and each subsequent frame, must finish within 10 seconds.
- The host transfers the canvas image after each call. Redraw the full frame and restore any drawing state you change. Keep the requested canvas dimensions. Closing a scene removes its sandbox and worker.
- The scene runs in a worker inside a sandboxed frame. It has no DOM or Fermata preload bridge. Network requests are blocked by its content security policy. Bundle dependencies and embed resources directly. HTML pages, remote URLs and relative module imports are unsupported. Only open trusted files, since a script can still consume CPU, GPU and memory.

| Frame field | Meaning |
| --- | --- |
| `canvas`, `width`, `height` | Drawing target and actual pixel dimensions. Preview uses a 1080 px short edge. Export uses the selected output size. |
| `compositionMicros`, `time` | Absolute composition position in microseconds and seconds respectively, including during trimmed exports. |
| `perfMicros`, `performanceTime` | Composition time minus lead-in in microseconds and seconds. May be negative. External audio offset has no effect. |
| `activeNotes` | Performance notes at or past onset and strictly before release. |
| `recentNotes` | Notes starting in the last two seconds, including the requested instant. |
| `pedal` | Current sustain level from 0 to 1. |

Both arrays contain `{ midiPitch, velocity, startMicros, endMicros }`. Note times are relative to performance start. The inputs describe the score, including hidden and muted tracks. Use the requested time to calculate motion directly. Frames can arrive out of order after a seek, and playback may skip frames. Avoid wall clocks, unseeded randomness, animation loops and incremental simulation.

## Three.js

See [Orbits](../examples/scenes/orbits.mjs) for WebGL and [Aurora](../examples/scenes/aurora.mjs) for Canvas 2D. Aurora can be imported directly. For Orbits, copy `orbits.mjs` into a separate working directory and run these commands there.

```sh
npm install three@0.187.0 esbuild@0.28.2
npx esbuild orbits.mjs --bundle --format=esm --minify --outfile=orbits.scene.mjs
```

Select **orbits.scene.mjs** in Fermata. Keep the Three.js license with any redistributed bundle. Pass the provided canvas to the renderer and call `renderer.setSize(width, height, false)` to avoid updating DOM styles.

While developing, pause on a chord, seek backward and return to the same instant. Check that the image repeats. Export a short selection starting mid-piece and compare it to the same composition time in the full export. A scene failure stops export instead of silently substituting an old frame.
