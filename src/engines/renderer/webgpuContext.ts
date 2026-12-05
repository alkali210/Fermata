export interface WebGpuDiagnostics {
  available: boolean;
  adapterVendor: string;
  adapterArchitecture: string;
  adapterDevice: string;
  adapterDescription: string;
  isFallbackAdapter: boolean;
  preferredCanvasFormat: GPUTextureFormat;
  maxTextureDimension2D: number;
  maxBufferSize: number;
  supportsRgba16FloatRenderable: boolean;
  errorMessage?: string;
}

export interface WebGpuDeviceContext {
  adapter: GPUAdapter;
  device: GPUDevice;
  preferredFormat: GPUTextureFormat;
  diagnostics: WebGpuDiagnostics;
}

/**
 * Strictly initializes WebGPU with high-performance adapter preference (REN-01).
 * Never falls back to WebGL; throws a descriptive diagnostic error if WebGPU is unavailable.
 */
export async function initializeWebGpuContext(): Promise<WebGpuDeviceContext> {
  if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) {
    throw new Error(
      'WebGPU is not available in this Electron/Chromium environment. Ensure Windows 10/11 GPU drivers are up to date (WebGL fallback is intentionally disabled).',
    );
  }

  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: 'high-performance',
  });

  if (!adapter) {
    throw new Error(
      'No compatible WebGPU hardware adapter was found. Verify DirectX 12 / Vulkan GPU drivers on Windows 10/11.',
    );
  }

  const info = adapter.info;
  const maxTex2D = adapter.limits.maxTextureDimension2D;
  if (maxTex2D < 4096) {
    throw new Error(
      `WebGPU adapter maxTextureDimension2D (${maxTex2D}) is below 4096 required for 4K rendering.`,
    );
  }

  const device = await adapter.requestDevice({
    requiredLimits: {
      maxTextureDimension2D: Math.min(8192, maxTex2D),
      maxBufferSize: Math.min(512 * 1024 * 1024, adapter.limits.maxBufferSize),
    },
  });

  device.addEventListener('uncapturederror', (event) => {
    console.error('[Fermata WebGPU] Uncaptured error:', event.error.message);
  });

  device.lost.then((lostInfo) => {
    if (lostInfo.reason !== 'destroyed') {
      console.error('[Fermata WebGPU] Device lost:', lostInfo.reason, lostInfo.message);
    }
  });

  // Probe rgba16float render-attachment + filterable sampling support for HDR Bloom
  let supportsRgba16FloatRenderable = false;
  try {
    const probeTex = device.createTexture({
      size: { width: 4, height: 4 },
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    probeTex.destroy();
    supportsRgba16FloatRenderable = true;
  } catch {
    supportsRgba16FloatRenderable = false;
  }

  const preferredFormat = navigator.gpu.getPreferredCanvasFormat();

  const diagnostics: WebGpuDiagnostics = {
    available: true,
    adapterVendor: info.vendor || 'unknown',
    adapterArchitecture: info.architecture || 'unknown',
    adapterDevice: info.device || 'unknown',
    adapterDescription: info.description || 'unknown',
    isFallbackAdapter: Boolean((adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter),
    preferredCanvasFormat: preferredFormat,
    maxTextureDimension2D: maxTex2D,
    maxBufferSize: adapter.limits.maxBufferSize,
    supportsRgba16FloatRenderable,
  };

  return {
    adapter,
    device,
    preferredFormat,
    diagnostics,
  };
}
