import type { Viewport, VideoFormat } from '@demopilot/contracts';

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FormatSpec {
  readonly width: number;
  readonly height: number;
  /** Where recorded content goes. Content covers this box; wider content pans across it. */
  readonly content: Box;
  /** Where captions go; never in the bottom quarter of a vertical frame. */
  readonly caption: Box;
  /** Where card text is centred. */
  readonly card: Box;
}

const even = (n: number): number => Math.round(n / 2) * 2;
const evenUp = (n: number): number => Math.ceil(n / 2) * 2;

/**
 * Frame layouts. Vertical follows the short-form safe zone (Curio Thread Studio rules):
 * key text between ~12% and ~72% of the height, nothing important in the bottom 25%.
 */
export function formatSpec(format: VideoFormat): FormatSpec {
  if (format === 'landscape') {
    const W = 1920;
    const H = 1080;
    return {
      width: W,
      height: H,
      content: { x: 64, y: 36, width: 1792, height: 1008 },
      caption: { x: 160, y: 900, width: 1600, height: 120 },
      card: { x: 160, y: 140, width: 1600, height: 800 },
    };
  }
  const W = 1080;
  const H = 1920;
  return {
    width: W,
    height: H,
    content: { x: 40, y: even(H * 0.28), width: 1000, height: even(H * 0.44) },
    caption: { x: 80, y: evenUp(H * 0.12), width: 920, height: even(H * 0.14) },
    card: { x: 80, y: evenUp(H * 0.12), width: 920, height: even(H * 0.6) },
  };
}

/**
 * The format adjusted to the recording. A portrait (phone) recording in a landscape
 * video is fitted to the full content height inside a phone-shaped window, instead of
 * being cropped to a strip. Otherwise the format is unchanged: in a vertical video a
 * phone recording fills the width and pans down the page.
 */
export function fitSpec(spec: FormatSpec, viewport: Viewport): FormatSpec {
  const portraitRecording = viewport.height > viewport.width;
  const landscapeVideo = spec.width > spec.height;
  if (!portraitRecording || !landscapeVideo) return spec;
  const C = spec.content;
  const width = even((C.height * viewport.width) / viewport.height);
  return {
    ...spec,
    content: { x: even((spec.width - width) / 2), y: C.y, width, height: C.height },
  };
}

/**
 * Size the content is scaled to so that it covers the box (no bars). When it is wider
 * or taller than the box, the composer pans across the overflow.
 */
export function coverSize(viewport: Viewport, box: Box): { width: number; height: number } {
  const scale = Math.max(box.width / viewport.width, box.height / viewport.height);
  return {
    width: Math.max(box.width, even(viewport.width * scale)),
    height: Math.max(box.height, even(viewport.height * scale)),
  };
}
