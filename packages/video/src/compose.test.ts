import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CaptureTimelineSchema,
  QaReportSchema,
  NarrationScriptSchema,
  RunManifestSchema,
  type Beat,
  type CaptureTimeline,
} from '@demopilot/contracts';
import { RunTracker, writeJsonAtomic } from '@demopilot/core';
import { silentLogger } from '@demopilot/logger';
import {
  beatArgs,
  expectedDurationMs,
  joinArgs,
  resolveInRun,
  transitionFrames,
  transitionSeconds,
} from './compose.js';
import { composeRun, readStoryboard } from './compose-run.js';
import { getFfmpegStatus, measureLoudness, probe, runTool } from './ffmpeg.js';
import {
  NARRATION_TIMING,
  beatStartsMs,
  createVoiceEngine,
  detectVoiceEngines,
  fitNarration,
  mixArgs,
} from './narration.js';
import {
  finalMixArgs,
  generatedMusicArgs,
  toSrt,
  toVtt,
  transitionMidpointsMs,
  whooshArgs,
} from './soundtrack.js';
import { coverSize, fitSpec, formatSpec } from './layout.js';
import { OverlayRenderer, captionHtml, cardHtml, escapeHtml, frameHtml } from './overlays.js';
import {
  SHADERS,
  ShaderRenderer,
  XFADE_FALLBACK,
  ease,
  isShaderTransition,
  progressAt,
} from './shaders.js';

const card = (id: string, ms: number, transitionIn: Beat['transitionIn'] = 'cut'): Beat => ({
  id,
  purpose: id === 'hook' ? 'HOOK' : 'LOOP',
  durationMs: ms,
  caption: '',
  visual: { type: 'card', title: 'T', subtitle: 'S' },
  transitionIn,
});

describe('layout', () => {
  it('keeps vertical captions and content inside the short-form safe zone', () => {
    const v = formatSpec('vertical');
    expect(v.caption.y).toBeGreaterThanOrEqual(0.12 * v.height);
    expect(v.content.y + v.content.height).toBeLessThanOrEqual(0.72 * v.height);
    expect(v.caption.y + v.caption.height).toBeLessThanOrEqual(v.content.y);
    const l = formatSpec('landscape');
    expect(l.content.width / l.content.height).toBeCloseTo(16 / 9, 2);
  });

  it('covers the content box and leaves overflow for panning', () => {
    const v = formatSpec('vertical');
    expect(coverSize({ width: 1280, height: 720 }, v.content)).toEqual({
      width: 1500,
      height: 844,
    });
    expect(coverSize({ width: 1280, height: 720 }, formatSpec('landscape').content)).toEqual({
      width: 1792,
      height: 1008,
    });
  });
});

describe('overlays', () => {
  it('escapes project text instead of rendering it as markup', () => {
    const spec = formatSpec('landscape');
    const evil = '<img src=x onerror=alert(1)><script>fetch("//x")</script>';
    for (const html of [cardHtml(spec, evil, evil), captionHtml(spec, evil)]) {
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<img');
      expect(html).toContain('&#60;script&#62;');
    }
    expect(escapeHtml(`"'&`)).toBe('&#34;&#39;&#38;');
    expect(frameHtml(spec)).toContain('rx="28"');
  });
});

describe('filter graphs', () => {
  it('computes overlaps for earned transitions only', () => {
    const beats = [
      card('hook', 2000),
      card('a', 3000, 'fade'),
      card('b', 600, 'zoomin'),
      card('c', 1000),
    ];
    expect([0, 1, 2, 3].map((i) => transitionSeconds(beats, i))).toEqual([0, 0.4, 0.3, 0]);
    expect(expectedDurationMs(beats)).toBe(6600 - 700);
    const args = joinArgs(beats, ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4'], 'out.mp4');
    const graph = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graph).toContain('[s0][s1]xfade=transition=fade:duration=0.400:offset=1.600[j1]');
    expect(graph).toContain('[j1][s2]xfade=transition=zoomin:duration=0.300:offset=4.300[j2]');
    expect(graph).toContain('[j2][s3]concat=n=2:v=1:a=0,settb=1/30[j3]');
    expect(args.at(-1)).toBe('out.mp4');
  });

  it('rounds overlaps to whole frames', () => {
    const beats = [card('hook', 2000), card('a', 500, 'fade'), card('b', 2000, 'lens')];
    expect(transitionSeconds(beats, 1)).toBeCloseTo(7 / 30, 10); // 0.25 s → 7 frames
    expect(transitionFrames(beats, 1)).toBe(7);
    expect(transitionFrames(beats, 2)).toBe(7);
  });

  it('splices shader clips in place of the overlap and falls back to xfade without one', () => {
    const beats = [card('hook', 2000), card('a', 3000, 'zoom-warp'), card('b', 2000, 'lens')];
    const withClip = joinArgs(
      beats,
      ['0.mp4', '1.mp4', '2.mp4'],
      'o.mp4',
      new Map([[1, 't1.mp4']]),
    );
    const graph = withClip[withClip.indexOf('-filter_complex') + 1] ?? '';
    expect(withClip.filter((a) => a.endsWith('.mp4')).slice(0, 4)).toEqual([
      '0.mp4',
      '1.mp4',
      '2.mp4',
      't1.mp4',
    ]);
    expect(graph).toContain('[3:v]setpts=PTS-STARTPTS,fps=30');
    expect(graph).toContain('[s0]trim=end=1.600,setpts=PTS-STARTPTS[a1]');
    expect(graph).toContain('[s1]trim=start=0.400,setpts=PTS-STARTPTS[b1]');
    expect(graph).toContain('[a1][t1][b1]concat=n=3:v=1:a=0,settb=1/30[j1]');
    // No clip for beat 2: the lens look falls back to xfade circleopen at the same offset.
    expect(graph).toContain('[j1][s2]xfade=transition=circleopen:duration=0.400:offset=4.200[j2]');
    expect(expectedDurationMs(beats)).toBe(7000 - 800);
  });

  it('keeps captions out of transitions', () => {
    const beat: Beat = { ...card('x', 3000), purpose: 'REVEAL' };
    const args = beatArgs({
      beat,
      spec: formatSpec('landscape'),
      viewport: { width: 1280, height: 720 },
      card: 'c.png',
      caption: 'cap.png',
      captionWindow: { from: 0.4, to: 2.6 },
      output: 'o.mp4',
    });
    expect(args[args.indexOf('-filter_complex') + 1]).toContain(
      "overlay=0:0:shortest=1:enable='between(t,0.400,2.600)'[vc]",
    );
    const full = beatArgs({
      beat,
      spec: formatSpec('landscape'),
      viewport: { width: 1280, height: 720 },
      card: 'c.png',
      caption: 'cap.png',
      captionWindow: { from: 0, to: 3 },
      output: 'o.mp4',
    });
    expect(full[full.indexOf('-filter_complex') + 1]).not.toContain('enable=');
  });

  it('pans only when the content overflows its box', () => {
    const beat: Beat = {
      id: 'x',
      purpose: 'SETUP',
      durationMs: 2000,
      caption: '',
      visual: { type: 'clip', startMs: 1000, endMs: 3000, speed: 1 },
      transitionIn: 'cut',
    };
    const graph = (format: 'landscape' | 'vertical') => {
      const args = beatArgs({
        beat,
        spec: formatSpec(format),
        viewport: { width: 1280, height: 720 },
        source: 'v.webm',
        output: 'o.mp4',
      });
      expect(args.slice(args.indexOf('-ss'), args.indexOf('-ss') + 4)).toEqual([
        '-ss',
        '1.000',
        '-t',
        '2.000',
      ]);
      return args[args.indexOf('-filter_complex') + 1] ?? '';
    };
    expect(graph('vertical')).toContain("crop=1000:844:x='(iw-ow)*");
    expect(graph('landscape')).toContain('[s]null[c]');
  });

  it('fits phone recordings: a phone-shaped window in 16:9, a downward scroll in 9:16', () => {
    const phone = { width: 540, height: 1170 };
    const l = fitSpec(formatSpec('landscape'), phone);
    expect(l.content).toEqual({ x: 728, y: 36, width: 466, height: 1008 });
    expect(fitSpec(formatSpec('vertical'), phone)).toEqual(formatSpec('vertical'));
    expect(fitSpec(formatSpec('landscape'), { width: 1280, height: 720 })).toEqual(
      formatSpec('landscape'),
    );
    const beat: Beat = {
      id: 'x',
      purpose: 'SETUP',
      durationMs: 4000,
      caption: '',
      visual: { type: 'clip', startMs: 0, endMs: 4000, speed: 1 },
      transitionIn: 'cut',
    };
    const graph = (spec: ReturnType<typeof formatSpec>) => {
      const args = beatArgs({ beat, spec, viewport: phone, source: 'v.webm', output: 'o.mp4' });
      return args[args.indexOf('-filter_complex') + 1] ?? '';
    };
    const vertical = graph(formatSpec('vertical'));
    expect(vertical).toContain(
      "crop=1000:844:x='(iw-ow)/2':y='(ih-oh)*(0.5-0.5*cos(PI*min(max((t/4.000-0.15)/0.75,0),1)))'",
    );
    // Fitted: the whole phone screen shows (at most a 2 px rounding remainder is cropped).
    expect(graph(l)).toMatch(/scale=466:10(08|10),.*crop=466:1008|scale=466:1008.*\[s\]null\[c\]/);

    // A clip can hold on one part of the page instead of scrolling.
    const focused = (focus: 'top' | 'center' | 'bottom') => {
      const args = beatArgs({
        beat: { ...beat, visual: { type: 'clip', startMs: 0, endMs: 4000, speed: 1, focus } },
        spec: formatSpec('vertical'),
        viewport: phone,
        source: 'v.webm',
        output: 'o.mp4',
      });
      return args[args.indexOf('-filter_complex') + 1] ?? '';
    };
    expect(focused('top')).toContain("crop=1000:844:x='(iw-ow)/2':y='0'");
    expect(focused('center')).toContain("crop=1000:844:x='(iw-ow)/2':y='(ih-oh)/2'");
    expect(focused('bottom')).toContain("crop=1000:844:x='(iw-ow)/2':y='ih-oh'");
  });
});

describe('resolveInRun', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'demopilot-run-'));
    await mkdir(join(dir, 'run', 'screenshots'), { recursive: true });
    await writeFile(join(dir, 'run', 'screenshots', 'a.png'), 'x');
    await writeFile(join(dir, 'secret.txt'), 'x');
    await symlink(join(dir, 'secret.txt'), join(dir, 'run', 'screenshots', 'link.png'));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('accepts files inside the run and refuses escapes, links out and directories', async () => {
    await expect(resolveInRun(join(dir, 'run'), 'screenshots/a.png')).resolves.toMatch(/a\.png$/);
    for (const bad of ['../secret.txt', 'screenshots/link.png', 'screenshots', 'missing.png']) {
      await expect(resolveInRun(join(dir, 'run'), bad)).rejects.toMatchObject({
        code: 'COMPOSE_INVALID',
      });
    }
  });
});

const ffmpeg = await getFfmpegStatus();
if (process.env['DEMOPILOT_REQUIRE_FFMPEG'] === '1' && !ffmpeg.available) {
  throw new Error(
    `DEMOPILOT_REQUIRE_FFMPEG=1 but FFmpeg is unavailable: ${ffmpeg.missing.join(', ')}`,
  );
}

const voice = ffmpeg.available
  ? (await createVoiceEngine({ engine: 'auto' }).catch(() => undefined))?.id
  : undefined;
if (process.env['DEMOPILOT_REQUIRE_VOICE'] === '1' && !voice) {
  throw new Error(
    `DEMOPILOT_REQUIRE_VOICE=1 but no speech engine works: ${JSON.stringify(await detectVoiceEngines())}`,
  );
}

describe.skipIf(!ffmpeg.available || !OverlayRenderer.available())(
  'composeRun (requires FFmpeg and Chromium)',
  () => {
    let runDir = '';
    beforeAll(async () => {
      runDir = await mkdtemp(join(tmpdir(), 'demopilot-compose-'));
      await mkdir(join(runDir, 'recordings'));
      await mkdir(join(runDir, 'screenshots'));
      // A real (synthetic) recording and screenshot, made by ffmpeg itself.
      await runTool('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=25:duration=9',
        '-c:v',
        'libvpx',
        '-b:v',
        '1M',
        '-y',
        join(runDir, 'recordings', 'session.webm'),
      ]);
      await runTool('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720',
        '-frames:v',
        '1',
        '-y',
        join(runDir, 'screenshots', '01-home.png'),
      ]);
      const timeline: CaptureTimeline = CaptureTimelineSchema.parse({
        schemaVersion: 1,
        video: 'recordings/session.webm',
        viewport: { width: 1280, height: 720 },
        segments: [
          {
            kind: 'route',
            label: '/',
            route: '/',
            title: 'Home — Demo',
            startMs: 0,
            endMs: 900,
            screenshots: ['screenshots/01-home.png'],
          },
          {
            kind: 'flow',
            label: 'sign-up',
            route: '/',
            title: 'Demo',
            startMs: 1000,
            endMs: 8000,
            screenshots: [],
          },
        ],
      });
      await writeJsonAtomic(join(runDir, 'capture-timeline.json'), timeline);
      const tracker = new RunTracker(runDir, 'run-test', '~/demo', silentLogger);
      await tracker.finish('succeeded');
    });
    afterAll(() => rm(runDir, { recursive: true, force: true }));

    it('renders both formats, checks them, and records stages and artifacts', async () => {
      const result = await composeRun({
        runDir,
        formats: ['landscape', 'vertical'],
        narration: false,
        toolVersion: 'test',
        log: silentLogger,
      });
      expect(result.storyboard.beats.map((b) => [b.purpose, b.visual.type])).toEqual([
        ['HOOK', 'card'],
        ['SETUP', 'still'],
        ['PAYOFF', 'clip'],
        ['LOOP', 'card'],
      ]);
      expect(result.qa.passed).toBe(true);
      for (const [format, w, h] of [
        ['landscape', 1920, 1080],
        ['vertical', 1080, 1920],
      ] as const) {
        const info = await probe(join(runDir, 'video', `demo-${format}.mp4`));
        expect([info.width, info.height, info.audio]).toEqual([w, h, false]);
        expect(
          Math.abs(info.durationMs - expectedDurationMs(result.storyboard.beats)),
        ).toBeLessThan(250);
        expect((await stat(join(runDir, 'video', `contact-${format}.png`))).size).toBeGreaterThan(
          1000,
        );
      }
      const manifest = RunManifestSchema.parse(
        JSON.parse(await readFile(join(runDir, 'run-manifest.json'), 'utf8')),
      );
      expect(
        manifest.stages
          .filter((s) => ['storyboard', 'composition', 'quality-validation'].includes(s.id))
          .map((s) => s.status),
      ).toEqual(['succeeded', 'succeeded', 'succeeded']);
      expect(manifest.artifacts.map((a) => a.kind).sort()).toEqual([
        'composed-video',
        'composed-video',
        'contact-sheet',
        'contact-sheet',
        'qa-report',
        'storyboard',
      ]);
      QaReportSchema.parse(JSON.parse(await readFile(join(runDir, 'qa-report.json'), 'utf8')));
      await expect(stat(join(runDir, 'video', '.work-landscape'))).rejects.toThrow();
    }, 180_000);

    it('renders shader transitions with WebGL, or falls back to xfade with the same timing', async () => {
      for (const webgl of [true, false]) {
        const result = await composeRun({
          runDir,
          formats: ['landscape'],
          transition: 'zoom-warp',
          webgl,
          narration: false,
          toolVersion: 'test',
          log: silentLogger,
        });
        const video = result.videos[0];
        expect(video?.transitions).toMatchObject({ shader: 2, path: webgl ? 'webgl' : 'xfade' });
        expect(result.qa.videos[0]?.checks.find((c) => c.name === 'transitions')?.detail).toMatch(
          webgl ? /WebGL/ : /fallback \(zoom-warp → xfade zoomin\)/,
        );
        const info = await probe(join(runDir, 'video', 'demo-landscape.mp4'));
        expect(
          Math.abs(info.durationMs - expectedDurationMs(result.storyboard.beats)),
        ).toBeLessThan(250);
      }
    }, 180_000);

    it.skipIf(!voice)(
      'narrates: speaks each line, fits the beats, mixes to -14 LUFS',
      async () => {
        const result = await composeRun({
          runDir,
          formats: ['vertical'],
          music: 'generated',
          transitionSounds: true,
          toolVersion: 'test',
          log: silentLogger,
        });
        const script = NarrationScriptSchema.parse(
          JSON.parse(await readFile(join(runDir, 'narration.json'), 'utf8')),
        );
        expect(result.narration?.engine.id).toBe(voice);
        expect(script.lines.map((l) => l.beat)).toEqual(
          result.storyboard.beats.filter((b) => b.narration).map((b) => b.id),
        );
        // Lines never overlap and stay inside the video.
        const total = expectedDurationMs(result.storyboard.beats);
        script.lines.forEach((l, i) => {
          const next = script.lines[i + 1];
          if (next) expect(l.startMs + l.durationMs).toBeLessThanOrEqual(next.startMs);
          expect(l.startMs + l.durationMs).toBeLessThanOrEqual(total);
        });
        const info = await probe(join(runDir, 'video', 'demo-vertical.mp4'));
        expect(info.audio).toBe(true);
        expect(Math.abs(info.durationMs - total)).toBeLessThan(250);
        const loud = await measureLoudness(join(runDir, 'video', 'demo-vertical.mp4'));
        expect(Math.abs(loud.integrated + 14)).toBeLessThanOrEqual(1.5);
        expect(loud.truePeak).toBeLessThanOrEqual(-1);
        expect(result.qa.videos[0]?.checks.map((c) => [c.name, c.passed])).toContainEqual([
          'loudness',
          true,
        ]);
        const manifest = RunManifestSchema.parse(
          JSON.parse(await readFile(join(runDir, 'run-manifest.json'), 'utf8')),
        );
        expect(
          manifest.stages
            .filter((s) => ['script', 'voice-over'].includes(s.id))
            .map((s) => s.status),
        ).toEqual(['succeeded', 'succeeded']);
        expect(manifest.artifacts.map((a) => a.kind)).toEqual(
          expect.arrayContaining([
            'narration-audio',
            'narration-script',
            'soundtrack',
            'subtitles',
          ]),
        );
        expect(script).toMatchObject({
          music: 'generated',
          transitionSounds: result.storyboard.beats.filter((b) => b.transitionIn !== 'cut').length,
        });
        const srt = await readFile(join(runDir, 'video', 'demo.srt'), 'utf8');
        expect(srt.match(/ --> /g)).toHaveLength(script.lines.length);
        expect(await readFile(join(runDir, 'video', 'demo.vtt'), 'utf8')).toMatch(/^WEBVTT\n/);
      },
      300_000,
    );

    it('uses an edited storyboard, and refuses one that breaks the rules or leaves the run', async () => {
      const board = await readStoryboard(join(runDir, 'storyboard.json'));
      const edited = {
        ...board,
        beats: board.beats.map((b) =>
          b.purpose === 'SETUP' ? { ...b, caption: 'Edited caption' } : b,
        ),
      };
      const ok = await composeRun({
        runDir,
        formats: ['landscape'],
        storyboard: edited,
        narration: false,
        toolVersion: 'test',
        log: silentLogger,
      });
      expect(ok.storyboard.beats[1]?.caption).toBe('Edited caption');

      const broken = { ...board, beats: [...board.beats].reverse() };
      await expect(
        composeRun({
          runDir,
          formats: ['landscape'],
          storyboard: broken,
          toolVersion: 'test',
          log: silentLogger,
        }),
      ).rejects.toThrow(/hook/i);
      const escaping = {
        ...board,
        beats: board.beats.map((b) =>
          b.visual.type === 'still'
            ? { ...b, visual: { type: 'still' as const, path: 'run-manifest.json/../../x.png' } }
            : b,
        ),
      };
      await writeFile(join(runDir, 'bad.json'), JSON.stringify(escaping));
      await expect(readStoryboard(join(runDir, 'bad.json'))).rejects.toMatchObject({
        code: 'COMPOSE_INVALID',
      });
    }, 180_000);
  },
);

describe('shaders', () => {
  it('has a source and an xfade fallback for every shader transition', () => {
    for (const name of Object.keys(SHADERS) as (keyof typeof SHADERS)[]) {
      expect(isShaderTransition(name)).toBe(true);
      expect(SHADERS[name]).toContain('gl_FragColor');
      expect(isShaderTransition(XFADE_FALLBACK[name])).toBe(false);
    }
    expect(isShaderTransition('fade')).toBe(false);
  });

  it('eases in and out and keeps progress strictly inside 0..1', () => {
    expect([ease(0), ease(0.5), ease(1)]).toEqual([0, 0.5, 1]);
    expect(ease(0.25)).toBeLessThan(0.25);
    const p = Array.from({ length: 12 }, (_v, i) => progressAt(i, 12));
    expect(p[0]).toBeGreaterThan(0);
    expect(p.at(-1)).toBeLessThan(1);
    expect(p).toEqual([...p].sort((a, b) => a - b));
  });
});

describe.skipIf(!ffmpeg.available || !OverlayRenderer.available())(
  'ShaderRenderer (requires FFmpeg and Chromium)',
  () => {
    it('renders frames with WebGL that move from the outgoing to the incoming shot', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'demopilot-shader-'));
      const renderer = new ShaderRenderer();
      try {
        expect(await renderer.available()).toBe(true);
        const solid = async (color: string, name: string) => {
          const path = join(dir, name);
          await runTool('ffmpeg', [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            `color=c=${color}:s=320x180`,
            '-frames:v',
            '1',
            '-y',
            path,
          ]);
          return path;
        };
        const from = await solid('red', 'from.png');
        const to = await solid('blue', 'to.png');
        // Luma of a corner pixel: red ≈ 76, blue ≈ 29.
        const luma = async (path: string) =>
          (
            await runTool('ffmpeg', [
              '-hide_banner',
              '-loglevel',
              'error',
              '-i',
              path,
              '-vf',
              'crop=1:1:2:2,format=gray',
              '-f',
              'rawvideo',
              '-',
            ])
          ).charCodeAt(0);
        for (const transition of ['noise-dissolve', 'zoom-warp', 'lens'] as const) {
          const out = (p: number) => join(dir, `${transition}-${p}.png`);
          for (const progress of [0.02, 0.98]) {
            await renderer.renderFrame({
              transition,
              from,
              to,
              progress,
              width: 320,
              height: 180,
              output: out(progress),
            });
          }
          expect(Math.abs((await luma(out(0.02))) - 76)).toBeLessThan(12);
          expect(Math.abs((await luma(out(0.98))) - 29)).toBeLessThan(12);
        }
      } finally {
        await renderer.close();
        await rm(dir, { recursive: true, force: true });
      }
    }, 120_000);
  },
);

describe('narration timing', () => {
  const still = (id: string, ms: number, transitionIn: Beat['transitionIn'] = 'cut'): Beat => ({
    id,
    purpose: 'REHOOK',
    durationMs: ms,
    caption: '',
    visual: { type: 'still', path: 'screenshots/a.png' },
    transitionIn,
  });
  const clipBeat = (id: string, span: number, speed: number): Beat => ({
    id,
    purpose: 'REVEAL',
    durationMs: Math.round(span / speed),
    caption: '',
    visual: { type: 'clip', startMs: 0, endMs: span, speed },
    transitionIn: 'cut',
  });
  const T = NARRATION_TIMING;

  it('lengthens cards and stills so the line fits with a lead and a breath', () => {
    const beats = [card('hook', 2500), still('a', 2500, 'fade'), card('loop', 2000)];
    const fit = fitNarration(beats, new Map([[1, 3000]]));
    expect(fit.beats[1]?.durationMs).toBe(T.transitionMs + T.leadMs + 3000 + T.gapMs);
    expect(fit.beats[0]?.durationMs).toBe(2500); // no line: untouched
    expect(fit.placements).toEqual([
      { index: 1, startMs: 2500 - 400 + 400 + T.leadMs, durationMs: 3000, tempo: 1 },
    ]);
    expect(fit.warnings).toEqual([]);
  });

  it('slows recordings no further than 0.75x, then speeds the line up, then warns', () => {
    const slowed = fitNarration([clipBeat('c', 3000, 1.5)], new Map([[0, 2000]]));
    const v = slowed.beats[0]?.visual;
    expect(v?.type === 'clip' && v.speed).toBe(1.2); // 3000 / 2500 ms needed
    expect(slowed.beats[0]?.durationMs).toBe(2500);
    expect(slowed.placements[0]?.tempo).toBe(1);

    const tight = fitNarration([clipBeat('c', 1500, 1)], new Map([[0, 1700]]));
    expect(tight.beats[0]?.durationMs).toBe(2000); // 0.75x floor
    expect(tight.placements[0]?.tempo).toBeCloseTo(1700 / (2000 - T.leadMs - T.gapMs), 2);
    expect(tight.warnings).toEqual([]);

    const over = fitNarration([clipBeat('c', 1500, 1)], new Map([[0, 4000]]));
    expect(over.placements[0]?.tempo).toBe(T.maxTempo);
    expect(over.warnings[0]).toMatch(/Narration on c runs \d+ ms past its beat/);
  });

  it('places lines on the final timeline, after transitions, without overlap', () => {
    const beats = [card('hook', 3000), still('a', 3000, 'zoom-warp'), still('b', 3000)];
    expect(beatStartsMs(beats)).toEqual([0, 2600, 5600]);
    const fit = fitNarration(
      beats,
      new Map([
        [0, 2000],
        [1, 1000],
        [2, 1000],
      ]),
    );
    expect(fit.placements.map((p) => p.startMs)).toEqual([150, 2600 + 400 + 150, 5600 + 150]);
  });

  it('mixes lines at their start with tempo changes, padded to the video length', () => {
    const args = mixArgs(
      [
        { path: 'a.wav', placement: { index: 0, startMs: 150, durationMs: 900, tempo: 1 } },
        { path: 'b.wav', placement: { index: 2, startMs: 4000, durationMs: 800, tempo: 1.1 } },
      ],
      9000,
      'mix.wav',
    );
    const graph = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graph).toContain('[0:a]aresample=48000,adelay=150:all=1[l0]');
    expect(graph).toContain('[1:a]aresample=48000,atempo=1.1,adelay=4000:all=1[l1]');
    expect(graph).toContain(
      '[l0][l1]amix=inputs=2:normalize=0:dropout_transition=0,apad,atrim=0:9.000[mix]',
    );
  });

  it('refuses unknown engines and odd voice names', async () => {
    await expect(
      createVoiceEngine({ engine: 'espeak-ng', env: { PATH: '/nonexistent' } }),
    ).rejects.toMatchObject({ code: 'NARRATION_UNAVAILABLE' });
    expect(
      await createVoiceEngine({
        engine: 'auto',
        env: { PATH: '/nonexistent', DEMOPILOT_KOKORO_DIR: '/nonexistent' },
      }),
    ).toBeUndefined();
  });
});

describe('soundtrack', () => {
  const lines = [
    { startMs: 150, durationMs: 1850, text: 'Science quizzes <b>with</b> --> real answers.' },
    { startMs: 62_005, durationMs: 1000, text: 'Next: Leaderboard.' },
    { startMs: 70_000, durationMs: 500, text: '   ' },
  ];

  it('writes SRT and VTT cues without markup', () => {
    expect(toSrt(lines)).toBe(
      '1\n00:00:00,150 --> 00:00:02,000\nScience quizzes bwith/b → real answers.\n\n' +
        '2\n00:01:02,005 --> 00:01:03,005\nNext: Leaderboard.\n',
    );
    expect(toVtt(lines).split('\n').slice(0, 4)).toEqual([
      'WEBVTT',
      '',
      '00:00:00.150 --> 00:00:02.000',
      'Science quizzes bwith/b → real answers.',
    ]);
  });

  it('puts a whoosh at the middle of every transition', () => {
    const beats = [
      card('hook', 3000),
      card('a', 3000, 'zoom-warp'),
      card('b', 3000),
      card('c', 3000, 'fade'),
    ];
    expect(transitionMidpointsMs(beats)).toEqual([2600 + 200, 8600 - 400 + 200]);
    const args = whooshArgs([2800], 9000, 's.wav');
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('adelay=2500:all=1[w0]');
  });

  it('ducks the music under the voice and mixes whatever stems exist', () => {
    const graph = (a: string[]) => a[a.indexOf('-filter_complex') + 1] ?? '';
    const all = graph(
      finalMixArgs({ voice: 'v.wav', music: 'm.wav', sfx: 's.wav' }, 9000, 'o.wav'),
    );
    expect(all).toContain('[1:a][key]sidechaincompress=');
    expect(all).toContain('[v][m][2:a]amix=inputs=3:normalize=0');
    const musicOnly = graph(finalMixArgs({ music: 'm.wav' }, 9000, 'o.wav'));
    expect(musicOnly).not.toContain('sidechaincompress');
    expect(musicOnly).toContain('[m]amix=inputs=1');
    const voiceOnly = graph(finalMixArgs({ voice: 'v.wav' }, 9000, 'o.wav'));
    expect(voiceOnly).toContain('[key]anullsink');
    expect(generatedMusicArgs(9000, 'm.wav').filter((a) => a.startsWith('sine='))).toHaveLength(8);
  });
});
