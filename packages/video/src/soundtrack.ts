/**
 * Everything under the picture besides the voice: subtitles from the spoken lines, a music
 * bed that ducks under the voice, and a soft whoosh on each transition.
 *
 * The generated music and whooshes are synthesised by FFmpeg from sine waves and noise,
 * so there is no sample library and no licence to track. A music file is the user's own,
 * and its licence is the user's responsibility.
 */
import type { Beat } from '@demopilot/contracts';
import { transitionSeconds } from './compose.js';
import { beatStartsMs } from './narration.js';

const quiet = ['-hide_banner', '-loglevel', 'error'] as const;

export interface TimedLine {
  readonly startMs: number;
  readonly durationMs: number;
  readonly text: string;
}

function stamp(ms: number, separator: ',' | '.'): string {
  const t = Math.max(0, Math.round(ms));
  const h = Math.floor(t / 3_600_000);
  const m = Math.floor((t % 3_600_000) / 60_000);
  const s = Math.floor((t % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${pad(t % 1000, 3)}`;
}

/** Subtitle cues never carry markup: a "-->" or tag in project text is neutralised. */
function cueText(text: string): string {
  return text.replace(/-->/g, '→').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
}

/** SubRip subtitles (.srt), one cue per spoken line. */
export function toSrt(lines: readonly TimedLine[]): string {
  return lines
    .filter((l) => cueText(l.text))
    .map(
      (l, i) =>
        `${i + 1}\n${stamp(l.startMs, ',')} --> ${stamp(l.startMs + l.durationMs, ',')}\n${cueText(l.text)}\n`,
    )
    .join('\n');
}

/** WebVTT subtitles (.vtt), one cue per spoken line. */
export function toVtt(lines: readonly TimedLine[]): string {
  const cues = lines
    .filter((l) => cueText(l.text))
    .map(
      (l) =>
        `${stamp(l.startMs, '.')} --> ${stamp(l.startMs + l.durationMs, '.')}\n${cueText(l.text)}\n`,
    );
  return ['WEBVTT', '', ...cues].join('\n');
}

/** Midpoints (ms in the final video) of every transition, where a whoosh peaks. */
export function transitionMidpointsMs(beats: readonly Beat[]): number[] {
  const starts = beatStartsMs(beats);
  return beats.flatMap((_b, i) => {
    const td = transitionSeconds(beats, i);
    return td > 0 ? [Math.round((starts[i] ?? 0) + (td * 1000) / 2)] : [];
  });
}

/**
 * A calm two-chord pad (A minor 7 ↔ F major 7), cross-faded every 4 s, low-passed, with
 * a short echo for space. Fades in and out with the video.
 */
export function generatedMusicArgs(totalMs: number, output: string): string[] {
  const D = (totalMs / 1000).toFixed(3);
  const a = [110, 164.81, 261.63, 392];
  const f = [87.31, 130.81, 220, 329.63];
  const inputs = [...a, ...f].flatMap((hz) => [
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${hz}:sample_rate=48000:duration=${D}`,
  ]);
  const chord = (from: number, name: string, gain: string) =>
    `${[0, 1, 2, 3].map((k) => `[${from + k}:a]`).join('')}amix=inputs=4:normalize=0,volume='${gain}':eval=frame[${name}]`;
  const graph = [
    chord(0, 'ca', '0.5+0.5*cos(2*PI*t/8)'),
    chord(4, 'cf', '0.5-0.5*cos(2*PI*t/8)'),
    `[ca][cf]amix=inputs=2:normalize=0,lowpass=f=900,tremolo=f=0.2:d=0.15,aecho=0.8:0.6:90|160:0.25|0.15,afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, totalMs / 1000 - 2).toFixed(3)}:d=2,atrim=0:${D}[m]`,
  ];
  return [
    ...quiet,
    ...inputs,
    '-filter_complex',
    graph.join(';'),
    '-map',
    '[m]',
    '-ac',
    '2',
    '-ar',
    '48000',
    '-c:a',
    'pcm_s16le',
    '-y',
    output,
  ];
}

/** The user's own track, looped or cut to the video, with fades. */
export function fileMusicArgs(file: string, totalMs: number, output: string): string[] {
  const D = (totalMs / 1000).toFixed(3);
  return [
    ...quiet,
    '-stream_loop',
    '-1',
    '-i',
    file,
    '-t',
    D,
    '-af',
    `afade=t=in:d=1,afade=t=out:st=${Math.max(0, totalMs / 1000 - 2).toFixed(3)}:d=2,aresample=48000`,
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    '-y',
    output,
  ];
}

const WHOOSH_MS = 600;

/** Soft whooshes (filtered pink noise swelling to the midpoint) on every transition. */
export function whooshArgs(
  midpointsMs: readonly number[],
  totalMs: number,
  output: string,
): string[] {
  const D = (totalMs / 1000).toFixed(3);
  const half = WHOOSH_MS / 2000;
  const graph = midpointsMs.map((mid, k) => {
    const start = Math.max(0, mid - WHOOSH_MS / 2);
    return `anoisesrc=color=pink:amplitude=0.25:duration=${WHOOSH_MS / 1000}:sample_rate=48000:seed=${k + 1},highpass=f=350,lowpass=f=3500,afade=t=in:d=${half}:curve=exp,afade=t=out:st=${half}:d=${half}:curve=exp,adelay=${start}:all=1[w${k}]`;
  });
  graph.push(
    `${midpointsMs.map((_m, k) => `[w${k}]`).join('')}amix=inputs=${midpointsMs.length}:normalize=0,apad,atrim=0:${D}[s]`,
  );
  return [
    ...quiet,
    '-filter_complex',
    graph.join(';'),
    '-map',
    '[s]',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    '-y',
    output,
  ];
}

/**
 * Final mix: the voice on top, music ducked under it (sidechain compression), whooshes
 * as they are. Inputs are already levelled; the result is normalised afterwards.
 */
export function finalMixArgs(
  stems: { readonly voice?: string; readonly music?: string; readonly sfx?: string },
  totalMs: number,
  output: string,
): string[] {
  const inputs: string[] = [];
  const graph: string[] = [];
  const mixIn: string[] = [];
  let n = 0;
  const add = (path: string): number => {
    inputs.push('-i', path);
    return n++;
  };
  const voice = stems.voice !== undefined ? add(stems.voice) : undefined;
  const music = stems.music !== undefined ? add(stems.music) : undefined;
  const sfx = stems.sfx !== undefined ? add(stems.sfx) : undefined;
  if (voice !== undefined) {
    graph.push(`[${voice}:a]aformat=channel_layouts=stereo,asplit=2[v][key]`);
    mixIn.push('[v]');
  }
  if (music !== undefined) {
    graph.push(
      voice !== undefined
        ? `[${music}:a][key]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[m]`
        : `[${music}:a]anull[m]`,
    );
    mixIn.push('[m]');
  } else if (voice !== undefined) {
    graph.push('[key]anullsink');
  }
  if (sfx !== undefined) mixIn.push(`[${sfx}:a]`);
  graph.push(
    `${mixIn.join('')}amix=inputs=${mixIn.length}:normalize=0:dropout_transition=0,apad,atrim=0:${(totalMs / 1000).toFixed(3)}[out]`,
  );
  return [
    ...quiet,
    ...inputs,
    '-filter_complex',
    graph.join(';'),
    '-map',
    '[out]',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    '-y',
    output,
  ];
}
