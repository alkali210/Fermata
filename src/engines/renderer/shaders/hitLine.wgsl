struct HitLineUniforms {
  viewportSize: vec2f,
  yPos: f32,
  halfHeightPx: f32,
  color: vec4f,
  intensity: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};

@group(0) @binding(0) var<uniform> uHit: HitLineUniforms;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) yPx: f32,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VsOut {
  var corners = array<vec2f, 6>(
    vec2f(0.0, -1.0),
    vec2f(1.0, -1.0),
    vec2f(0.0, 1.0),
    vec2f(0.0, 1.0),
    vec2f(1.0, -1.0),
    vec2f(1.0, 1.0)
  );
  let c = corners[vid];
  let xPx = c.x * uHit.viewportSize.x;
  let yPx = uHit.yPos + c.y * uHit.halfHeightPx;
  let ndc = vec2f(
    (xPx / uHit.viewportSize.x) * 2.0 - 1.0,
    1.0 - (yPx / uHit.viewportSize.y) * 2.0
  );
  var out: VsOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  out.yPx = yPx;
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let d = abs(in.yPx - uHit.yPos);
  let core = exp(-d * d * 0.55);
  let halo = exp(-d / max(1.0, uHit.halfHeightPx * 0.28));
  let energy = (core * 2.2 + halo * 0.75) * uHit.intensity;
  let rgb = mix(uHit.color.rgb, vec3f(1.0, 1.0, 1.0), core * 0.75) * energy;
  let alpha = clamp(halo * uHit.color.a, 0.0, 1.0);
  return vec4f(rgb, alpha);
}
