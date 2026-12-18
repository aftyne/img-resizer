/**
 * Client-side image processing utilities:
 *  - decoding (createImageBitmap → <img> fallback, including SVG)
 *  - high-quality resizing (multi-step halving via OffscreenCanvas → <canvas>)
 *  - multi-format encoding (WebP, JPEG, PNG, AVIF via @jsquash/avif, pure-JS BMP & ICO)
 *  - byte formatting / naming helpers
 *  - a small promise concurrency limiter
 *  - ZIP packaging + download helpers
 */
import type { EncodeSettings, IcoSizeOption, OutputFormat } from '../types/image';

/* -------------------------------------------------------------------------- */
/*                               Format support                               */
/* -------------------------------------------------------------------------- */

export const OUTPUT_FORMATS: readonly OutputFormat[] = ['webp', 'jpeg', 'png', 'avif', 'bmp', 'ico'];
export const ICO_SIZE_OPTIONS: readonly IcoSizeOption[] = ['auto', 16, 32, 48, 64, 128, 256];
export const ICO_MAX_DIMENSION = 256;

export interface FormatMetadata {
  label: string;
  shortLabel: string;
  extension: string;
  mime: string;
  lossy: boolean;
  supportsAlpha: boolean;
}

export const FORMAT_META: Record<OutputFormat, FormatMetadata> = {
  webp: { label: 'WebP', shortLabel: 'WEBP', extension: 'webp', mime: 'image/webp', lossy: true, supportsAlpha: true },
  jpeg: { label: 'JPEG', shortLabel: 'JPG', extension: 'jpg', mime: 'image/jpeg', lossy: true, supportsAlpha: false },
  png: { label: 'PNG', shortLabel: 'PNG', extension: 'png', mime: 'image/png', lossy: false, supportsAlpha: true },
  avif: { label: 'AVIF', shortLabel: 'AVIF', extension: 'avif', mime: 'image/avif', lossy: true, supportsAlpha: true },
  bmp: { label: 'BMP', shortLabel: 'BMP', extension: 'bmp', mime: 'image/bmp', lossy: false, supportsAlpha: false },
  ico: { label: 'ICO', shortLabel: 'ICO', extension: 'ico', mime: 'image/x-icon', lossy: false, supportsAlpha: true },
};

export const ACCEPTED_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/pjpeg',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/svg+xml',
] as const;

const ACCEPTED_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.jfif',
  '.pjpeg',
  '.pjp',
  '.webp',
  '.avif',
  '.gif',
  '.bmp',
  '.ico',
  '.svg',
] as const;

export const ACCEPT_ATTRIBUTE = [...ACCEPTED_MIME_TYPES, ...ACCEPTED_EXTENSIONS].join(',');

const ACCEPTED_EXTENSION_RE = /\.(png|jpe?g|jfif|pjpeg|pjp|webp|avif|gif|bmp|ico|svg)$/i;

/** True if the file looks like a supported input (by MIME type or file extension). */
export function isSupportedImage(file: File): boolean {
  if ((ACCEPTED_MIME_TYPES as readonly string[]).includes(file.type)) return true;
  return ACCEPTED_EXTENSION_RE.test(file.name);
}

const EXT_FORMAT_LABEL_MAP: Record<string, string> = {
  png: 'PNG',
  jpg: 'JPG',
  jpeg: 'JPG',
  jfif: 'JFIF',
  pjpeg: 'JFIF',
  pjp: 'JFIF',
  webp: 'WEBP',
  avif: 'AVIF',
  gif: 'GIF',
  bmp: 'BMP',
  ico: 'ICO',
  svg: 'SVG',
};

const MIME_FORMAT_LABEL_MAP: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPG',
  'image/pjpeg': 'JFIF',
  'image/webp': 'WEBP',
  'image/avif': 'AVIF',
  'image/gif': 'GIF',
  'image/bmp': 'BMP',
  'image/x-icon': 'ICO',
  'image/vnd.microsoft.icon': 'ICO',
  'image/svg+xml': 'SVG',
};

/** Returns a short uppercase format badge label (e.g. `JFIF`, `PNG`, `SVG`) for a source file. */
export function detectSourceFormatLabel(file: File): string {
  const match = /\.([^./\\]+)$/.exec(file.name.trim());
  if (match) {
    const mapped = EXT_FORMAT_LABEL_MAP[match[1].toLowerCase()];
    if (mapped) return mapped;
  }
  const byMime = MIME_FORMAT_LABEL_MAP[file.type.toLowerCase()];
  if (byMime) return byMime;
  return 'IMG';
}

/* -------------------------------------------------------------------------- */
/*                                   Errors                                   */
/* -------------------------------------------------------------------------- */

export class ImageProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageProcessingError';
  }
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof ImageProcessingError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return 'Unexpected error while processing this image.';
}

/* -------------------------------------------------------------------------- */
/*                                 Dimensions                                 */
/* -------------------------------------------------------------------------- */

export const MIN_SCALE = 1;
export const DEFAULT_MAX_SCALE = 100;
export const MAX_SCALE = 200;
export const MIN_MAX_WIDTH = 1;
export const MAX_MAX_WIDTH = 16_384;
export const MIN_QUALITY = 10;
export const MAX_QUALITY = 100;

/** Conservative canvas limits that hold across Chromium, Firefox and Safari. */
const MAX_CANVAS_SIDE = 16_384;
const MAX_CANVAS_AREA = 16_384 * 16_384;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function computeTargetDimensions(
  originalWidth: number,
  originalHeight: number,
  percentage: number,
): { width: number; height: number } {
  return {
    width: Math.max(1, Math.round(originalWidth * (percentage / 100))),
    height: Math.max(1, Math.round(originalHeight * (percentage / 100))),
  };
}

/**
 * Calculates target dimensions for `PX` mode ("Max Width (px)") while preserving
 * aspect ratio and ensuring images narrower than `maxWidth` are never upscaled
 * beyond their native resolution.
 */
export function computeTargetDimensionsByMaxWidth(
  originalWidth: number,
  originalHeight: number,
  maxWidth: number,
): { width: number; height: number } {
  const safeMaxWidth = Math.max(1, Math.round(maxWidth));
  if (originalWidth <= safeMaxWidth) {
    return {
      width: Math.max(1, Math.round(originalWidth)),
      height: Math.max(1, Math.round(originalHeight)),
    };
  }
  const ratio = safeMaxWidth / originalWidth;
  return {
    width: safeMaxWidth,
    height: Math.max(1, Math.round(originalHeight * ratio)),
  };
}

function fitDimensionsWithin(
  width: number,
  height: number,
  maxSide: number,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxSide) return { width, height };
  const ratio = maxSide / longest;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

/** Resolves output dimensions for the active tab, resize mode, and ICO size constraints. */
export function resolveTargetDimensions(
  originalWidth: number,
  originalHeight: number,
  settings: Pick<EncodeSettings, 'tab' | 'format' | 'mode' | 'scale' | 'maxWidth' | 'icoSize'>,
): { width: number; height: number } {
  let base: { width: number; height: number };

  if (settings.tab === 'convert') {
    base = {
      width: Math.max(1, Math.round(originalWidth)),
      height: Math.max(1, Math.round(originalHeight)),
    };
  } else if (settings.mode === 'px') {
    const maxWidth = clamp(settings.maxWidth, MIN_MAX_WIDTH, MAX_MAX_WIDTH);
    base = computeTargetDimensionsByMaxWidth(originalWidth, originalHeight, maxWidth);
  } else {
    const scale = clamp(settings.scale, MIN_SCALE, MAX_SCALE);
    base = computeTargetDimensions(originalWidth, originalHeight, scale);
  }

  if (settings.format === 'ico') {
    if (settings.icoSize === 'auto') {
      return fitDimensionsWithin(base.width, base.height, ICO_MAX_DIMENSION);
    }
    return { width: settings.icoSize, height: settings.icoSize };
  }

  return base;
}

/* -------------------------------------------------------------------------- */
/*                                  Decoding                                  */
/* -------------------------------------------------------------------------- */

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  /** Frees decoded pixel memory / object URLs. Always call when done. */
  release: () => void;
}

const DECODE_ERROR_MESSAGE = 'Could not decode image — the file may be corrupt or in an unsupported format.';

function decodeWithImageElement(file: Blob): Promise<DecodedImage> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';

    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
    };

    img.onload = () => {
      cleanup();
      if (!img.naturalWidth || !img.naturalHeight) {
        URL.revokeObjectURL(url);
        reject(new ImageProcessingError(DECODE_ERROR_MESSAGE));
        return;
      }
      resolve({
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        release: () => {
          URL.revokeObjectURL(url);
          img.removeAttribute('src');
        },
      });
    };
    img.onerror = () => {
      cleanup();
      URL.revokeObjectURL(url);
      reject(new ImageProcessingError(DECODE_ERROR_MESSAGE));
    };

    img.src = url;
  });
}

async function decodeImage(file: Blob): Promise<DecodedImage> {
  const isSvg = file.type === 'image/svg+xml' || (file instanceof File && /\.svg$/i.test(file.name));
  if (!isSvg && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      // Some browsers can't decode certain formats (e.g. AVIF or ICO) via createImageBitmap
      // but can through <img>. Fall through to the element-based decoder.
    }
  }
  return decodeWithImageElement(file);
}

/* -------------------------------------------------------------------------- */
/*                             Resize + Multi-format                          */
/* -------------------------------------------------------------------------- */

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;
type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface CanvasSurface {
  canvas: AnyCanvas;
  ctx: Context2D;
}

export type SurfaceFactory = (width: number, height: number) => CanvasSurface | null;

function releaseCanvas(canvas: AnyCanvas | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function drawHighQuality(
  ctx: Context2D,
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
  dx = 0,
  dy = 0,
): void {
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, srcWidth, srcHeight, dx, dy, dstWidth, dstHeight);
}

/**
 * Renders `source` (`originalWidth × originalHeight`) onto `targetCtx` sized at
 * `targetWidth × targetHeight`.
 *
 * When downscaling below 50% on either dimension, iteratively halves the image
 * using at most two ping-pong intermediate canvases before drawing the final pass,
 * avoiding single-pass 2×2 bilinear aliasing/moiré artifacts.
 * All intermediate canvases have their dimensions zeroed out before returning.
 */
export function renderWithStepDown(
  source: CanvasImageSource,
  originalWidth: number,
  originalHeight: number,
  targetWidth: number,
  targetHeight: number,
  targetCtx: Context2D,
  createSurface: SurfaceFactory,
): void {
  const needsStepDown = targetWidth < originalWidth * 0.5 || targetHeight < originalHeight * 0.5;

  if (!needsStepDown) {
    drawHighQuality(targetCtx, source, originalWidth, originalHeight, targetWidth, targetHeight);
    return;
  }

  const pingPong: [CanvasSurface | null, CanvasSurface | null] = [null, null];

  try {
    let currentSource: CanvasImageSource = source;
    let currentWidth = originalWidth;
    let currentHeight = originalHeight;
    let writeIndex: 0 | 1 = 0;

    while (currentWidth * 0.5 > targetWidth && currentHeight * 0.5 > targetHeight) {
      const nextWidth = Math.max(targetWidth, Math.floor(currentWidth * 0.5));
      const nextHeight = Math.max(targetHeight, Math.floor(currentHeight * 0.5));

      let writeSurface = pingPong[writeIndex];
      if (!writeSurface) {
        writeSurface = createSurface(nextWidth, nextHeight);
        if (!writeSurface) {
          throw new ImageProcessingError('Could not allocate intermediate canvas for step-down resize.');
        }
        pingPong[writeIndex] = writeSurface;
      } else {
        writeSurface.canvas.width = nextWidth;
        writeSurface.canvas.height = nextHeight;
      }

      drawHighQuality(writeSurface.ctx, currentSource, currentWidth, currentHeight, nextWidth, nextHeight);

      currentSource = writeSurface.canvas;
      currentWidth = nextWidth;
      currentHeight = nextHeight;
      writeIndex = writeIndex === 0 ? 1 : 0;
    }

    // Final pass: draw from the last intermediate buffer onto the final output canvas.
    drawHighQuality(targetCtx, currentSource, currentWidth, currentHeight, targetWidth, targetHeight);
  } finally {
    // Zero out temporary canvas dimensions so the browser releases GPU textures immediately.
    releaseCanvas(pingPong[0]?.canvas);
    releaseCanvas(pingPong[1]?.canvas);
  }
}

function createOffscreenSurface(width: number, height: number): CanvasSurface | null {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    releaseCanvas(canvas);
    return null;
  }
  return { canvas, ctx };
}

function createHtmlSurface(width: number, height: number): CanvasSurface | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    releaseCanvas(canvas);
    return null;
  }
  return { canvas, ctx };
}

function renderToSurface(
  source: CanvasImageSource,
  originalWidth: number,
  originalHeight: number,
  targetWidth: number,
  targetHeight: number,
  targetCtx: Context2D,
  createSurface: SurfaceFactory,
  settings: EncodeSettings,
): void {
  const meta = FORMAT_META[settings.format];

  // Fill background matte before drawing for formats without alpha (JPEG, BMP).
  if (!meta.supportsAlpha) {
    targetCtx.fillStyle = settings.matteColor || '#ffffff';
    targetCtx.fillRect(0, 0, targetWidth, targetHeight);
  }

  // For fixed-size square ICO presets, center-contain aspect ratio cleanly on the square canvas.
  if (settings.format === 'ico' && settings.icoSize !== 'auto') {
    const fitted = fitDimensionsWithin(originalWidth, originalHeight, settings.icoSize);
    if (fitted.width === targetWidth && fitted.height === targetHeight) {
      renderWithStepDown(
        source,
        originalWidth,
        originalHeight,
        targetWidth,
        targetHeight,
        targetCtx,
        createSurface,
      );
      return;
    }

    const inner = createSurface(fitted.width, fitted.height);
    if (!inner) {
      throw new ImageProcessingError('Could not allocate intermediate canvas for ICO sizing.');
    }
    try {
      renderWithStepDown(
        source,
        originalWidth,
        originalHeight,
        fitted.width,
        fitted.height,
        inner.ctx,
        createSurface,
      );
      const dx = Math.floor((targetWidth - fitted.width) / 2);
      const dy = Math.floor((targetHeight - fitted.height) / 2);
      drawHighQuality(targetCtx, inner.canvas, fitted.width, fitted.height, fitted.width, fitted.height, dx, dy);
    } finally {
      releaseCanvas(inner.canvas);
    }
    return;
  }

  renderWithStepDown(
    source,
    originalWidth,
    originalHeight,
    targetWidth,
    targetHeight,
    targetCtx,
    createSurface,
  );
}

/** Encodes RGBA `ImageData` into an uncompressed 24-bit BGR BMP Blob. */
export function encodeRgbaToBmpBlob(imageData: ImageData): Blob {
  const { width, height, data } = imageData;
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelArraySize = rowStride * height;
  const fileSize = 54 + pixelArraySize;
  const buffer = new ArrayBuffer(fileSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // BITMAPFILEHEADER (14 bytes)
  view.setUint8(0, 0x42); // 'B'
  view.setUint8(1, 0x4d); // 'M'
  view.setUint32(2, fileSize, true);
  view.setUint32(6, 0, true); // reserved
  view.setUint32(10, 54, true); // pixel data offset

  // BITMAPINFOHEADER (40 bytes)
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true); // positive = bottom-up scanlines
  view.setUint16(26, 1, true); // color planes
  view.setUint16(28, 24, true); // 24-bit BGR
  view.setUint32(30, 0, true); // BI_RGB (no compression)
  view.setUint32(34, pixelArraySize, true);
  view.setInt32(38, 2835, true); // 72 DPI
  view.setInt32(42, 2835, true);
  view.setUint32(46, 0, true);
  view.setUint32(50, 0, true);

  // Pixel data (bottom-up rows, BGR byte order)
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 4;
    const dstRow = 54 + y * rowStride;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 3;
      bytes[d] = data[s + 2];     // B
      bytes[d + 1] = data[s + 1]; // G
      bytes[d + 2] = data[s];     // R
    }
  }

  return new Blob([buffer], { type: 'image/bmp' });
}

/** Wraps a PNG payload into a single-entry Windows `.ico` container. */
export function wrapPngInIcoBlob(pngBytes: Uint8Array, width: number, height: number): Blob {
  const headerSize = 6 + 16;
  const buffer = new ArrayBuffer(headerSize + pngBytes.byteLength);
  const view = new DataView(buffer);

  // ICONDIR (6 bytes)
  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // type 1 = ICO
  view.setUint16(4, 1, true); // 1 image

  // ICONDIRENTRY (16 bytes)
  view.setUint8(6, width >= 256 ? 0 : width);
  view.setUint8(7, height >= 256 ? 0 : height);
  view.setUint8(8, 0); // palette color count
  view.setUint8(9, 0); // reserved
  view.setUint16(10, 1, true); // color planes
  view.setUint16(12, 32, true); // bits per pixel
  view.setUint32(14, pngBytes.byteLength, true);
  view.setUint32(18, headerSize, true);

  new Uint8Array(buffer, headerSize).set(pngBytes);
  return new Blob([buffer], { type: 'image/x-icon' });
}

async function encodeImageDataToAvifBlob(imageData: ImageData, qualityPercent: number): Promise<Blob> {
  try {
    const { encode } = await import('@jsquash/avif');
    const avifBuffer = await encode(imageData, {
      quality: clamp(Math.round(qualityPercent), MIN_QUALITY, MAX_QUALITY),
    });
    return new Blob([avifBuffer], { type: 'image/avif' });
  } catch (err) {
    throw new ImageProcessingError(
      err instanceof Error && err.message
        ? `AVIF encoding failed: ${err.message}`
        : 'AVIF encoding failed in this browser.',
    );
  }
}

async function canvasToBlob(
  canvas: AnyCanvas,
  mime: string,
  quality?: number,
): Promise<Blob | null> {
  if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob(quality !== undefined ? { type: mime, quality } : { type: mime });
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  return new Promise<Blob | null>((resolve) =>
    quality !== undefined ? htmlCanvas.toBlob(resolve, mime, quality) : htmlCanvas.toBlob(resolve, mime),
  );
}

async function encodeSurfaceToFormat(
  surface: CanvasSurface,
  width: number,
  height: number,
  settings: EncodeSettings,
): Promise<Blob | null> {
  const { format } = settings;
  const meta = FORMAT_META[format];
  const quality = clamp(settings.quality, MIN_QUALITY, MAX_QUALITY) / 100;

  if (format === 'webp' || format === 'jpeg' || format === 'png') {
    const blob = await canvasToBlob(surface.canvas, meta.mime, meta.lossy ? quality : undefined);
    if (blob && blob.type !== meta.mime) {
      if (format === 'webp') {
        throw new ImageProcessingError('This browser cannot encode WebP. Please use a recent Chrome, Edge or Firefox.');
      }
      throw new ImageProcessingError(`This browser cannot encode ${meta.label}.`);
    }
    return blob;
  }

  if (format === 'bmp') {
    const imageData = surface.ctx.getImageData(0, 0, width, height);
    return encodeRgbaToBmpBlob(imageData);
  }

  if (format === 'ico') {
    const pngBlob = await canvasToBlob(surface.canvas, 'image/png');
    if (!pngBlob || pngBlob.size === 0) return null;
    const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
    return wrapPngInIcoBlob(pngBytes, width, height);
  }

  if (format === 'avif') {
    const imageData = surface.ctx.getImageData(0, 0, width, height);
    return encodeImageDataToAvifBlob(imageData, settings.quality);
  }

  return null;
}

async function encodeWithOffscreenCanvas(
  source: CanvasImageSource,
  originalWidth: number,
  originalHeight: number,
  targetWidth: number,
  targetHeight: number,
  settings: EncodeSettings,
): Promise<Blob | null> {
  const target = createOffscreenSurface(targetWidth, targetHeight);
  if (!target) return null;
  const canvas = target.canvas as OffscreenCanvas;
  if (typeof canvas.convertToBlob !== 'function') {
    releaseCanvas(canvas);
    return null;
  }

  try {
    renderToSurface(
      source,
      originalWidth,
      originalHeight,
      targetWidth,
      targetHeight,
      target.ctx,
      createOffscreenSurface,
      settings,
    );
    return await encodeSurfaceToFormat(target, targetWidth, targetHeight, settings);
  } finally {
    // Release the backing store eagerly instead of waiting for GC.
    releaseCanvas(canvas);
  }
}

async function encodeWithHtmlCanvas(
  source: CanvasImageSource,
  originalWidth: number,
  originalHeight: number,
  targetWidth: number,
  targetHeight: number,
  settings: EncodeSettings,
): Promise<Blob | null> {
  const target = createHtmlSurface(targetWidth, targetHeight);
  if (!target) {
    throw new ImageProcessingError('Canvas 2D context is not available in this browser.');
  }
  const canvas = target.canvas as HTMLCanvasElement;

  try {
    renderToSurface(
      source,
      originalWidth,
      originalHeight,
      targetWidth,
      targetHeight,
      target.ctx,
      createHtmlSurface,
      settings,
    );
    return await encodeSurfaceToFormat(target, targetWidth, targetHeight, settings);
  } finally {
    releaseCanvas(canvas);
  }
}

export interface ResizeOutput {
  blob: Blob;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

/**
 * Decodes `file`, resizes it according to `settings` (preserving original dimensions in
 * `convert` tab, or `%` / `PX` in `resize` tab, using multi-step halving when scaling
 * below 50%) and encodes it to the selected `settings.format`.
 */
export async function processImage(file: Blob, settings: EncodeSettings): Promise<ResizeOutput> {
  const decoded = await decodeImage(file);
  try {
    const { width, height } = resolveTargetDimensions(decoded.width, decoded.height, settings);

    if (width > MAX_CANVAS_SIDE || height > MAX_CANVAS_SIDE || width * height > MAX_CANVAS_AREA) {
      throw new ImageProcessingError(
        `Output ${width}×${height} exceeds the browser canvas limit — choose a smaller scale.`,
      );
    }

    let blob: Blob | null = null;
    try {
      blob = await encodeWithOffscreenCanvas(decoded.source, decoded.width, decoded.height, width, height, settings);
    } catch (err) {
      if (err instanceof ImageProcessingError) throw err;
      blob = null; // fall back to the DOM canvas below
    }
    if (!blob) {
      blob = await encodeWithHtmlCanvas(decoded.source, decoded.width, decoded.height, width, height, settings);
    }

    if (!blob || blob.size === 0) {
      throw new ImageProcessingError('Encoding failed — the browser returned an empty image.');
    }

    return { blob, width, height, originalWidth: decoded.width, originalHeight: decoded.height };
  } finally {
    decoded.release();
  }
}

/** Backwards-compatible alias for `processImage`. */
export const resizeImageToWebP = processImage;

/* -------------------------------------------------------------------------- */
/*                              Formatting helpers                            */
/* -------------------------------------------------------------------------- */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;

/** 2_516_582 → "2.4 MB", 317_440 → "310 KB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length - 1);
  const value = bytes / 1024 ** exponent;
  const decimals = exponent === 0 ? 0 : exponent === 1 ? (value < 10 ? 1 : 0) : 1;
  return `${value.toFixed(decimals)} ${BYTE_UNITS[exponent]}`;
}

/** Signed percentage change, e.g. 2.4 MB → 310 KB ⇒ -87. */
export function percentChange(from: number, to: number): number {
  if (from <= 0) return 0;
  return Math.round(((to - from) / from) * 100);
}

export function formatPercentChange(change: number): string {
  return change > 0 ? `+${change}%` : `${change}%`;
}

/** "hero-banner.png" → "hero-banner.jpg" | "hero-banner-50pct.webp" | "hero-banner-1200px.avif". */
export function buildOutputName(
  originalName: string,
  format: OutputFormat,
  scaleOrSuffix?: number | string | null,
  appendSuffix = false,
): string {
  const base = originalName.replace(/\.[^./\\]+$/, '').trim() || 'image';
  const ext = FORMAT_META[format].extension;
  if (!appendSuffix || scaleOrSuffix === undefined || scaleOrSuffix === null || scaleOrSuffix === '') {
    return `${base}.${ext}`;
  }
  const suffix = typeof scaleOrSuffix === 'number' ? `${scaleOrSuffix}pct` : scaleOrSuffix;
  return `${base}-${suffix}.${ext}`;
}

/** Returns `name` or a "-1", "-2", … variant that is not yet in `used` (case-insensitive). */
export function uniqueFileName(name: string, used: Set<string>): string {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let i = 1; used.has(candidate.toLowerCase()); i++) {
    candidate = `${base}-${i}${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** "20261106-122020" */
export function timestampForFilename(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/* -------------------------------------------------------------------------- */
/*                             Concurrency limiter                            */
/* -------------------------------------------------------------------------- */

export type LimitedRunner = <T>(task: () => Promise<T>) => Promise<T>;

/**
 * Creates a runner that executes at most `limit` async tasks at once; extra tasks wait
 * in FIFO order. Keeps decode/encode memory bounded when many large files are queued.
 */
export function createConcurrencyLimiter(limit: number): LimitedRunner {
  const max = Math.max(1, Math.floor(limit));
  const waiting: Array<() => void> = [];
  let active = 0;

  const next = () => {
    if (active >= max) return;
    const start = waiting.shift();
    if (!start) return;
    active++;
    start();
  };

  return <T,>(task: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            active--;
            next();
          });
      });
      next();
    });
}

/** 3 workers on typical machines, 4 on machines with 8+ logical cores. */
export const DEFAULT_CONCURRENCY =
  typeof navigator !== 'undefined' && (navigator.hardwareConcurrency ?? 0) >= 8 ? 4 : 3;

/** Lets the browser paint between heavy tasks. */
export function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/* -------------------------------------------------------------------------- */
/*                              Download / ZIP                                */
/* -------------------------------------------------------------------------- */

/** Triggers a browser download for an existing (caller-owned) object URL. */
export function downloadFromUrl(url: string, filename: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Triggers a download for a blob, creating and later revoking a temporary object URL. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  downloadFromUrl(url, filename);
  // Give the browser time to start the download before revoking.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Bundles files into a ZIP. Uncompressed BMPs use DEFLATE; compressed formats use STORE. */
export async function createZipBlob(entries: ReadonlyArray<{ name: string; blob: Blob }>): Promise<Blob> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  for (const { name, blob } of entries) {
    const isBmp = /\.bmp$/i.test(name) || blob.type === 'image/bmp';
    zip.file(name, blob, {
      binary: true,
      compression: isBmp ? 'DEFLATE' : 'STORE',
      ...(isBmp ? { compressionOptions: { level: 6 } } : {}),
    });
  }
  return zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
}
