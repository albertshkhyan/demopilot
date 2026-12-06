import { mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type {
  Beat,
  CaptureTimeline,
  Storyboard,
  VideoFormat,
  Viewport,
} from '@demopilot/contracts';
import { DemoPilotError } from '@demopilot/core';
import type { Logger } from '@demopilot/logger';
import { coverSize, formatSpec, type FormatSpec } from './layout.js';
import { OverlayRenderer, captionHtml, cardHtml, frameHtml } from './overlays.js';
import { runTool } from './ffmpeg.js';

const FPS = 30;
const MAX_TRANSITION_S = 0.4;

export interface ComposeRequest {
  /** Absolute run directory; every input must resolve inside it. */
  readonly runDir: string;
  readonly storyboard: Storyboard;
  readonly timeline: CaptureTimeline;
  readonly formats: readonly VideoFormat[];
  readonly log: Logger;
  readonly signal?: AbortSignal;
}

export interface ComposedVideo {
  readonly format: VideoFormat;
  /** Absolute paths. */
  readonly path: string;
  readonly contactSheet: string;
  readonly width: number;
  readonly height: number;
  readonly expectedDurationMs: number;
}

/** Resolve a run-relative path and refuse anything that leaves the run directory. */
export async function resolveInRun(runDir: string, rel: string): Promise<string> {
  const root = await realpath(runDir);
  const full = await realpath(join(root, rel)).catch(() => undefined);
  if (full === undefined || !full.startsWith(root + sep) || !(await stat(full)).isFile()) {
    throw new DemoPilotError('COMPOSE_INVALID', `${rel} is not a file inside the run directory.`);
  }
  return full;
}

const sec = (ms: number): string => (ms / 1000).toFixed(3);

/** Seconds of overlap for the transition into beat i (0 for a hard cut). */
export function transitionSeconds(beats: readonly Beat[], i: number): number {
  const beat = beats[i];
  const prev = beats[i - 1];
  if (!beat || !prev || beat.transitionIn === 'cut') return 0;
  return Math.min(MAX_TRANSITION_S, prev.durationMs / 2000, beat.durationMs / 2000);
}

export function expectedDurationMs(beats: readonly Beat[]): number {
  const total = beats.reduce((sum, b) => sum + b.durationMs, 0);
  const overlap = beats.reduce((sum, _b, i) => sum + transitionSeconds(beats, i) * 1000, 0);
  return Math.round(total - overlap);
}

/** ffmpeg argv that renders one beat to a normalised clip (size, 30 fps, yuv420p, no audio). */
export function beatArgs(options: {
  readonly beat: Beat;
  readonly spec: FormatSpec;
  /** Size of the recorded browser viewport. */
  readonly viewport: Viewport;
  /** Rendered frame PNG (transparent window over the content). */
  readonly frame?: string;
  readonly source?: string; // video or still, absolute
  readonly card?: string; // rendered card PNG
  readonly caption?: string; // rendered caption PNG
  readonly output: string;
}): string[] {
  const { beat, spec, output } = options;
  const D = sec(beat.durationMs);
  const frames = Math.max(1, Math.round((beat.durationMs / 1000) * FPS));
  const W = spec.width;
  const H = spec.height;
  const C = spec.content;
  const inputs: string[] = [];
  const graph: string[] = [];
  let last: string;

  if (beat.visual.type === 'card') {
    if (!options.card) throw new Error('card beat without a rendered card');
    inputs.push('-loop', '1', '-framerate', String(FPS), '-t', D, '-i', options.card);
    graph.push(`[0:v]scale=${W}:${H},setsar=1[v]`);
    last = '[v]';
  } else {
    if (!options.source) throw new Error('beat without a source');
    const cover = coverSize(options.viewport, C);
    if (beat.visual.type === 'clip') {
      const { startMs, endMs, speed } = beat.visual;
      inputs.push('-ss', sec(startMs), '-t', sec(endMs - startMs), '-i', options.source);
      graph.push(
        `[0:v]setpts=(PTS-STARTPTS)/${speed},fps=${FPS},scale=${cover.width}:${cover.height},setsar=1,tpad=stop_mode=clone:stop_duration=1[s]`,
      );
    } else {
      inputs.push('-i', options.source);
      // Slow push-in so a still never reads as a frozen frame.
      graph.push(
        `[0:v]scale=${cover.width * 2}:${cover.height * 2},zoompan=z='min(zoom+0.0007,1.06)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${cover.width}x${cover.height}:fps=${FPS},setsar=1[s]`,
      );
    }
    // Content wider (or taller) than its box pans across the overflow with an eased move.
    graph.push(
      cover.width > C.width || cover.height > C.height
        ? `[s]crop=${C.width}:${C.height}:x='(iw-ow)*(0.5-0.5*cos(PI*min(t/${D},1)))':y='(ih-oh)/2'[c]`
        : '[s]null[c]',
      `color=c=black:s=${W}x${H}:r=${FPS}:d=${D}[base]`,
      `[base][c]overlay=${C.x}:${C.y}:shortest=1[v0]`,
    );
    if (options.frame) {
      const index = inputs.filter((a) => a === '-i').length;
      inputs.push('-loop', '1', '-framerate', String(FPS), '-i', options.frame);
      graph.push(`[v0][${index}:v]overlay=0:0:shortest=1[v]`);
    } else {
      graph.push('[v0]null[v]');
    }
    last = '[v]';
  }

  if (options.caption) {
    const index = inputs.filter((a) => a === '-i').length;
    inputs.push('-loop', '1', '-framerate', String(FPS), '-i', options.caption);
    graph.push(`${last}[${index}:v]overlay=0:0:shortest=1[vc]`);
    last = '[vc]';
  }
  graph.push(`${last}setsar=1,format=yuv420p[out]`);

  return [
    '-hide_banner',
    '-loglevel',
    'error',
    ...inputs,
    '-filter_complex',
    graph.join(';'),
    '-map',
    '[out]',
    '-t',
    D,
    '-r',
    String(FPS),
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-an',
    '-y',
    output,
  ];
}

/** ffmpeg argv that joins beat clips with hard cuts (concat) or earned transitions (xfade). */
export function joinArgs(
  beats: readonly Beat[],
  clips: readonly string[],
  output: string,
): string[] {
  const graph: string[] = clips.map(
    (_c, i) =>
      `[${i}:v]setpts=PTS-STARTPTS,fps=${FPS},settb=1/${FPS},setsar=1,format=yuv420p[s${i}]`,
  );
  let current = '[s0]';
  let elapsed = (beats[0]?.durationMs ?? 0) / 1000;
  for (let i = 1; i < clips.length; i++) {
    const beat = beats[i];
    if (!beat) break;
    const td = transitionSeconds(beats, i);
    const out = `[j${i}]`;
    if (td === 0) {
      // concat changes the time base; xfade needs both inputs on the same one.
      graph.push(`${current}[s${i}]concat=n=2:v=1:a=0,settb=1/${FPS}${out}`);
      elapsed += beat.durationMs / 1000;
    } else {
      graph.push(
        `${current}[s${i}]xfade=transition=${beat.transitionIn}:duration=${td.toFixed(3)}:offset=${(elapsed - td).toFixed(3)}${out}`,
      );
      elapsed += beat.durationMs / 1000 - td;
    }
    current = out;
  }
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    ...clips.flatMap((c) => ['-i', c]),
    '-filter_complex',
    graph.join(';'),
    '-map',
    current,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-an',
    '-y',
    output,
  ];
}

/** Render every requested format. Files are written under <runDir>/video/. */
export async function composeVideos(request: ComposeRequest): Promise<ComposedVideo[]> {
  const { runDir, storyboard, timeline, log } = request;
  const beats = storyboard.beats;
  const recording =
    timeline.video && beats.some((b) => b.visual.type === 'clip')
      ? await resolveInRun(runDir, timeline.video)
      : undefined;
  if (!recording && beats.some((b) => b.visual.type === 'clip')) {
    throw new DemoPilotError(
      'COMPOSE_INVALID',
      'The storyboard uses clips but the run has no recording.',
    );
  }
  const stills = new Map<string, string>();
  for (const beat of beats) {
    if (beat.visual.type === 'still' && !stills.has(beat.visual.path)) {
      stills.set(beat.visual.path, await resolveInRun(runDir, beat.visual.path));
    }
  }

  const outDir = join(runDir, 'video');
  await mkdir(outDir, { recursive: true });
  const renderer = new OverlayRenderer();
  const results: ComposedVideo[] = [];
  try {
    for (const format of request.formats) {
      const spec = formatSpec(format);
      const work = join(outDir, `.work-${format}`);
      await rm(work, { recursive: true, force: true });
      await mkdir(work, { recursive: true });
      const frame = join(work, 'frame.png');
      await renderer.render(spec, frameHtml(spec), frame, true);
      const clips: string[] = [];
      for (const [i, beat] of beats.entries()) {
        request.signal?.throwIfAborted();
        const n = String(i + 1).padStart(2, '0');
        let card: string | undefined;
        let caption: string | undefined;
        if (beat.visual.type === 'card') {
          card = join(work, `card-${n}.png`);
          await renderer.render(
            spec,
            cardHtml(spec, beat.visual.title, beat.visual.subtitle),
            card,
            false,
          );
        }
        if (beat.caption) {
          caption = join(work, `caption-${n}.png`);
          await renderer.render(spec, captionHtml(spec, beat.caption), caption, true);
        }
        const source =
          beat.visual.type === 'clip'
            ? recording
            : beat.visual.type === 'still'
              ? stills.get(beat.visual.path)
              : undefined;
        const output = join(work, `beat-${n}.mp4`);
        log.debug('rendering beat', { format, beat: beat.id });
        await runTool(
          'ffmpeg',
          beatArgs({
            beat,
            spec,
            viewport: timeline.viewport,
            frame,
            output,
            ...(source ? { source } : {}),
            ...(card ? { card } : {}),
            ...(caption ? { caption } : {}),
          }),
          request.signal ? { signal: request.signal } : {},
        );
        clips.push(output);
      }

      const final = join(outDir, `demo-${format}.mp4`);
      const partial = join(work, `joined.mp4`);
      await runTool(
        'ffmpeg',
        joinArgs(beats, clips, partial),
        request.signal ? { signal: request.signal } : {},
      );
      await rename(partial, final); // only complete files appear under video/

      const expected = expectedDurationMs(beats);
      const sheet = join(outDir, `contact-${format}.png`);
      const thumb = format === 'landscape' ? '320:-2' : '180:-2';
      await runTool('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        final,
        '-vf',
        `fps=${(12 / Math.max(1, expected / 1000)).toFixed(4)},scale=${thumb},tile=6x2`,
        '-frames:v',
        '1',
        '-y',
        sheet,
      ]);
      await rm(work, { recursive: true, force: true });
      results.push({
        format,
        path: final,
        contactSheet: sheet,
        width: spec.width,
        height: spec.height,
        expectedDurationMs: expected,
      });
      log.info('composed video', { format, durationMs: expected });
    }
  } finally {
    await renderer.close();
  }
  return results;
}
