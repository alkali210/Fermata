struct HitLineUniforms {
  viewportSize: vec2f,
  yPos: f32,
  coreHalfWidthPx: f32,
  color: vec4f,
  intensity: f32,
  logicalScale: f32,
  xRange: vec2f,
};

@group(0) @binding(0) var<uniform> uHit: HitLineUniforms;

struct VsOut {
  @builtin(position) pos: vec4f,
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
  let xPx = mix(uHit.xRange.x, uHit.xRange.y, c.x);
  let extentPx = uHit.coreHalfWidthPx + uHit.logicalScale * 14.0;
  let yPx = uHit.yPos + c.y * extentPx;
  let ndc = vec2f(
    (xPx / uHit.viewportSize.x) * 2.0 - 1.0,
    1.0 - (yPx / uHit.viewportSize.y) * 2.0
  );
  var out: VsOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let signedDistance = in.pos.y - uHit.yPos;
  let d = abs(signedDistance) / uHit.coreHalfWidthPx;
  let core = 1.0 - smoothstep(0.15, 1.85, d);
  let spread = select(5.3, 2.6, signedDistance > 0.0) * uHit.logicalScale;
  let halo = exp(-abs(signedDistance) / spread);
  let endDistance = min(in.pos.x - uHit.xRange.x, uHit.xRange.y - in.pos.x);
  let taper = smoothstep(0.0, 25.0 * uHit.logicalScale, endDistance);
  let light = mix(uHit.color.rgb, vec3f(1.0), 0.32) * (core * 0.8) + uHit.color.rgb * (halo * 0.25);
  return vec4f(light * (taper * uHit.intensity), 1.0);
}
