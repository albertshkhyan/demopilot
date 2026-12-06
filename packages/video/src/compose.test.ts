import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CaptureTimelineSchema,
  QaReportSchema,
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
  transitionSeconds,
} from './compose.js';
import { composeRun, readStoryboard } from './compose-run.js';
import { getFfmpegStatus, probe, runTool } from './ffmpeg.js';
import { coverSize, formatSpec } from './layout.js';
import { OverlayRenderer, captionHtml, cardHtml, escapeHtml, frameHtml } from './overlays.js';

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
