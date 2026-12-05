fn sdRoundedBox(p: vec2f, b: vec2f, r: f32) -> f32 {
  let q = abs(p) - b + vec2f(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - r;
}

fn sampleBackdrop(uv: vec2f) -> vec3f {
  return textureSampleLevel(backdropTexture, backdropSampler, uv, 0.0).rgb;
}

fn lensBlurRow(uv: vec2f, near: f32, far: f32) -> vec3f {
  let a = vec2f(near, 0.0);
  let b = vec2f(far, 0.0);
  return 0.38 * (sampleBackdrop(uv - a) + sampleBackdrop(uv + a))
    + 0.12 * (sampleBackdrop(uv - b) + sampleBackdrop(uv + b));
}

fn diffuseLens(uv: vec2f, samplingStep: vec2f) -> vec3f {
  // Paired bilinear taps approximate a separable Gaussian.
  let near = 0.90 * samplingStep;
  let far = 2.70 * samplingStep;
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

struct LiquidLens {
  uv: vec2f,
  bendUV: vec2f,
  shoulder: f32,
  facing: f32,
};

fn liquidLens(
  localPx: vec2f, halfSize: vec2f, radius: f32, depth: f32, scale: f32,
  uv: vec2f, pixelUV: vec2f, bevelScale: f32, bendScale: f32,
) -> LiquidLens {
  let p = localPx / max(halfSize, vec2f(1.0));
  let bevel = max(0.5, min(12.0 * scale * bevelScale, min(halfSize.x, halfSize.y) * 0.90));
  let shoulder = 1.0 - smoothstep(0.0, bevel, depth);
  let outward = roundedBoxNormal(localPx, halfSize, radius, max(0.5, 2.5 * scale));
  // As in liquidGL and liquid-glass-react, magnify the face and bend the backdrop at the lip.
  let zoomPx = p * min(halfSize, vec2f(38.0, 60.0) * scale) * 0.32;
  let bendPx = outward * (shoulder * (10.0 + 16.0 * shoulder * shoulder) * (scale * bendScale));
  let facing = dot(outward, vec2f(-0.76, -0.65));
  return LiquidLens(uv + (bendPx - zoomPx) * pixelUV, bendPx * pixelUV, shoulder, facing);
}

fn liquidRimLight(rim: f32, lens: LiquidLens) -> f32 {
  let light = max(0.0, lens.facing);
  let bounce = max(0.0, -lens.facing);
  let rimLight = rim * (0.038 + 0.40 * light * light + 0.085 * bounce * bounce);
  let shoulderLight = lens.shoulder * (1.0 - rim) * 0.036 * light;
  return rimLight + shoulderLight;
}
