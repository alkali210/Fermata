const TAU = 6.2831853;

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
  let yPx = uHit.yPos + select(-68.0, 5.0, c.y > 0.0) * uHit.logicalScale
    + c.y * (uHit.coreHalfWidthPx + 0.75);
  let ndc = vec2f(
    (xPx / uHit.viewportSize.x) * 2.0 - 1.0,
    1.0 - (yPx / uHit.viewportSize.y) * 2.0
  );
  var out: VsOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  return out;
}

// Animate the halo without moving the emitter off the keyboard edge.
fn beamMotion(x: f32) -> f32 {
  if (uHit.motion.x == 0.0) { return 0.5; }
  let phase = uHit.motion.y;
  return 0.53 + 0.30 * sin(x * TAU * 2.25 - phase) + 0.17 * sin(x * TAU * 5.5 + phase * 2.0);
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let signedDistance = in.pos.y - uHit.yPos;
  let distancePx = abs(signedDistance);
  let w = uHit.coreHalfWidthPx;
  let core = 1.0 - smoothstep(max(0.0, w - 0.48), w + 0.58, distancePx);
  let x = (in.pos.x - uHit.xRange.x) / (uHit.xRange.y - uHit.xRange.x);
  let response = beamResponseAt(x);
  let activity = beamActivity(response);
  let motion = beamMotion(x);
  let tint = beamTint(response);
  let hot = mix(tint, vec3f(1.0), 0.37 + 0.42 * activity);
  let scale = uHit.logicalScale;
  let above = max(0.0, -signedDistance);
  let width = (3.5 + 5.5 * activity) * scale + uHit.motion.z * motion * 0.46;
  let halo = exp(-above / width)
    * (1.0 - smoothstep(45.0, 68.0, above / scale))
    * smoothstep(0.0, 3.0 * scale, in.pos.y - uHit.motion.w)
    * (1.0 - smoothstep(0.0, 3.0 * scale, signedDistance));
  let energy = hot * core * (0.64 + 0.14 * motion + 2.9 * activity)
    + tint * halo * (0.13 + 0.10 * motion + 1.0 * activity);
  return vec4f(energy * uHit.intensity, 1.0);
}
