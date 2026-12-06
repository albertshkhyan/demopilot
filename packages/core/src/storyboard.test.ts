import { describe, expect, it } from 'vitest';
import type { CaptureTimeline, FeatureReport, Storyboard } from '@demopilot/contracts';
import {
  EDITORIAL,
  buildStoryboard,
  clipDurationMs,
  hookLine,
  narrationFor,
  reviewStoryboard,
  siteNameFrom,
  spoken,
} from './storyboard.js';

const timeline = (
  video: string | null,
  segments: CaptureTimeline['segments'],
): CaptureTimeline => ({
  schemaVersion: 1,
  video,
  viewport: { width: 1280, height: 720 },
  segments,
});
const seg = (
  kind: 'route' | 'flow',
  label: string,
  startMs: number,
  endMs: number,
  title = '',
): CaptureTimeline['segments'][number] => ({
  kind,
  label,
  route: kind === 'route' ? label : '/app',
  title,
  startMs,
  endMs,
  screenshots: [`screenshots/${label.replace(/\W/g, '') || 'home'}.png`],
});
const input = (t: CaptureTimeline, features?: FeatureReport) => ({
  runId: 'run-1',
  timeline: t,
  toolVersion: 'test',
  now: () => new Date('2026-01-01T00:00:00Z'),
  ...(features ? { features } : {}),
});

describe('buildStoryboard', () => {
  it('builds hook → setup → rehook → reveal/payoff → loop with earned transitions only', () => {
    const board = buildStoryboard(
      input(
        timeline('recordings/session.webm', [
          seg('route', '/', 500, 3500, 'Shop — Fresh bread daily'),
          seg('route', '/menu', 4000, 7000, 'Menu'),
          seg('flow', 'add-to-cart', 7500, 12_000),
          seg('flow', 'checkout', 12_500, 50_000),
        ]),
      ),
    );
    expect(board.beats.map((b) => [b.purpose, b.transitionIn, b.caption])).toEqual([
      ['HOOK', 'cut', ''],
      ['SETUP', 'cut', 'Fresh bread daily'],
      ['REHOOK', 'cut', 'Menu'],
      ['REVEAL', 'fade', 'Add to cart'],
      ['PAYOFF', 'fade', 'Checkout'],
      ['LOOP', 'fade', ''],
    ]);
    // Long flows are sped up to at most 2.5x and keep their end, where results appear.
    const payoff = board.beats[4];
    expect(payoff?.visual).toEqual({ type: 'clip', startMs: 30_000, endMs: 50_000, speed: 2.5 });
    expect(payoff?.durationMs).toBe(EDITORIAL.maxFlowMs);
    // A span that needs a fractional speed still satisfies the clip-duration rule.
    const odd = buildStoryboard(input(timeline('v.webm', [seg('flow', 'x', 0, 27_500)])));
    expect(reviewStoryboard(odd).filter((i) => i.severity === 'error')).toEqual([]);
    for (const b of board.beats) {
      if (b.visual.type === 'clip') expect(b.durationMs).toBe(clipDurationMs(b.visual));
    }
    expect(reviewStoryboard(board)).toEqual([]);
  });

  it('uses stills for short spans or runs without video, and AI features for captions', () => {
    const features = {
      audience: 'Teams',
      features: [
        {
          name: 'Live team board',
          summary: '',
          userValue: 'See blockers at a glance.',
          evidence: [],
          suggestedRoutes: ['/board?tab=1'],
          confidence: 'high',
        },
      ],
    } as unknown as FeatureReport;
    const short = buildStoryboard(
      input(timeline('v.webm', [seg('route', '/board', 0, 900)]), features),
    );
    expect(short.promise).toBe('See blockers at a glance.');
    expect(short.beats[1]).toMatchObject({
      caption: 'Live team board',
      purpose: 'PAYOFF',
      visual: { type: 'still', path: 'screenshots/board.png' },
      durationMs: EDITORIAL.stillMs,
    });
    const novideo = buildStoryboard(input(timeline(null, [seg('route', '/', 0, 9000)])));
    expect(novideo.beats[1]?.visual.type).toBe('still');
    expect(novideo.title).toBe('This project');
  });
});

describe('site names in page titles', () => {
  it('names the video after the site, uses the home tagline, and strips the site from captions', () => {
    const board = buildStoryboard(
      input(
        timeline('v.webm', [
          seg('route', '/', 0, 3000, 'Science quizzes with real answers · Curio Challenge'),
          seg('route', '/daily', 3000, 6000, 'Daily challenge · Curio Challenge'),
          seg('route', '/about', 6000, 9000, 'About | Curio Challenge'),
        ]),
      ),
    );
    expect(board.title).toBe('Curio Challenge');
    expect(board.promise).toBe('Science quizzes with real answers');
    expect(board.beats.map((b) => b.caption).filter(Boolean)).toEqual([
      'Science quizzes with real answers',
      'Daily challenge',
      'About',
    ]);
  });

  it('needs at least two titles to agree', () => {
    expect(siteNameFrom(['Home — Acme', 'Pricing — Acme', 'Blog'])).toBe('Acme');
    expect(siteNameFrom(['Acme | Home', 'Acme | Docs'])).toBe('Acme');
    expect(siteNameFrom(['Shop — Fresh bread daily', 'Menu'])).toBeUndefined();
  });
});

describe('reviewStoryboard', () => {
  const base = (): Storyboard =>
    buildStoryboard(
      input(timeline('v.webm', [seg('route', '/', 0, 5000), seg('flow', 'go', 5000, 15_000)])),
    );

  it('flags rule violations', () => {
    const board = base();
    const [hook, setup, payoff, loop] = board.beats;
    if (!hook || !setup || !payoff || !loop) throw new Error('unexpected storyboard');
    const broken: Storyboard = {
      ...board,
      beats: [
        { ...setup, transitionIn: 'zoomin' },
        { ...hook, durationMs: 9000 },
        { ...payoff, durationMs: payoff.durationMs + 400, caption: 'x'.repeat(70) },
        { ...loop, purpose: 'SETUP' },
      ],
    };
    const rules = reviewStoryboard(broken).map((i) => `${i.severity}:${i.rule}`);
    expect(rules).toEqual(
      expect.arrayContaining([
        'error:hook-first',
        'error:transition-earned',
        'warning:visual-change',
        'error:clip-duration',
        'warning:caption-length',
        'warning:loop-last',
      ]),
    );
  });

  it('warns about pacing: long gaps, too many transitions, length', () => {
    const board = base();
    const setup = board.beats[1];
    if (!setup || setup.visual.type !== 'clip') throw new Error('unexpected storyboard');
    const slow: Storyboard = {
      ...board,
      beats: [
        board.beats[0]!,
        ...Array.from({ length: 4 }, (_, i) => ({
          ...setup,
          id: `s${i}`,
          purpose: 'SETUP' as const,
        })),
        ...Array.from({ length: 4 }, (_, i) => ({ ...board.beats.at(-1)!, id: `l${i}` })),
      ],
    };
    const rules = reviewStoryboard(slow).map((i) => i.rule);
    expect(rules).toContain('rehook-gap');
    expect(rules).toContain('max-transitions');
  });

  it('writes a spoken line per beat: short promises on the hook, captions, and a sign-off', () => {
    const board = buildStoryboard(
      input(
        timeline('recordings/session.webm', [
          seg('route', '/', 500, 3500, 'Shop — Fresh bread daily'),
          seg('flow', 'add-to-cart', 4000, 9000),
        ]),
      ),
    );
    expect(board.beats.map((b) => b.narration)).toEqual([
      'Fresh bread daily.',
      '', // same as the hook, and there is no name to introduce instead
      'And finally: Add to cart.',
      '', // no project name to sign off with
    ]);
    const line = (purpose: Parameters<typeof narrationFor>[0]['purpose'], rehook = 0) =>
      narrationFor({ purpose, caption: 'Leaderboard', rehook });
    expect([
      line('SETUP'),
      line('REHOOK', 0),
      line('REHOOK', 1),
      line('REVEAL'),
      line('PAYOFF'),
    ]).toEqual([
      'Leaderboard.',
      'Next: Leaderboard.',
      'Then: Leaderboard.',
      'Watch: Leaderboard.',
      'And finally: Leaderboard.',
    ]);
    expect(
      narrationFor({
        purpose: 'REHOOK',
        caption: 'Daily',
        rehook: 0,
        feature: { name: 'Daily challenge', userValue: 'Five new questions every day' },
      }),
    ).toBe('Daily challenge: Five new questions every day.');
    // Titled site: a repeated tagline becomes an introduction instead of silence.
    const titled = buildStoryboard(
      input(
        timeline('recordings/session.webm', [
          seg('route', '/', 500, 3500, 'Fresh bread · Shop'),
          seg('route', '/menu', 4000, 7000, 'Menu · Shop'),
        ]),
      ),
    );
    expect(titled.beats.map((b) => b.narration)).toEqual([
      'Fresh bread.',
      "Here's Shop.",
      'And finally: Menu.', // no flows: the last page is the payoff
      "That's Shop.",
    ]);
    expect(hookLine('Acme', 'Ship it.')).toBe('Ship it.');
    expect(hookLine('Acme', 'one two three four five six seven eight nine ten eleven')).toBe(
      'Acme.',
    );
    expect(spoken('  Hello   world ')).toBe('Hello world.');
    expect(spoken('Really?')).toBe('Really?');
  });

  it('uses the requested transition style, and warns when styles are mixed', () => {
    const tl = timeline('recordings/session.webm', [
      seg('route', '/', 500, 3500, 'Shop'),
      seg('flow', 'add-to-cart', 4000, 9000),
      seg('flow', 'checkout', 9500, 15_000),
    ]);
    const board = buildStoryboard({ ...input(tl), transition: 'zoom-warp' });
    expect(new Set(board.beats.map((b) => b.transitionIn))).toEqual(new Set(['cut', 'zoom-warp']));
    expect(reviewStoryboard(board)).toEqual([]);
    const mixed: Storyboard = {
      ...board,
      beats: board.beats.map((b) => (b.purpose === 'LOOP' ? { ...b, transitionIn: 'lens' } : b)),
    };
    expect(reviewStoryboard(mixed).map((i) => i.rule)).toEqual(['transition-style']);
  });
});
