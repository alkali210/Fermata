struct BloomUniforms {
  texelSize: vec2f,
  threshold: f32,
  intensity: f32,
  radius: f32,
  mediaBackground: f32,
  scatter: f32,
  karisPass: f32,
};

@group(0) @binding(0) var<uniform> uBloom: BloomUniforms;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var texMain: texture_2d<f32>;
@group(0) @binding(3) var texBloom: texture_2d<f32>;
@group(0) @binding(4) var texBackground: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VsOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0)
  );
  let p = positions[vid];
  var out: VsOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

fn lumaRgb(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn karisWeight(c: vec3f) -> f32 {
  return 1.0 / (1.0 + lumaRgb(c) * 0.18);
}

fn extractBright(uv: vec2f) -> vec3f {
  var c = textureSample(texMain, linearSampler, uv).rgb;
  if (uBloom.mediaBackground != 0.0) {
    // Exclude transmitted SDR media inside glass backplates and glass notes from triggering bloom.
    let bg = textureSample(texBackground, linearSampler, uv).rgb;
    c = max(c - bg, vec3f(0.0));
  }
  let lum = max(c.r, max(c.g, c.b));
  let knee = max(uBloom.threshold * 0.55, 0.04);
  let soft = clamp(lum - uBloom.threshold + knee, 0.0, 2.0 * knee);
  let softContrib = (soft * soft) / (4.0 * knee);
  let contrib = max(lum - uBloom.threshold, softContrib) / max(lum, 0.0001);
  let bright = c * max(0.0, contrib);
  // Gently compress extreme HDR spikes so sparks stay lush and colored without blocky flashing.
  let bPeak = max(bright.r, max(bright.g, bright.b));
  return bright / (1.0 + bPeak * 0.03);
}

@fragment
fn fsBrightPass(in: VsOut) -> @location(0) vec4f {
  // Clean 4-tap box pre-filter preserves full thin-rim & stardust energy while reducing sub-pixel aliasing.
  let d = uBloom.texelSize * 0.5;
  let c0 = extractBright(in.uv + vec2f(-d.x, -d.y));
  let c1 = extractBright(in.uv + vec2f(d.x, -d.y));
  let c2 = extractBright(in.uv + vec2f(-d.x, d.y));
  let c3 = extractBright(in.uv + vec2f(d.x, d.y));
  return vec4f((c0 + c1 + c2 + c3) * 0.25, 1.0);
}

// Jimenez (CoD:AW) 13-tap box-filtered downsample for isotropic, flicker-free wide bloom.
@fragment
fn fsDownsample(in: VsOut) -> @location(0) vec4f {
  let x = uBloom.texelSize.x;
  let y = uBloom.texelSize.y;

  let a = textureSample(texMain, linearSampler, in.uv + vec2f(-2.0 * x, 2.0 * y)).rgb;
  let b = textureSample(texMain, linearSampler, in.uv + vec2f(0.0, 2.0 * y)).rgb;
  let c = textureSample(texMain, linearSampler, in.uv + vec2f(2.0 * x, 2.0 * y)).rgb;

  let d = textureSample(texMain, linearSampler, in.uv + vec2f(-2.0 * x, 0.0)).rgb;
  let e = textureSample(texMain, linearSampler, in.uv).rgb;
  let f = textureSample(texMain, linearSampler, in.uv + vec2f(2.0 * x, 0.0)).rgb;

  let g = textureSample(texMain, linearSampler, in.uv + vec2f(-2.0 * x, -2.0 * y)).rgb;
  let h = textureSample(texMain, linearSampler, in.uv + vec2f(0.0, -2.0 * y)).rgb;
  let i = textureSample(texMain, linearSampler, in.uv + vec2f(2.0 * x, -2.0 * y)).rgb;

  let j = textureSample(texMain, linearSampler, in.uv + vec2f(-x, y)).rgb;
  let k = textureSample(texMain, linearSampler, in.uv + vec2f(x, y)).rgb;
  let l = textureSample(texMain, linearSampler, in.uv + vec2f(-x, -y)).rgb;
  let m = textureSample(texMain, linearSampler, in.uv + vec2f(x, -y)).rgb;

  let gCenter = (j + k + l + m) * 0.25;
  let gTL = (a + b + d + e) * 0.25;
  let gTR = (b + c + e + f) * 0.25;
  let gBL = (d + e + g + h) * 0.25;
  let gBR = (e + f + h + i) * 0.25;

  if (uBloom.karisPass > 0.5) {
    let wC = karisWeight(gCenter) * 0.5;
    let wTL = karisWeight(gTL) * 0.125;
    let wTR = karisWeight(gTR) * 0.125;
    let wBL = karisWeight(gBL) * 0.125;
    let wBR = karisWeight(gBR) * 0.125;
    let norm = max(wC + wTL + wTR + wBL + wBR, 0.0001);
    return vec4f((gCenter * wC + gTL * wTL + gTR * wTR + gBL * wBL + gBR * wBR) / norm, 1.0);
  }

  let res = gCenter * 0.5 + (gTL + gTR + gBL + gBR) * 0.125;
  return vec4f(res, 1.0);
}

// Jimenez 9-tap isotropic tent filter upsample with configurable filter spread and pyramid scatter.
@fragment
fn fsUpsample(in: VsOut) -> @location(0) vec4f {
  let stepScale = clamp(uBloom.radius, 0.5, 2.2);
  let x = uBloom.texelSize.x * stepScale;
  let y = uBloom.texelSize.y * stepScale;

  let a = textureSample(texMain, linearSampler, in.uv + vec2f(-x, y)).rgb;
  let b = textureSample(texMain, linearSampler, in.uv + vec2f(0.0, y)).rgb;
  let c = textureSample(texMain, linearSampler, in.uv + vec2f(x, y)).rgb;

  let d = textureSample(texMain, linearSampler, in.uv + vec2f(-x, 0.0)).rgb;
  let e = textureSample(texMain, linearSampler, in.uv).rgb;
  let f = textureSample(texMain, linearSampler, in.uv + vec2f(x, 0.0)).rgb;

  let g = textureSample(texMain, linearSampler, in.uv + vec2f(-x, -y)).rgb;
  let h = textureSample(texMain, linearSampler, in.uv + vec2f(0.0, -y)).rgb;
  let i = textureSample(texMain, linearSampler, in.uv + vec2f(x, -y)).rgb;

  let tent = (e * 4.0 + (b + d + f + h) * 2.0 + (a + c + g + i)) * (1.0 / 16.0);
  return vec4f(tent * uBloom.scatter, 1.0);
}

fn acesFilmic(x: vec3f) -> vec3f {
  let a = 2.51;
  let b = 0.03;
  let c = 2.43;
  let d = 0.59;
  let e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), vec3f(0.0), vec3f(1.0));
}

fn linearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3f(0.0031308)), vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}

fn compositeOverSdr(hdr: vec3f, bg: vec3f, bgWeight: f32) -> vec3f {
  let base = bg * bgWeight;
  let combined = max(hdr + base, vec3f(0.0));
  let peak = max(combined.r, max(combined.g, combined.b));
  if (peak <= 0.88) {
    return combined;
  }
  let hdrPeak = max(hdr.r, max(hdr.g, hdr.b));
  if (peak <= 1.0 && hdrPeak <= 0.88) {
    return combined;
  }
  let basePeak = max(base.r, max(base.g, base.b));
  let start = clamp(max(0.88, basePeak), 0.88, 0.98);
  let headroom = max(0.02, 1.0 - start);
  let excess = max(0.0, peak - start);
  let compressed = start + headroom * (excess / (excess + headroom));
  let scaled = combined * (compressed / max(peak, 0.0001));
  let desat = (1.0 - exp(-excess * 0.6)) * 0.72;
  return clamp(mix(scaled, vec3f(compressed), desat), vec3f(0.0), vec3f(1.0));
}

@fragment
fn fsComposite(in: VsOut) -> @location(0) vec4f {
  let scene = textureSample(texMain, linearSampler, in.uv);
  let bloom = textureSample(texBloom, linearSampler, in.uv).rgb;
  let hdr = scene.rgb + bloom * uBloom.intensity;
  var display: vec3f;
  if (uBloom.mediaBackground != 0.0) {
    let background = textureLoad(texBackground, vec2i(in.pos.xy), 0).rgb;
    display = compositeOverSdr(hdr, background, 1.0 - scene.a);
  } else {
    display = acesFilmic(hdr);
  }
  let srgb = linearToSrgb(display);
  return vec4f(srgb, 1.0);
}
