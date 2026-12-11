import { mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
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
import { coverSize, fitSpec, formatSpec, type FormatSpec } from './layout.js';
import { OverlayRenderer, captionHtml, cardHtml, frameHtml } from './overlays.js';
import { runTool } from './ffmpeg.js';
import {
  ShaderRenderer,
  XFADE_FALLBACK,
  isShaderTransition,
  progressAt,
  type ShaderTransition,
} from './shaders.js';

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
  /** Render shader transitions with WebGL when it works (default). false: always use xfade. */
  readonly webgl?: boolean;
}

/** How the shader transitions of one video were rendered. */
export interface TransitionReport {
  readonly shader: number;
  /** 'webgl', 'xfade' (fallback) or 'none' when the storyboard has no shader transitions. */
  readonly path: 'webgl' | 'xfade' | 'none';
  readonly detail: string;
}

export interface ComposedVideo {
  readonly format: VideoFormat;
  /** Absolute paths. */
  readonly path: string;
  readonly contactSheet: string;
  readonly width: number;
  readonly height: number;
  readonly expectedDurationMs: number;
  readonly transitions: TransitionReport;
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
  const s = Math.min(MAX_TRANSITION_S, prev.durationMs / 2000, beat.durationMs / 2000);
  // Whole frames, so shader clips and xfade overlaps last exactly the same time.
  return Math.floor(s * FPS + 1e-6) / FPS;
}

/** Number of frames in the transition into beat i. */
export function transitionFrames(beats: readonly Beat[], i: number): number {
  return Math.round(transitionSeconds(beats, i) * FPS);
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
  /** Seconds into the beat during which the caption shows; captions stay out of transitions. */
  readonly captionWindow?: { readonly from: number; readonly to: number };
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
    // Content wider than its box pans across with an eased move. Taller content (a phone
    // recording) holds on the top of the page, then scrolls down like a viewer would.
    const ease = (p: string) => `(0.5-0.5*cos(PI*${p}))`;
    const x = cover.width > C.width ? `(iw-ow)*${ease(`min(t/${D},1)`)}` : '(iw-ow)/2';
    const focus = beat.visual.type === 'clip' ? (beat.visual.focus ?? 'scroll') : 'scroll';
    const scrollY = {
      scroll: `(ih-oh)*${ease(`min(max((t/${D}-0.15)/0.75,0),1)`)}`,
      top: '0',
      center: '(ih-oh)/2',
      bottom: 'ih-oh',
    }[focus];
    const y = cover.height > C.height ? scrollY : '(ih-oh)/2';
    graph.push(
      cover.width > C.width || cover.height > C.height
        ? `[s]crop=${C.width}:${C.height}:x='${x}':y='${y}'[c]`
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
    const w = options.captionWindow;
    const enable =
      w && (w.from > 0 || w.to < beat.durationMs / 1000)
        ? `:enable='between(t,${w.from.toFixed(3)},${w.to.toFixed(3)})'`
        : '';
    graph.push(`${last}[${index}:v]overlay=0:0:shortest=1${enable}[vc]`);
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

/**
 * ffmpeg argv that joins beat clips with hard cuts (concat), xfade transitions, or
 * pre-rendered shader transition clips. A shader clip replaces the overlap: the end of
 * the previous beat and the start of the next are trimmed by its length, so the total
 * duration is the same as with xfade.
 */
export function joinArgs(
  beats: readonly Beat[],
  clips: readonly string[],
  output: string,
  shaderClips: ReadonlyMap<number, string> = new Map(),
): string[] {
  const norm = `fps=${FPS},settb=1/${FPS},setsar=1,format=yuv420p`;
  const graph: string[] = clips.map((_c, i) => `[${i}:v]setpts=PTS-STARTPTS,${norm}[s${i}]`);
  const extra = [...shaderClips.entries()].sort((a, b) => a[0] - b[0]);
  extra.forEach(([i], k) =>
    graph.push(`[${clips.length + k}:v]setpts=PTS-STARTPTS,${norm}[t${i}]`),
  );
  let current = '[s0]';
  let elapsed = (beats[0]?.durationMs ?? 0) / 1000;
  for (let i = 1; i < clips.length; i++) {
    const beat = beats[i];
    if (!beat) break;
    const td = transitionSeconds(beats, i);
    const out = `[j${i}]`;
    if (td > 0 && shaderClips.has(i)) {
      graph.push(
        `${current}trim=end=${(elapsed - td).toFixed(3)},setpts=PTS-STARTPTS[a${i}]`,
        `[s${i}]trim=start=${td.toFixed(3)},setpts=PTS-STARTPTS[b${i}]`,
        `[a${i}][t${i}][b${i}]concat=n=3:v=1:a=0,settb=1/${FPS}${out}`,
      );
      elapsed += beat.durationMs / 1000 - td;
    } else if (td === 0) {
      // concat changes the time base; xfade needs both inputs on the same one.
      graph.push(`${current}[s${i}]concat=n=2:v=1:a=0,settb=1/${FPS}${out}`);
      elapsed += beat.durationMs / 1000;
    } else {
      graph.push(
        `${current}[s${i}]xfade=transition=${xfadeName(beat.transitionIn)}:duration=${td.toFixed(3)}:offset=${(elapsed - td).toFixed(3)}${out}`,
      );
      elapsed += beat.durationMs / 1000 - td;
    }
    current = out;
  }
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    ...[...clips, ...extra.map(([, c]) => c)].flatMap((c) => ['-i', c]),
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

function xfadeName(t: Beat['transitionIn']): string {
  return isShaderTransition(t) ? XFADE_FALLBACK[t] : t;
}

/**
 * Render the shader transition between two beat clips: the last `frames` frames of
 * `from` blend into the first `frames` frames of `to`, so both shots keep moving.
 */
async function renderShaderClip(options: {
  readonly renderer: ShaderRenderer;
  readonly transition: ShaderTransition;
  readonly from: string;
  readonly fromDurationMs: number;
  readonly to: string;
  readonly frames: number;
  readonly spec: FormatSpec;
  readonly dir: string;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const { dir, frames, signal } = options;
  const run = { ...(signal ? { signal } : {}) };
  await mkdir(dir, { recursive: true });
  const quiet = ['-hide_banner', '-loglevel', 'error'];
  const startMs = options.fromDurationMs - (frames * 1000) / FPS;
  await runTool(
    'ffmpeg',
    [
      ...quiet,
      '-ss',
      sec(startMs),
      '-i',
      options.from,
      '-frames:v',
      String(frames),
      '-y',
      join(dir, 'a-%03d.png'),
    ],
    run,
  );
  await runTool(
    'ffmpeg',
    [...quiet, '-i', options.to, '-frames:v', String(frames), '-y', join(dir, 'b-%03d.png')],
    run,
  );
  const files = await readdir(dir);
  const pick = (prefix: string) => files.filter((f) => f.startsWith(prefix)).sort();
  const a = pick('a-');
  const b = pick('b-');
  if (!a.length || !b.length) throw new Error('could not extract transition frames');
  for (let k = 0; k < frames; k++) {
    signal?.throwIfAborted();
    await options.renderer.renderFrame({
      transition: options.transition,
      from: join(dir, a[Math.min(k, a.length - 1)] ?? ''),
      to: join(dir, b[Math.min(k, b.length - 1)] ?? ''),
      progress: progressAt(k, frames),
      width: options.spec.width,
      height: options.spec.height,
      output: join(dir, `t-${String(k + 1).padStart(3, '0')}.png`),
    });
  }
  const output = `${dir}.mp4`;
  await runTool(
    'ffmpeg',
    [
      ...quiet,
      '-framerate',
      String(FPS),
      '-i',
      join(dir, 't-%03d.png'),
      '-frames:v',
      String(frames),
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
    ],
    run,
  );
  return output;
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
  const shaders = new ShaderRenderer();
  const shaderBeats = beats.flatMap((b, i) =>
    isShaderTransition(b.transitionIn) && transitionFrames(beats, i) > 0 ? [i] : [],
  );
  const styles = [
    ...new Set(shaderBeats.map((i) => beats[i]?.transitionIn ?? 'cut')),
  ] as ShaderTransition[];
  const results: ComposedVideo[] = [];
  try {
    for (const format of request.formats) {
      const spec = fitSpec(formatSpec(format), timeline.viewport);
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
        const captionWindow = {
          from: transitionSeconds(beats, i),
          to: beat.durationMs / 1000 - transitionSeconds(beats, i + 1),
        };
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
            ...(caption ? { caption, captionWindow } : {}),
          }),
          request.signal ? { signal: request.signal } : {},
        );
        clips.push(output);
      }

      const shaderClips = new Map<number, string>();
      let transitions: TransitionReport = {
        shader: 0,
        path: 'none',
        detail: 'No shader transitions.',
      };
      if (shaderBeats.length) {
        const fallback = `${styles.map((t) => `${t} → xfade ${XFADE_FALLBACK[t]}`).join(', ')}`;
        let reason = 'WebGL is not available here';
        if (request.webgl === false) reason = 'WebGL rendering was turned off';
        else if (await shaders.available()) {
          try {
            for (const i of shaderBeats) {
              const beat = beats[i];
              const prev = beats[i - 1];
              const from = clips[i - 1];
              const to = clips[i];
              if (!beat || !prev || !from || !to || !isShaderTransition(beat.transitionIn))
                continue;
              log.debug('rendering shader transition', {
                format,
                beat: beat.id,
                transition: beat.transitionIn,
              });
              shaderClips.set(
                i,
                await renderShaderClip({
                  renderer: shaders,
                  transition: beat.transitionIn,
                  from,
                  fromDurationMs: prev.durationMs,
                  to,
                  frames: transitionFrames(beats, i),
                  spec,
                  dir: join(work, `transition-${String(i + 1).padStart(2, '0')}`),
                  ...(request.signal ? { signal: request.signal } : {}),
                }),
              );
            }
          } catch (error) {
            request.signal?.throwIfAborted();
            shaderClips.clear();
            reason = `WebGL rendering failed (${error instanceof Error ? error.message.slice(0, 160) : 'unknown error'})`;
            log.warn('shader transitions failed; using xfade', { format, reason });
          }
        }
        transitions = shaderClips.size
          ? {
              shader: shaderBeats.length,
              path: 'webgl',
              detail: `${shaderBeats.length} shader transition(s) (${styles.join(', ')}) rendered with WebGL (SwiftShader).`,
            }
          : {
              shader: shaderBeats.length,
              path: 'xfade',
              detail: `${reason}: ${shaderBeats.length} shader transition(s) used the FFmpeg fallback (${fallback}).`,
            };
      }

      const final = join(outDir, `demo-${format}.mp4`);
      const partial = join(work, `joined.mp4`);
      await runTool(
        'ffmpeg',
        joinArgs(beats, clips, partial, shaderClips),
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
        transitions,
      });
      log.info('composed video', { format, durationMs: expected });
    }
  } finally {
    await renderer.close();
    await shaders.close();
  }
  return results;
}
