struct BloomUniforms {
  texelSize: vec2f,
  threshold: f32,
  intensity: f32,
  radius: f32,
  mediaBackground: f32,
  _pad1: f32,
  _pad2: f32,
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

@fragment
fn fsBrightPass(in: VsOut) -> @location(0) vec4f {
  var c = textureSample(texMain, linearSampler, in.uv).rgb;
  if (uBloom.mediaBackground != 0.0) {
    // Exclude transmitted SDR media inside glass backplates and glass notes from triggering bloom.
    let bg = textureSample(texBackground, linearSampler, in.uv).rgb;
    c = max(c - bg, vec3f(0.0));
  }
  let lum = max(c.r, max(c.g, c.b));
  let knee = uBloom.threshold * 0.5 + 0.0001;
  let soft = clamp(lum - uBloom.threshold + knee, 0.0, 2.0 * knee);
  let softContrib = (soft * soft) / (4.0 * knee);
  let contrib = max(lum - uBloom.threshold, softContrib) / max(lum, 0.0001);
  return vec4f(c * max(0.0, contrib), 1.0);
}

@fragment
fn fsDownsample(in: VsOut) -> @location(0) vec4f {
  let stepScale = 0.5 + clamp(uBloom.radius, 0.0, 2.0) * 0.6;
  let offset = uBloom.texelSize * stepScale;
  var sum = textureSample(texMain, linearSampler, in.uv).rgb * 4.0;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(-offset.x, -offset.y)).rgb;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(offset.x, -offset.y)).rgb;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(-offset.x, offset.y)).rgb;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(offset.x, offset.y)).rgb;
  return vec4f(sum / 8.0, 1.0);
}

@fragment
fn fsUpsample(in: VsOut) -> @location(0) vec4f {
  let stepScale = 0.5 + clamp(uBloom.radius, 0.0, 2.0) * 0.65;
  let offset = uBloom.texelSize * stepScale;
  var sum = vec3f(0.0);
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(-offset.x * 2.0, 0.0)).rgb;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(offset.x * 2.0, 0.0)).rgb;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(0.0, -offset.y * 2.0)).rgb;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(0.0, offset.y * 2.0)).rgb;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(-offset.x, -offset.y)).rgb * 2.0;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(offset.x, -offset.y)).rgb * 2.0;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(-offset.x, offset.y)).rgb * 2.0;
  sum += textureSample(texMain, linearSampler, in.uv + vec2f(offset.x, offset.y)).rgb * 2.0;
  return vec4f((sum / 12.0) * 0.55, 1.0);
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
