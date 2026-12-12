const TAU = 6.2831853;

struct VsOut {
  @builtin(position) pos: vec4f,
};

fn filamentReach() -> f32 {
  return 32.0 * uHit.logicalScale + 3.6 * uHit.motion.z;
}

fn beamSideReach() -> f32 {
  return 68.0 * uHit.logicalScale + 0.46 * uHit.motion.z;
}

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
  let reach = beamSideReach();
  let xPx = mix(max(0.0, uHit.xRange.x - reach), min(uHit.viewportSize.x, uHit.xRange.y + reach), c.x);
  let above = select(68.0 * uHit.logicalScale, filamentReach(), uHit.motion.x == 2.0);
  let top = max(uHit.motion.w, uHit.yPos - above - uHit.coreHalfWidthPx - 1.0);
  let bottom = min(uHit.viewportSize.y, uHit.yPos + 96.0 * uHit.logicalScale + uHit.coreHalfWidthPx);
  let yPx = select(top, bottom, c.y > 0.0);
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

// Follow a slanted ray back to the rail, then locate the crest of the sampled
// strike between bins. This keeps thin star points on sounding keys, rather
// than imposing a repeating pattern of sparks across the keyboard.
fn filamentRay(x: f32, rise: f32, span: f32) -> vec3f {
  let phase = uHit.motion.y;
  let lean = 0.08 + 0.22 * sin(x * 51.0 + phase);
  let root = x - lean * rise / span;
  if (root < 0.0 || root > 1.0) { return vec3f(0.0); }
  let last = BEAM_SAMPLE_COUNT - 1u;
  let s = root * f32(last);
  let i = min(u32(s), last - 1u);
  let a = uHit.response[i].a;
  let b = uHit.response[i + 1u].a;
  let peak = max(a, b);
  if (peak < 0.002) { return vec3f(0.0); }
  let rightPeak = b > a;
  let index = select(i, i + 1u, rightPeak);
  let outerIndex = select(max(i, 1u) - 1u, min(i + 2u, last), rightPeak);
  let outer = uHit.response[outerIndex].a;
  if (outer > peak) { return vec3f(0.0); }
  let left = select(outer, a, rightPeak);
  let right = select(b, outer, rightPeak);
  let apex = f32(index) + 0.5 * (right - left) / max(2.0 * peak - left - right, 0.0001);
  let scale = uHit.logicalScale;
  let dx = (s - apex) * span / f32(last);
  let needleWidth = max(0.55, 0.66 * scale);
  let crossSection = exp2(-dx * dx / (needleWidth * needleWidth));
  let gain = peak / (1.0 + peak);
  let reach = filamentReach();
  let stem = exp2(-rise / (scale * (3.5 + 16.0 * gain)));
  // A tapered fleck climbs the ray, invisible when its periodic path wraps.
  let travel = fract(phase / TAU + apex * 0.173);
  let fleckDistance = (rise - travel * reach) / (scale * 2.8 + uHit.motion.z * 0.13);
  let fleck = exp2(-fleckDistance * fleckDistance) * (4.0 * travel * (1.0 - travel));
  let tint = beamNoteTint(uHit.response[index]);
  let flareTint = mix(tint, vec3f(max(tint.r, max(tint.g, tint.b))), 0.34);
  return flareTint * (crossSection * gain * (4.8 * stem + 2.1 * fleck));
}

// Scattered light is composited after the keys, not multiplied by their opacity.
// Light spreads across nearby keys with depth. Sample in logical pixels so the
// reflected fan has the same shape at preview and export resolutions.
fn reflectedLight(x: f32, below: f32) -> vec3f {
  if (below <= 0.0) { return vec3f(0.0); }
  let depth = below / uHit.logicalScale;
  let radius = (8.0 + 0.34 * depth) * uHit.logicalScale / (uHit.xRange.y - uHit.xRange.x);
  let sides = (beamResponseAt(x - radius) + beamResponseAt(x + radius)) * 0.5;
  let fade = smoothstep(0.0, 9.0, depth) * exp2(-depth / 34.0) * (1.0 - smoothstep(60.0, 96.0, depth));
  return beamNoteTint(sides) * (beamActivity(sides) * fade * 1.05);
}

fn keyboardWash(below: f32, activity: f32, overhang: f32) -> vec2f {
  let depth = below / uHit.logicalScale;
  let reach = 15.0 + 17.0 * activity + 0.22 * uHit.motion.z / uHit.logicalScale;
  var falloff = smoothstep(0.0, 3.0, depth) * (1.0 - smoothstep(64.0, 96.0, depth))
    * exp(-depth / reach);
  if (overhang > 0.0) {
    let side = overhang / (6.0 * uHit.logicalScale + 0.27 * below + 0.12 * uHit.motion.z);
    falloff *= exp2(-side * side);
  }
  return falloff * vec2f(0.13, 0.92 * activity); // carrier, note response
}

// Neighbouring segments share the same moving endpoint. Interpolate linearly in
// space to retain corners, but ease in time so no corner pops to a new height.
fn knotNoise(knot: i32, tick: u32) -> f32 {
  var h = bitcast<u32>(knot) * 0x9e3779b9u + tick * 0x85ebca6bu;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  return f32((h ^ (h >> 16u)) >> 8u) / 8388608.0 - 1.0;
}

fn foldedEdge(s: f32, time: f32, tickMask: u32) -> f32 {
  let k = i32(floor(s));
  let t = u32(floor(time));
  let a = mix(knotNoise(k, t & tickMask), knotNoise(k + 1, t & tickMask), fract(s));
  let b = mix(knotNoise(k, (t + 1u) & tickMask), knotNoise(k + 1, (t + 1u) & tickMask), fract(s));
  return mix(a, b, smoothstep(0.0, 1.0, fract(time)));
}

fn filamentLight(pos: vec2f, overhang: f32, cap: f32) -> vec3f {
  let span = uHit.xRange.y - uHit.xRange.x;
  let x = (pos.x - uHit.xRange.x) / span;
  let scale = uHit.logicalScale;
  let along = clamp(x, 0.0, 1.0) * span / scale;
  let phase = uHit.motion.y;
  let turns = phase / TAU;
  let signedY = pos.y - uHit.yPos;
  // The softly undulating carrier owns the entire halo, independently of the folds.
  let sway = sin(along * 0.031 + 0.8 * sin(along * 0.012 - phase * 0.25) + phase * 0.5);
  let axis = signedY - sway * 0.9 * scale;
  let d = abs(axis);
  let w = uHit.coreHalfWidthPx;
  let core = (1.0 - smoothstep(max(0.0, w - 0.5), w + 0.65, d)) * cap;
  let response = beamResponseAt(x);
  let activity = beamActivity(response);
  let rim = beamTint(response);
  let hot = mix(rim, vec3f(max(rim.r, max(rim.g, rim.b))), 0.23);
  let noteTint = beamNoteTint(response);
  let strike = mix(noteTint, vec3f(max(noteTint.r, max(noteTint.g, noteTint.b))), 0.43);
  let rise = max(uHit.yPos - pos.y, 0.0);
  let outside = max(0.0, length(vec2f(d, overhang)) - w);
  let sheath = exp2(-outside / (1.4 * scale));
  let pool = exp2(-outside / (scale * (4.2 + 10.0 * activity) + uHit.motion.z * 0.12));
  let below = max(0.0, pos.y - uHit.yPos);
  let topFade = 1.0 - smoothstep(0.85 * filamentReach(), filamentReach(), rise);
  var ray = vec3f(0.0);
  if (below == 0.0) { ray = filamentRay(x, rise, span); }
  var fold = 0.0;
  if (cap > 0.0 && d < w + 13.0 * scale + 2.0) {
    // Slow lateral drift changes the segment lengths; shorter creases ride the longer folds.
    let drift = sin(along * 0.023 - phase * 0.5);
    let broad = foldedEdge((along + 7.0 * drift) / 53.0, turns * 4.0, 63u);
    let fine = foldedEdge((along - 3.0 * drift + 11.0) / 16.5, turns * 8.0 + 0.37, 127u);
    let ripple = foldedEdge((along + 2.5 * drift) / 7.0, turns * 12.0, 63u);
    let lift = (5.6 * broad + 3.8 * fine + 1.6 * ripple - 1.0) * scale * (1.0 + 0.46 * activity);
    let edgeDist = abs(axis - lift);
    let width = max(0.65, 0.58 * w + 0.50 * scale);
    let ridge = exp2(-edgeDist * edgeDist / (width * width));
    // The dimmer translucent span joins the two edges even when they separate.
    let spanDist = max(min(0.0, lift) - axis, axis - max(0.0, lift));
    let ribbon = 1.0 - smoothstep(0.0, max(0.75, scale), spanDist);
    let split = (axis + 0.54 * lift - ripple * scale) / width;
    fold = ridge * (0.86 + 0.36 * fine) + 0.14 * ribbon
      + exp2(-split * split) * (0.20 + 0.46 * activity);
  }
  let wash = keyboardWash(below, activity, overhang);
  // Keep the continuous ribbon independent of the local light from sounding notes.
  let carrier = hot * (core * 1.05 + fold * cap) + rim * (0.48 * sheath + 0.16 * pool * topFade + wash.x);
  return carrier + strike * (core * 3.5 * activity)
    + noteTint * (1.58 * activity * pool * topFade + wash.y) + ray * topFade
    + reflectedLight(x, below) * cap;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  // Cap the line itself, but let scattered light roll off beyond either end.
  let overhang = max(0.0, max(uHit.xRange.x - in.pos.x, in.pos.x - uHit.xRange.y));
  let cap = 1.0 - smoothstep(0.0, 1.0, overhang);
  let sideReach = beamSideReach();
  let sideFade = 1.0 - smoothstep(0.75 * sideReach, sideReach, overhang);
  let intensity = uHit.intensity * sideFade;
  if (uHit.motion.x == 2.0) {
    return vec4f(filamentLight(in.pos.xy, overhang, cap) * intensity, 1.0);
  }
  let signedDistance = in.pos.y - uHit.yPos;
  let distancePx = length(vec2f(signedDistance, overhang));
  let w = uHit.coreHalfWidthPx;
  let core = (1.0 - smoothstep(max(0.0, w - 0.48), w + 0.58, abs(signedDistance))) * cap;
  let x = (in.pos.x - uHit.xRange.x) / (uHit.xRange.y - uHit.xRange.x);
  let response = beamResponseAt(x);
  let activity = beamActivity(response);
  let motion = beamMotion(clamp(x, 0.0, 1.0));
  let tint = beamTint(response);
  let hot = mix(tint, vec3f(1.0), 0.22 + 0.26 * activity);
  let scale = uHit.logicalScale;
  let below = max(0.0, signedDistance);
  let width = (3.5 + 5.5 * activity) * scale + uHit.motion.z * motion * 0.46;
  let halo = exp(-distancePx / width)
    * (1.0 - smoothstep(45.0, 68.0, distancePx / scale))
    * smoothstep(0.0, 3.0 * scale, in.pos.y - uHit.motion.w);
  let wash = keyboardWash(below, activity, overhang);
  let energy = hot * core * (0.64 + 0.14 * motion + 2.9 * activity)
    + tint * (halo * (0.13 + 0.10 * motion + 1.0 * activity) + wash.x + wash.y)
    + reflectedLight(x, below) * cap;
  return vec4f(energy * intensity, 1.0);
}
