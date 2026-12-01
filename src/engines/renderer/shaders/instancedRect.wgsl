struct SceneUniforms {
  viewportSize: vec2f,
  _pad: vec2f,
};

struct RectInstance {
  rect: vec4f,         // x, y, width, height (pixels)
  colorTop: vec4f,     // linear RGBA
  colorBottom: vec4f,  // linear RGBA
  params: vec4f,       // cornerRadiusPx, emissiveBoost, glowSoftnessPx, borderHighlight
  styleInfo: vec4f,    // styleKind (0=flatNote, 1=whiteKey, 2=blackKey, 3=softRect, 4=impactFlare, 5=keyPlume, 6=glossyNote), pressAmount, aux0, aux1
};

@group(0) @binding(0) var<uniform> uScene: SceneUniforms;
@group(0) @binding(1) var<storage, read> instances: array<RectInstance>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) localPx: vec2f,
  @location(1) halfSize: vec2f,
  @location(2) colorTop: vec4f,
  @location(3) colorBottom: vec4f,
  @location(4) params: vec4f,
  @location(5) styleInfo: vec4f,
};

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

  let expandedPos = inst.rect.xy - vec2f(glow) + c * (inst.rect.zw + vec2f(glow * 2.0));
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

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let styleKind = u32(in.styleInfo.x + 0.5);

  // Style 4: Radial hit-line contact flare at note/key strike point
  if (styleKind == 4u) {
    let norm = in.localPx / max(in.halfSize, vec2f(1.0));
    let r2 = dot(norm, norm);
    if (r2 >= 1.35) {
      discard;
    }
    let core = exp(-r2 * 5.8);
    let halo = exp(-r2 * 2.0);
    let intensity = in.params.y;
    let rgb = mix(in.colorTop.rgb, vec3f(1.0, 1.0, 1.0), core * 0.82) * (core * 1.4 + halo * 0.65) * intensity;
    let alpha = clamp((halo * 0.85 + core * 0.45) * in.colorTop.a, 0.0, 1.0);
    if (alpha < 0.002) {
      discard;
    }
    return vec4f(rgb, alpha);
  }

  // Style 5: SeeMusic vertical glowing light plume rising from active key into waterfall
  if (styleKind == 5u) {
    let uT = (in.localPx.x / max(1.0, in.halfSize.x));
    let vT = clamp((in.localPx.y + in.halfSize.y) / max(1.0, in.halfSize.y * 2.0), 0.0, 1.0);
    // vT == 1.0 is at hit-line (brightest base), vT == 0.0 fades out higher up
    let verticalFade = exp(-(1.0 - vT) * 3.4) * smoothstep(0.0, 0.25, vT);
    let beamWidth = mix(1.25, 0.55, vT);
    let radialMask = exp(-uT * uT * beamWidth * 3.8);
    let intensity = in.params.y;
    let plumeEnergy = verticalFade * radialMask * intensity;
    if (plumeEnergy < 0.002) {
      discard;
    }
    let coreMix = radialMask * smoothstep(0.55, 1.0, vT) * 0.35;
    let rgb = mix(in.colorTop.rgb, vec3f(1.0, 1.0, 1.0), coreMix) * plumeEnergy * 0.55;
    let alpha = clamp(plumeEnergy * 0.42 * in.colorTop.a, 0.0, 1.0);
    return vec4f(rgb, alpha);
  }

  let r = min(in.params.x, min(in.halfSize.x, in.halfSize.y));
  let dist = sdRoundedBox(in.localPx, in.halfSize, r);
  let fillAlpha = 1.0 - smoothstep(-0.75, 0.75, dist);
  let glowWidth = max(1.0, in.params.z);
  let glowMask = exp(-max(0.0, dist) / (glowWidth * 0.45)) * step(0.0, dist + 0.75);

  let uT = clamp((in.localPx.x + in.halfSize.x) / max(1.0, in.halfSize.x * 2.0), 0.0, 1.0);
  let vT = clamp((in.localPx.y + in.halfSize.y) / max(1.0, in.halfSize.y * 2.0), 0.0, 1.0);
  let baseCol = mix(in.colorTop, in.colorBottom, vT);
  let press = clamp(in.styleInfo.y, 0.0, 1.0);
  let emissive = in.params.y;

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
    let lipHighlight = exp(-pow((vT - lipStart) * 55.0, 2.0)) * 0.25 * (1.0 - press * 0.5);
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
    let glassRidge = exp(-pow((uT - 0.24) * 4.2, 2.0)) * 0.28;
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
    return vec4f(finalRgb, finalAlpha);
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
  return vec4f(finalRgb, finalAlpha);
}
