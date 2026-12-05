import type { LayoutConfig } from './project';

export function resolveStageLayout(layout: LayoutConfig, width: number, height: number) {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  // Logical pixels are anchored to the stage's 1080p minor axis.
  const uiScale = Math.min(w, h) / 1080;
  const paddingPx = Math.min(539, layout.paddingPx);
  const pad = paddingPx * uiScale;
  const innerW = w - pad * 2;
  const innerH = h - pad * 2;
  const { keyboard } = layout;
  const keyboardWidth = innerW * keyboard.widthRatio;
  const keyboardHeight = keyboard.visible ? innerH * keyboard.heightRatio : 0;
  const minOffsetPx = paddingPx === 0 ? 0 : -paddingPx;
  const maxOffsetXPx = paddingPx + (innerW - keyboardWidth) / uiScale;
  const maxOffsetYPx = paddingPx + (innerH - keyboardHeight) / uiScale;
  const offsetXPx = Math.max(minOffsetPx, Math.min(maxOffsetXPx, keyboard.offsetXPx));
  // Older files express downwards movement as a ratio of the padded height.
  const offsetYPx = Math.max(minOffsetPx, Math.min(maxOffsetYPx,
    keyboard.offsetYPx ?? -keyboard.offsetYRatio * innerH / uiScale,
  ));
  const keyboardLeft = Math.max(0, (paddingPx + offsetXPx) * uiScale);
  const keyboardTop = Math.max(0, h - (paddingPx + offsetYPx) * uiScale - keyboardHeight);
  const waterfallTop = Math.min(keyboardTop, pad + Math.max(0, layout.waterfall.offsetYRatio) * innerH);
  return {
    uiScale, pad, innerW, innerH,
    keyboardLeft, keyboardTop, keyboardWidth, keyboardHeight,
    minOffsetPx, maxOffsetXPx, maxOffsetYPx, offsetXPx, offsetYPx,
    waterfallTop,
  };
}

export function clampKeyboardOffsets(layout: LayoutConfig, width: number, height: number): void {
  const stage = resolveStageLayout(layout, width, height);
  layout.keyboard.offsetXPx = Math.round(stage.offsetXPx) || 0;
  if (layout.keyboard.offsetYPx !== undefined) {
    layout.keyboard.offsetYPx = Math.round(stage.offsetYPx) || 0;
  }
}
