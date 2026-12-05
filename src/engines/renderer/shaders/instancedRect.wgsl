struct SceneUniforms {
  viewportSize: vec2f,
  logicalScale: f32,
  keyboardOpacity: f32,
  waterfallClip: vec4f, // left, top, right, hit-line, clipped to the stage
};

struct RectInstance {
  rect: vec4f,         // x, y, width, height (pixels)
  colorTop: vec4f,     // linear RGBA
  colorBottom: vec4f,  // linear RGBA
  params: vec4f,       // radius, emission, glow extent, border highlight (opal/acrylic: clipped tip in logical px)
  // Kind: flat=0, whiteKey=1, blackKey=2, softRect=3, softContact=4, glowBand=5,
  // glossy=6, neon=7, outline=9, pulseContact=10, auroraBand=11, laserBand=12.
  // shockwave=13, currentContact=14, streamlineBand=15, opal=16, acrylic=17, liquid glass=18.
  styleInfo: vec4f,    // kind, press/radiance, strike/progress/phase, black-key flag or material phase
};

@group(0) @binding(0) var<uniform> uScene: SceneUniforms;
@group(0) @binding(1) var<storage, read> instances: array<RectInstance>;
@group(1) @binding(0) var backdropSampler: sampler;
@group(1) @binding(1) var backdropTexture: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) localPx: vec2f,
  @location(1) halfSize: vec2f,
  @location(2) colorTop: vec4f,
  @location(3) colorBottom: vec4f,
  @location(4) params: vec4f,
  @location(5) styleInfo: vec4f,
};

fn isWaterfallNote(kind: u32) -> bool {
  return kind == 0u || kind == 6u || kind == 7u || kind == 9u || (kind >= 16u && kind <= 18u);
}

fn isLightBand(kind: u32) -> bool {
  return kind == 5u || kind == 11u || kind == 12u || kind == 15u;
}

@vertex
fn vsMain(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> VsOut {
  let inst = instances[iid];
  let glow = max(1.0, inst.params.z);

  var corners = array<vec2f, 6>(
    vec2f(0.0, 0.0),
    vec2f(1.0, 0.0),
    vec2f(0.0, 1.0),
    vec2f(0.0, 1.0),
    vec2f(1.0, 0.0),
    vec2f(1.0, 1.0)
  );
  let c = corners[vid];

  var expandedPos = inst.rect.xy - vec2f(glow) + c * (inst.rect.zw + vec2f(glow * 2.0));
  let kind = u32(inst.styleInfo.x + 0.5);
  if (c.y > 0.0) {
    let end = inst.rect.y + inst.rect.w;
    if (isWaterfallNote(kind) && end + 24.0 * uScene.logicalScale > uScene.waterfallClip.w) {
      expandedPos.y = end + max(glow, 24.0 * uScene.logicalScale);
    } else if (isLightBand(kind)) {
      expandedPos.y = end + min(45.0 * uScene.logicalScale, inst.rect.w * 0.52);
    }
  }
  let ndc = vec2f(
    (expandedPos.x / uScene.viewportSize.x) * 2.0 - 1.0,
    1.0 - (expandedPos.y / uScene.viewportSize.y) * 2.0
  );

  let halfSize = inst.rect.zw * 0.5;
  let center = inst.rect.xy + halfSize;

  var out: VsOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  out.localPx = expandedPos - center;
  out.halfSize = halfSize;
  out.colorTop = inst.colorTop;
  out.colorBottom = inst.colorBottom;
  out.params = inst.params;
  out.styleInfo = inst.styleInfo;
  return out;
}

fn sdRoundedBox(p: vec2f, b: vec2f, r: f32) -> f32 {
  let q = abs(p) - b + vec2f(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - r;
}

fn sampleBackdrop(uv: vec2f) -> vec3f {
  return textureSampleLevel(backdropTexture, backdropSampler, uv, 0.0).rgb;
}

fn frostBackdrop(uv: vec2f, stepUV: vec2f) -> vec3f {
  // A local tent blur: only pixels covered by an acrylic note pay for the samples.
  let x = vec2f(stepUV.x, 0.0);
  let y = vec2f(0.0, stepUV.y);
  let axes = sampleBackdrop(uv + x) + sampleBackdrop(uv - x)
    + sampleBackdrop(uv + y) + sampleBackdrop(uv - y);
  let corners = sampleBackdrop(uv + stepUV) + sampleBackdrop(uv - stepUV)
    + sampleBackdrop(uv + x - y) + sampleBackdrop(uv - x + y);
  return 0.25 * sampleBackdrop(uv) + 0.125 * axes + 0.0625 * corners;
}

fn acrylicGrain(p: vec2f) -> f32 {
  let cell = vec2u(floor(p));
  var bits = cell.x * 0x9e3779b9u + cell.y * 0x85ebca6bu;
  bits = (bits ^ (bits >> 16u)) * 0x7feb352du;
  return f32((bits ^ (bits >> 15u)) >> 8u) / 16777216.0 - 0.5;
}

fn lensBlurRow(uv: vec2f, near: f32, far: f32) -> vec3f {
  let a = vec2f(near, 0.0);
  let b = vec2f(far, 0.0);
  return 0.38 * (sampleBackdrop(uv - a) + sampleBackdrop(uv + a))
    + 0.12 * (sampleBackdrop(uv - b) + sampleBackdrop(uv + b));
}

fn diffuseLens(uv: vec2f, texel: vec2f) -> vec3f {
  // Paired bilinear taps approximate a separable Gaussian without spaced-out copies of thin lines.
  let near = 0.90 * texel;
  let far = 2.70 * texel;
  let a = vec2f(0.0, near.y);
  let b = vec2f(0.0, far.y);
  return 0.38 * (lensBlurRow(uv - a, near.x, far.x) + lensBlurRow(uv + a, near.x, far.x))
    + 0.12 * (lensBlurRow(uv - b, near.x, far.x) + lensBlurRow(uv + b, near.x, far.x));
}

fn roundedBoxNormal(p: vec2f, halfSize: vec2f, radius: f32, join: f32) -> vec2f {
  let q = abs(p) - halfSize + vec2f(radius);
  // Blend neighbouring face normals where they meet to avoid a kink at the corners.
  let weights = max(q + join - min(max(q.x, q.y), 0.0), vec2f(0.0));
  return select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0)) * normalize(weights);
}

@fragment
fn fsGlassNote(in: VsOut) -> @location(0) vec4f {
  let clip = uScene.waterfallClip;
  if (any(in.pos.xy < clip.xy) || in.pos.x >= clip.z || in.pos.y >= clip.w) { discard; }

  let halfShortSide = min(in.halfSize.x, in.halfSize.y);
  let radius = min(in.params.x, halfShortSide);
  let dist = sdRoundedBox(in.localPx, in.halfSize, radius);
  let glowWidth = max(1.0, in.params.z);
  let emission = in.params.y;
  if (dist >= 0.75 && (emission <= 0.0 || dist >= glowWidth)) { discard; }
  let coverage = 1.0 - smoothstep(-0.75, 0.75, dist);
  let v = clamp(0.5 + in.localPx.y / max(1.0, 2.0 * in.halfSize.y), 0.0, 1.0);
  let color = mix(in.colorTop, in.colorBottom, v);
  let tint = color.rgb * in.styleInfo.y;
  let alpha = coverage * color.a;
  let halo = 0.16 * (1.0 - smoothstep(0.0, glowWidth, dist)) * (1.0 - coverage);
  let emitted = tint * (emission * color.a);
  // Outside the glass, add colored light without obscuring or sampling the scene.
  if (dist >= 0.75) { return vec4f(emitted * halo, 0.0); }

  let scale = uScene.logicalScale;
  let pixelUV = 1.0 / uScene.viewportSize;
  let uv = in.pos.xy * pixelUV;
  let depth = max(0.0, -dist);
  let rim = 1.0 - smoothstep(0.0, max(0.75, 1.25 * scale), depth);
  let selfLight = emitted * (halo + coverage * (0.36 + 0.55 * rim));

  if (u32(in.styleInfo.x + 0.5) == 17u) {
    let frost = frostBackdrop(uv, 4.0 * scale * pixelUV);
    // Anchor the fine grain to the uncut note, not to the stage or the hit line.
    let grainUV = (in.halfSize + vec2f(in.localPx.x, -in.localPx.y)) / scale + vec2f(1.0, 1.0 + in.params.w);
    let grain = acrylicGrain(grainUV * 1.5);
    let milk = mix(tint, vec3f(0.78), 0.22);
    let body = mix(frost * 0.86, milk, 0.53) + grain * 0.045;
    let sheen = 0.012 + 0.044 * (1.0 - v) + 0.068 * rim;
    return vec4f(max(vec3f(0.0), body + sheen) * alpha + selfLight, alpha);
  }

  let p = in.localPx / max(in.halfSize, vec2f(1.0));
  let bevel = max(0.5, min(12.0 * scale, halfShortSide * 0.90));
  let shoulder = 1.0 - smoothstep(0.0, bevel, depth);
  let outward = roundedBoxNormal(in.localPx, in.halfSize, radius, max(0.5, 2.5 * scale));

  // Like liquidGL and liquid-glass-react, zoom the face and displace the sampled backdrop at the lip.
  // Keep the bevel visibly refractive on narrow piano lanes without stretching a whole sustained note.
  let zoomPx = p * min(in.halfSize, vec2f(38.0, 60.0) * scale) * 0.32;
  let bendPx = outward * (shoulder * (10.0 + 16.0 * shoulder * shoulder) * scale);
  let refractedUV = uv + (bendPx - zoomPx) * pixelUV;
  let blurTexel = max(0.7, scale) * pixelUV;
  var backdrop = diffuseLens(refractedUV, blurTexel);
  if (shoulder > 0.55) {
    let spectrum = 0.07 * bendPx * pixelUV;
    let dispersed = vec3f(sampleBackdrop(refractedUV + spectrum).r, backdrop.g, sampleBackdrop(refractedUV - spectrum).b);
    backdrop = mix(backdrop, dispersed, 0.16 * smoothstep(0.55, 1.0, shoulder));
  }

  let facing = dot(outward, vec2f(-0.76, -0.65));
  let light = max(0.0, facing);
  let bounce = max(0.0, -facing);
  let rimLight = rim * (0.038 + 0.40 * light * light + 0.085 * bounce * bounce);
  let shoulderLight = shoulder * (1.0 - rim) * 0.036 * light;
  let transmission = backdrop * (1.0 - 0.18 * bounce * shoulder);
  let body = mix(transmission, tint, 0.13);
  return vec4f((body + rimLight + shoulderLight) * alpha + selfLight, alpha);
}

// Four shared corner values per patch. Smoothly interpolating in two dimensions
// gives local pools of colour rather than contours of a single sweeping wave.
fn nacreCloud(p: vec2f) -> f32 {
  let cell = bitcast<vec2u>(vec2i(floor(p)));
  var h = (vec4u(cell.x) + vec4u(0u, 1u, 0u, 1u)) * 0x9e3779b9u
    + (vec4u(cell.y) + vec4u(0u, 0u, 1u, 1u)) * 0x85ebca6bu;
  h = (h ^ (h >> vec4u(16u))) * vec4u(0x7feb352du);
  h = (h ^ (h >> vec4u(15u))) * vec4u(0x846ca68bu);
  let value = vec4f(h >> vec4u(8u)) / 16777216.0;
  let f = fract(p);
  let blend = f * f * (3.0 - 2.0 * f);
  let rows = mix(value.xz, value.yw, blend.x);
  return mix(rows.x, rows.y, blend.y);
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let styleKind = u32(in.styleInfo.x + 0.5);
  let isContact = styleKind == 4u || styleKind == 10u || styleKind == 13u || styleKind == 14u;
  let isNote = isWaterfallNote(styleKind);
  let band = isLightBand(styleKind);
  if (isContact || isNote || band) {
    let clip = uScene.waterfallClip;
    if (any(in.pos.xy < clip.xy) || in.pos.x >= clip.z) {
      discard;
    }
    if (isNote) {
      let tipDistance = in.localPx.y - in.halfSize.y;
      if (in.pos.y >= clip.w) {
        // Only the soft irradiance crosses the rail, never the solid note body.
        let depth = tipDistance / uScene.logicalScale;
        let x = in.localPx.x / max(1.0, in.halfSize.x);
        let falloff = exp(-0.13 * depth - 2.4 * x * x) * (1.0 - smoothstep(16.0, 24.0, depth));
        return vec4f(in.colorBottom.rgb * (in.styleInfo.y * in.params.y), in.colorBottom.a * 0.7 * falloff);
      }
      if (tipDistance > max(1.0, in.params.z)) { discard; }
    }
  }

  if (isContact) {
    let p = in.localPx / max(in.halfSize, vec2f(1.0));
    let progress = in.styleInfo.z;
    let dx = abs(p.x);
    let edge = 1.0 - smoothstep(0.76, 1.0, max(dx, abs(p.y)));
    let needle = exp(-p.x * p.x * 8.5 - abs(p.y) * 19.0);
    let colored = in.colorTop.rgb;
    if (styleKind == 13u) {
      // A leading ring splits from a faint inner echo, with only a reflection below the line.
      let radius = length(vec2f(p.x, p.y * 1.22));
      let oneMinusP = 1.0 - progress;
      let travel = 0.08 + 0.88 * (1.0 - oneMinusP * oneMinusP);
      let front = (radius - travel) * 27.0;
      let echo = (radius - travel * 0.69) * 15.0;
      let reflectance = 1.0 - 0.81 * smoothstep(0.0, 0.20, p.y);
      let ring = exp(-front * front);
      let glow = exp(-front * front * 0.16) * 0.51 + exp(-echo * echo) * (0.37 * progress);
      let flash = needle * (1.0 - smoothstep(0.0, 0.28, progress));
      let hot = mix(colored, vec3f(1.0), 0.55);
      let energy = (colored * glow + hot * ring * 0.79) * reflectance + hot * flash * 1.9;
      return vec4f(energy * (edge * in.params.y), 1.0);
    }
    if (styleKind == 14u) {
      // Contact-line energy runs outward in two strands, shrinking to the plane at the edges.
      let wave = dx * 22.0 - in.styleInfo.w;
      let amplitude = smoothstep(0.0, 0.22, dx) * (1.0 - dx);
      let a = p.y - amplitude * sin(wave) * 0.31;
      let b = p.y + amplitude * sin(wave + 1.55) * 0.43;
      let strands = exp(-a * a * 130.0) * 0.72 + exp(-b * b * 94.0) * 0.46;
      let mid = exp(-p.y * p.y * 8.0 - dx * dx * 2.8);
      let waveCos = 0.5 + 0.5 * cos(wave);
      let glints = strands * (0.36 + 0.64 * waveCos * waveCos * waveCos);
      let hot = mix(colored, vec3f(1.0), 0.55);
      let energy = colored * (strands + mid * 0.46) + hot * (glints + 1.8 * needle * (1.0 - progress));
      return vec4f(energy * (edge * in.params.y), 1.0);
    }

    if (styleKind == 10u) {
      // A fast lateral wave stays on the contact plane; only a faint crest rises off it.
      let travel = 0.08 + 0.82 * (1.0 - (1.0 - progress) * (1.0 - progress));
      let frontX = (dx - travel) * 13.0;
      let front = exp(-frontX * frontX - abs(p.y) * 20.0);
      let wake = exp(-max(0.0, travel - dx) * 5.5 - abs(p.y) * 11.0)
        * (1.0 - smoothstep(travel, travel + 0.12, dx));
      let rise = max(0.0, -p.y);
      let crestX = (dx - travel + rise * 0.3) * 14.0;
      let crest = exp(-crestX * crestX - rise * 7.0) * smoothstep(0.0, 0.16, rise);
      let flash = needle * (1.0 - smoothstep(0.0, 0.37, progress));
      let energy = colored * (front * 1.18 + wake * 0.53 + crest * 0.32)
        + mix(colored, vec3f(1.0), 0.58) * (flash * 1.5 + front * 0.46);
      return vec4f(energy * (edge * in.params.y), 1.0);
    }

    let bloomShape = exp(-p.x * p.x * 3.5 - abs(p.y) * 5.0);
    let hot = (1.0 - smoothstep(0.0, 0.67, progress)) * needle;
    let energy = colored * (bloomShape * 1.35 + needle * 0.64)
      + mix(colored, vec3f(1.0), 0.48) * hot * 2.75;
    return vec4f(energy * (edge * in.params.y), 1.0);
  }

  if (band) {
    let p = in.localPx / max(in.halfSize, vec2f(1.0));
    if (in.pos.y >= uScene.waterfallClip.w) {
      let below = max(0.0, in.localPx.y - in.halfSize.y);
      let reach = max(0.5, min(45.0 * uScene.logicalScale, in.halfSize.y * 1.04));
      let reflection = exp(-4.0 * p.x * p.x - 2.8 * below / reach)
        * (1.0 - smoothstep(0.65, 1.0, below / reach));
      return vec4f(in.colorTop.rgb * (in.params.y * 0.8 * reflection), 1.0);
    }
    let height = clamp(0.5 - 0.5 * p.y, 0.0, 1.0);
    let phase = in.styleInfo.z;
    let fade = (1.0 - smoothstep(0.57, 1.0, height)) * (1.0 - smoothstep(0.72, 1.0, abs(p.x)));
    var body: f32;
    var core: f32;
    if (styleKind == 15u) {
      // Three rooted filaments curve apart with packets of light climbing each filament.
      let fan = smoothstep(0.0, 0.85, height);
      body = exp(-p.x * p.x * mix(15.0, 6.0, fan)) * 0.22;
      core = 0.0;
      for (var i = 0; i < 3; i++) {
        let lane = f32(i);
        let drift = sin(height * 9.0 - phase + lane * 2.094);
        let cx = fan * ((lane - 1.0) * 0.38 + drift * 0.26) + sin(height * 5.3 - 2.0 * phase) * fan * 0.18;
        let d = p.x - cx;
        let packetWave = 0.5 + 0.5 * cos(height * 24.0 - 3.0 * phase + lane * 2.094);
        let packetSq = packetWave * packetWave;
        let packet = packetSq * packetSq;
        body += exp(-d * d * 42.0) * (0.19 + 0.18 * packet);
        core += exp(-d * d * 210.0) * (0.12 + packet * 0.65);
      }
    } else if (styleKind == 11u) {
      // Phase travels away from the key; folds share the same root but separate higher up.
      let wave = phase * 2.0 - height * 9.2;
      let spread = sqrt(height);
      let a = p.x - 0.37 * spread * sin(wave);
      let b = p.x - 0.40 * spread * sin(wave * 1.5 + 1.25);
      let foldA = exp(-a * a * mix(29.0, 70.0, height));
      let foldB = exp(-b * b * mix(23.0, 81.0, height));
      body = (foldA * 0.59 + foldB * 0.37 + exp(-p.x * p.x * 4.8) * 0.38) * (1.0 - height * 0.36);
      core = (foldA + foldB) * exp(-height * 7.0) * 0.23;
    } else if (styleKind == 12u) {
      let x2 = p.x * p.x;
      let envelope = 0.48 + 0.18 * sin(phase * 5.0 - height * 24.0);
      body = exp(-x2 * 21.0) * (1.0 - height * 0.55);
      core = exp(-x2 * 185.0) * envelope;
    } else {
      let swaying = p.x - 0.13 * sin(phase - height * 5.0) * height;
      body = exp(-swaying * swaying * mix(10.0, 4.3, height) - height * 3.25);
      core = exp(-p.x * p.x * 44.0 - height * 13.0) * 0.62;
    }
    let color = in.colorTop.rgb;
    let energy = color * body + mix(color, vec3f(1.0), 0.43) * core;
    return vec4f(energy * (in.params.y * fade), 1.0);
  }

  let maxRadius = min(in.halfSize.x, in.halfSize.y);
  let r = min(in.params.x, maxRadius);
  let dist = sdRoundedBox(in.localPx, in.halfSize, r);
  let fillAlpha = 1.0 - smoothstep(-0.75, 0.75, dist);
  let glowWidth = max(1.0, in.params.z);
  let glowMask = exp(-max(0.0, dist) / (glowWidth * 0.45)) * step(0.0, dist + 0.75);

  let uT = clamp((in.localPx.x + in.halfSize.x) / max(1.0, in.halfSize.x * 2.0), 0.0, 1.0);
  let vT = clamp((in.localPx.y + in.halfSize.y) / max(1.0, in.halfSize.y * 2.0), 0.0, 1.0);
  let baseCol = mix(in.colorTop, in.colorBottom, vT);
  let press = clamp(in.styleInfo.y, 0.0, 1.0);
  let emissive = in.params.y;
  let noteRadiance = in.styleInfo.y;

  if (styleKind == 16u) {
    let tint = baseCol.rgb;
    let halo = 1.0 - smoothstep(0.0, glowWidth, max(0.0, dist));
    let haloAlpha = 0.09 * halo * min(1.0, emissive);
    if (fillAlpha == 0.0) { return vec4f(tint * noteRadiance, baseCol.a * haloAlpha); }

    // Keep the grain attached to the falling sheet, even when a sustained note
    // disappears behind the keys. The illumination, in contrast, belongs to the stage.
    let tip = (in.halfSize.y - in.localPx.y) / uScene.logicalScale + in.params.w;
    let p = vec2f(uT * 0.92 + (in.pos.x - in.localPx.x) / (81.0 * uScene.logicalScale), tip / 70.0);
    let angle = vec2f(cos(in.styleInfo.w), sin(in.styleInfo.w));
    let cloud = nacreCloud(p + angle * 0.54);
    let grain = nacreCloud(vec2f(p.y - p.x, p.y + p.x) * 1.65 + vec2f(9.3, 3.7) - angle.yx * 0.31);
    let lustre = smoothstep(0.22, 0.83, 0.68 * cloud + 0.32 * grain);

    let clip = uScene.waterfallClip;
    let descent = clamp((in.pos.y - clip.y) / max(1.0, clip.w - clip.y), 0.0, 1.0);
    let lightHeight = descent + (cloud - 0.5) * 0.16;
    let blush = mix(vec3f(0.46, 0.37, 0.95), vec3f(0.93, 0.65, 0.77), smoothstep(0.12, 0.67, lightHeight));
    let light = mix(blush, vec3f(1.0, 0.85, 0.48), smoothstep(0.61, 1.0, lightHeight));
    let peak = max(tint.r, max(tint.g, tint.b));
    let film = mix(vec3f(0.74, 0.87, 1.0), vec3f(1.0, 0.91, 0.68), grain);
    let reflected = mix(tint, vec3f(peak), 0.72) * light * film;
    let strike = in.styleInfo.z * exp(-7.0 * (1.0 - vT));
    let face = tint * mix(light, vec3f(1.0), 0.34) * (0.68 + 0.30 * emissive)
      + reflected * (0.12 + 0.54 * lustre + 0.34 * strike);
    // Use colour, not oscillating coverage, for the nacre. Background detail
    // should remain equally visible through neighbouring regions of the note.
    let alpha = baseCol.a * mix(haloAlpha, 0.44, fillAlpha);
    return vec4f(mix(tint, face, fillAlpha) * noteRadiance, alpha);
  }

  // Style 3: soft shadow / felt rail / pedal bar
  if (styleKind == 3u) {
    let alpha = max(fillAlpha * baseCol.a, glowMask * baseCol.a * min(1.0, emissive * 0.4));
    if (alpha < 0.002) {
      discard;
    }
    let rgb = baseCol.rgb * (1.0 + emissive * 0.5);
    return vec4f(rgb, alpha);
  }

  // Style 1: 3D sculpted white piano key with fallboard hinge shadow & recessed front lip
  if (styleKind == 1u) {
    if (fillAlpha < 0.002) {
      discard;
    }
    let hitWash = exp(-vT * 3.0) * press;
    let bodyBase = mix(in.colorTop.rgb, in.colorBottom.rgb, vT * 0.9);
    let centerShine = (1.0 - pow(abs(uT - 0.5) * 2.0, 1.6)) * 0.05;
    let sideEdge = smoothstep(0.0, 0.08, uT) * smoothstep(1.0, 0.92, uT);
    var rgb = bodyBase * (0.93 + 0.07 * sideEdge) + vec3f(centerShine);

    let topAO = smoothstep(0.0, 0.09, vT);
    rgb *= mix(0.45 - 0.12 * press, 1.0, topAO);

    let lipStart = mix(0.89, 0.94, press);
    let lipFactor = smoothstep(lipStart - 0.015, lipStart + 0.015, vT);
    let lipDist = (vT - lipStart) * 55.0;
    let lipHighlight = exp(-(lipDist * lipDist)) * 0.25 * (1.0 - press * 0.5);
    rgb = mix(rgb, rgb * 0.68, lipFactor) + vec3f(lipHighlight);

    let activeRgb = in.colorTop.rgb;
    rgb = mix(rgb, activeRgb * (1.0 + emissive * 0.55), hitWash * 0.85);
    rgb += activeRgb * emissive * exp(-vT * 4.5) * 0.65;

    return vec4f(rgb, fillAlpha * in.colorTop.a);
  }

  // Style 2: 3D chamfered satin ebony black key with raised plateau & front ramp
  if (styleKind == 2u) {
    let alpha = max(fillAlpha * baseCol.a, glowMask * baseCol.a * min(1.0, emissive * 0.35));
    if (alpha < 0.002) {
      discard;
    }
    let plateauX = smoothstep(0.04, 0.20, uT) * smoothstep(0.96, 0.80, uT);
    let plateauY = smoothstep(0.02, 0.08, vT) * smoothstep(0.96, 0.82, vT);
    let plateau = plateauX * plateauY;

    let keycapSheen = (1.0 - vT * 0.55) * 0.032 * plateau;
    let frontRamp = smoothstep(0.80, 0.95, vT) * smoothstep(1.0, 0.95, vT) * 0.045;
    let rimHi = (1.0 - smoothstep(-1.5, 0.2, dist)) * 0.05;

    var rgb = baseCol.rgb * (0.65 + 0.55 * plateau) + vec3f(keycapSheen + frontRamp + rimHi);

    let glowColor = in.colorTop.rgb;
    let activeBoost = press * (0.45 + 0.55 * plateau) * (1.0 + emissive * 0.65);
    rgb = mix(rgb, glowColor * (1.0 + emissive * 0.65), clamp(activeBoost, 0.0, 0.96));
    rgb += glowColor * press * smoothstep(0.82, 0.98, vT) * 0.45;

    let finalRgb = mix(glowColor * (0.4 + emissive * 0.6), rgb, fillAlpha);
    return vec4f(finalRgb, alpha);
  }

  // Style 6: Glossy 3D jewel waterfall bar (optional style)
  if (styleKind == 6u) {
    let isBlackKey = step(0.5, in.styleInfo.w);
    let pitchShade = mix(1.0, 0.78, isBlackKey);
    let ridgeDist = (uT - 0.24) * 4.2;
    let glassRidge = exp(-(ridgeDist * ridgeDist)) * 0.28;
    let softCore = (1.0 - pow(abs(uT - 0.5) * 2.0, 1.8)) * 0.14;
    let outerBevelDark = mix(1.0, 0.48, smoothstep(-1.6, 0.0, dist));
    let innerSpecularRim = (1.0 - smoothstep(-2.4, -0.4, dist)) * smoothstep(-3.4, -1.6, dist) * (0.28 + in.params.w * 0.25);
    let topMeniscus = exp(-vT * 14.0) * 0.22;

    let strikeGlow = clamp(in.styleInfo.z, 0.0, 2.0);
    let contactFlash = exp(-(1.0 - vT) * 7.5) * strikeGlow;

    var jewelRgb = baseCol.rgb * pitchShade * outerBevelDark * (0.76 + softCore + glassRidge);
    jewelRgb += mix(baseCol.rgb, vec3f(1.0, 1.0, 1.0), 0.65) * (innerSpecularRim + topMeniscus);
    jewelRgb = jewelRgb * (1.0 + emissive * 0.85) + mix(baseCol.rgb, vec3f(1.0, 1.0, 1.0), 0.6) * contactFlash * 0.95;

    let haloRgb = baseCol.rgb * pitchShade * (0.38 + emissive * 0.65);
    let outerHaloAlpha = glowMask * baseCol.a * min(0.85, (emissive * 0.36 + strikeGlow * 0.25));
    let finalAlpha = max(fillAlpha * baseCol.a, outerHaloAlpha);
    if (finalAlpha < 0.002) {
      discard;
    }
    let finalRgb = mix(haloRgb, jewelRgb, fillAlpha);
    return vec4f(finalRgb * noteRadiance, finalAlpha);
  }

  if (styleKind == 7u || styleKind == 9u) {
    let strike = clamp(in.styleInfo.z, 0.0, 2.0) * exp(-(1.0 - vT) * 7.0);
    let litColor = mix(baseCol.rgb, vec3f(1.0), min(0.7, strike * 0.45));
    let rimWidth = min(max(0.9, 1.75 * uScene.logicalScale), maxRadius * 0.68);
    let rim = fillAlpha * smoothstep(-rimWidth - 0.65, -rimWidth + 0.65, dist);
    if (styleKind == 9u) {
      // A hollow track-colored outline; the background remains visible through the note.
      return vec4f(litColor * (1.18 + emissive * 0.8) * noteRadiance, rim * baseCol.a);
    }

    // Neon: an emissive tube around a darker tinted center and a soft exterior halo.
    let halo = exp(-max(0.0, dist) / (glowWidth * 0.36))
      * (1.0 - smoothstep(glowWidth * 0.65, glowWidth, dist));
    let rimRgb = mix(litColor, vec3f(1.0), 0.37) * (1.75 + emissive);
    let bodyRgb = mix(baseCol.rgb * (0.26 + emissive * 0.28), rimRgb, rim);
    let haloRgb = baseCol.rgb * (1.05 + emissive * 0.7);
    let alpha = mix(halo * 0.62, 1.0, fillAlpha) * baseCol.a;
    return vec4f(mix(haloRgb, bodyRgb, fillAlpha) * noteRadiance, alpha);
  }

  // Style 0: Clean flat rounded waterfall note bar (default)
  let strikeGlow = clamp(in.styleInfo.z, 0.0, 2.0);
  let contactFlash = exp(-(1.0 - vT) * 7.0) * strikeGlow;
  let bodyRgb = baseCol.rgb * (1.0 + emissive * 0.85) + mix(baseCol.rgb, vec3f(1.0, 1.0, 1.0), 0.5) * contactFlash * 0.75;
  let haloRgb = baseCol.rgb * (0.42 + emissive * 0.75);
  let outerHaloAlpha = glowMask * baseCol.a * min(0.85, (emissive * 0.36 + strikeGlow * 0.25));
  let finalAlpha = max(fillAlpha * baseCol.a, outerHaloAlpha);
  if (finalAlpha < 0.002) {
    discard;
  }
  let finalRgb = mix(haloRgb, bodyRgb, fillAlpha);
  return vec4f(finalRgb * noteRadiance, finalAlpha);
}
