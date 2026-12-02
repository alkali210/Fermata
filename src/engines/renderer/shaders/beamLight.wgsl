const BEAM_SAMPLE_COUNT = 256u;

struct HitLineUniforms {
  viewportSize: vec2f,
  yPos: f32,
  coreHalfWidthPx: f32,
  color: vec4f,
  intensity: f32,
  logicalScale: f32,
  xRange: vec2f,
  motion: vec4f, // floating flag, phase, halo spread (physical px), waterfall top
  response: array<vec4f, BEAM_SAMPLE_COUNT>, // accumulated linear RGB and weight, sampled along the edge
};

@group(0) @binding(2) var<uniform> uHit: HitLineUniforms;

fn beamResponseAt(x: f32) -> vec4f {
  let last = BEAM_SAMPLE_COUNT - 1u;
  let pos = clamp(x, 0.0, 1.0) * f32(last);
  let i = u32(pos);
  return mix(uHit.response[i], uHit.response[min(i + 1u, last)], fract(pos));
}

fn beamTint(response: vec4f) -> vec3f {
  let noteTint = response.rgb / max(0.0001, response.a);
  return mix(uHit.color.rgb, noteTint, 1.0 - exp(-response.a * 1.5));
}

fn beamActivity(response: vec4f) -> f32 {
  // Compress overlapping chords without turning their color into a hard white patch.
  return response.a / (1.0 + response.a);
}

fn beamReflection(pos: vec2f) -> vec3f {
  let below = max(0.0, pos.y - uHit.yPos) / uHit.logicalScale;
  if (below >= 54.0) { return vec3f(0.0); }
  let x = (pos.x - uHit.xRange.x) / (uHit.xRange.y - uHit.xRange.x);
  let response = beamResponseAt(x);
  let activity = beamActivity(response);
  let falloff = exp(-below / (7.0 + activity * 12.0)) * (1.0 - smoothstep(32.0, 54.0, below));
  return beamTint(response) * (falloff * (0.10 + 0.72 * activity) * uHit.intensity);
}
