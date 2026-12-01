struct BgBlurUniforms {
  texelDir: vec2f,
  sigma: f32,
  stepPx: f32,
  halfTaps: i32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};

@group(0) @binding(0) var<uniform> uBlur: BgBlurUniforms;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var srcTex: texture_2d<f32>;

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
fn fsGaussianBlur(in: VsOut) -> @location(0) vec4f {
  let sigma = max(0.35, uBlur.sigma);
  let invTwoSigma2 = -0.5 / (sigma * sigma);
  let taps = clamp(uBlur.halfTaps, 1, 32);

  var acc = textureSampleLevel(srcTex, linearSampler, in.uv, 0.0).rgb;
  var weightSum = 1.0;

  for (var i = 1; i <= 32; i = i + 1) {
    if (i > taps) {
      break;
    }
    let dist = f32(i) * uBlur.stepPx;
    let w = exp(dist * dist * invTwoSigma2);
    let offset = uBlur.texelDir * dist;
    let uvPlus = clamp(in.uv + offset, vec2f(0.0), vec2f(1.0));
    let uvMinus = clamp(in.uv - offset, vec2f(0.0), vec2f(1.0));
    acc += (
      textureSampleLevel(srcTex, linearSampler, uvPlus, 0.0).rgb +
      textureSampleLevel(srcTex, linearSampler, uvMinus, 0.0).rgb
    ) * w;
    weightSum += 2.0 * w;
  }

  return vec4f(acc / weightSum, 1.0);
}
