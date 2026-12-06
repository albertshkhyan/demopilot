import {
  SCHEMA_VERSION,
  StoryboardSchema,
  type Beat,
  type BeatPurpose,
  type CaptureTimeline,
  type FeatureReport,
  type ProjectAnalysis,
  type Storyboard,
  type StoryboardIssue,
  type TimelineSegment,
  type Transition,
} from '@demopilot/contracts';

/*
 * Editorial rules for demo videos. They come from the Curio Thread Studio short-video
 * playbook (contributed under Apache-2.0) and are working heuristics, not platform facts:
 * - frame 0 states the hook; the promise is clear within ~2 s
 * - every beat has a purpose (HOOK, SETUP, REHOOK, REVEAL, PAYOFF, LOOP) or it is cut
 * - a new question or twist roughly every 5–8 s, a visual change every 2–3 s
 * - hard cuts by default; transitions are earned on reveals, at most three per video,
 *   in one style per video
 * - the payoff lands in the last third, never in the final half-second
 * - the last beat loops back to the first
 */
export const EDITORIAL = {
  hookMs: 2500,
  maxHookMs: 3000,
  endCardMs: 2200,
  stillMs: 2500,
  maxStillMs: 3500,
  maxRouteMs: 5000,
  maxFlowMs: 8000,
  maxSpeed: 2.5,
  minClipMs: 2000,
  maxTransitions: 3,
  /** Longest promise that is spoken on the hook (~3 s at a natural pace). */
  maxHookWords: 10,
  /** Longest feature value spoken over its beat. */
  maxFeatureLineWords: 16,
  maxBeatGapMs: 8000,
  minTotalMs: 10_000,
  maxTotalMs: 90_000,
  maxCaptionChars: 60,
} as const;

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const UNNAMED = 'This project';

function displayName(analysis: ProjectAnalysis | undefined): string {
  const bare = (analysis?.project.name ?? '')
    .replace(/^@[^/]+\//, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return bare ? bare.replace(/\b\w/g, (c) => c.toUpperCase()) : UNNAMED;
}

const pathOf = (route: string): string => route.split(/[?#]/)[0] ?? route;

function featureFor(segment: TimelineSegment, features: FeatureReport | undefined) {
  return features?.features.find((f) =>
    f.suggestedRoutes.some((r) => pathOf(r) === pathOf(segment.route)),
  );
}

const TITLE_SEPARATOR = /\s+[·|—–-]\s+/;

/** The site name many pages put in their <title> ("Leaderboard · Acme"), if one is shared. */
export function siteNameFrom(titles: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const title of titles) {
    const parts = title
      .split(TITLE_SEPARATOR)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length < 2) continue;
    for (const edge of new Set([parts[0], parts.at(-1)])) {
      if (edge) counts.set(edge, (counts.get(edge) ?? 0) + 1);
    }
  }
  const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return best && best[1] >= 2 ? best[0] : undefined;
}

/** A page title without the site name; the longest remaining part when there are several. */
function pageLabel(title: string, site: string | undefined): string {
  const parts = title
    .split(TITLE_SEPARATOR)
    .map((p) => p.trim())
    .filter((p) => p && p !== site);
  return parts.sort((a, b) => b.length - a.length)[0] ?? '';
}

function captionFor(
  segment: TimelineSegment,
  features: FeatureReport | undefined,
  site: string | undefined,
): string {
  const feature = featureFor(segment, features);
  if (feature) return clip(feature.name, EDITORIAL.maxCaptionChars);
  if (segment.kind === 'flow') {
    const words = segment.label.replace(/[-_]+/g, ' ').trim();
    return clip(words.charAt(0).toUpperCase() + words.slice(1), EDITORIAL.maxCaptionChars);
  }
  return clip(pageLabel(segment.title, site) || segment.route, EDITORIAL.maxCaptionChars);
}

/** A caption or title as a spoken sentence. */
export function spoken(text: string): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (!t) return '';
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

/**
 * The spoken hook. The promise must land within ~3 s, about 10 words; a longer one stays
 * on the card and only the name is spoken.
 */
export function hookLine(name: string, promise: string): string {
  const n = words(promise);
  return clip(spoken(n > 0 && n <= EDITORIAL.maxHookWords ? promise : name), 300);
}

const words = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;
const same = (a: string, b: string): boolean =>
  a
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim() ===
  b
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * The spoken line for a page or flow beat. It is deterministic and short, and it guides the viewer:
 * - a feature with a short user value says what it is for;
 * - the first page speaks its tagline;
 * - later pages are signposted ("Next: …", "Then: …");
 * - flows are announced ("Watch: …") and the payoff is flagged ("And finally: …").
 */
export function narrationFor(options: {
  readonly purpose: BeatPurpose;
  readonly caption: string;
  readonly feature?: { readonly name: string; readonly userValue: string };
  /** How many REHOOK beats came before this one. */
  readonly rehook: number;
}): string {
  const { purpose, caption, feature } = options;
  if (feature && feature.userValue && words(feature.userValue) <= EDITORIAL.maxFeatureLineWords) {
    return clip(spoken(`${feature.name}: ${feature.userValue}`), 300);
  }
  if (!caption) return '';
  const lead =
    purpose === 'REHOOK'
      ? (['Next:', 'Then:'] as const)[options.rehook % 2]
      : purpose === 'REVEAL'
        ? 'Watch:'
        : purpose === 'PAYOFF'
          ? 'And finally:'
          : '';
  return clip(spoken(lead ? `${lead} ${caption}` : caption), 300);
}

export interface StoryboardInput {
  readonly runId: string;
  readonly timeline: CaptureTimeline;
  readonly analysis?: ProjectAnalysis;
  readonly features?: FeatureReport;
  /** Style of the earned transitions (reveals, payoff, end card). Default: fade. */
  readonly transition?: Transition;
  readonly toolVersion: string;
  readonly now?: () => Date;
}

/** Build a beat map from a capture. Deterministic: no AI involved. */
export function buildStoryboard(input: StoryboardInput): Storyboard {
  const site = siteNameFrom(input.timeline.segments.map((seg) => seg.title));
  // A site name from the pages beats a package name like "@acme/web".
  const name = site ? clip(site, 80) : displayName(input.analysis);
  const lead = input.features?.features[0];
  const home = input.timeline.segments.find((seg) => seg.kind === 'route');
  const tagline = home ? pageLabel(home.title, site) : '';
  const promise = clip(
    lead?.userValue ||
      input.features?.audience ||
      input.analysis?.project.description ||
      (tagline && tagline !== name ? tagline : '') ||
      `A quick tour of ${name}.`,
    160,
  );

  const segments = input.timeline.segments.slice(0, 36);
  const lastFlow = segments.map((s) => s.kind).lastIndexOf('flow');
  const payoffIndex = lastFlow >= 0 ? lastFlow : segments.length - 1;
  let transitions = 0;
  let rehooks = 0;
  const style: Transition = input.transition ?? 'fade';

  const beats: Beat[] = [
    {
      id: 'hook',
      purpose: 'HOOK',
      durationMs: EDITORIAL.hookMs,
      caption: '',
      visual: { type: 'card', title: clip(name, 80), subtitle: promise },
      transitionIn: 'cut',
      narration: hookLine(name, promise),
    },
  ];

  segments.forEach((segment, i) => {
    const purpose: BeatPurpose =
      i === payoffIndex
        ? 'PAYOFF'
        : segment.kind === 'flow'
          ? 'REVEAL'
          : i === 0
            ? 'SETUP'
            : 'REHOOK';
    const earned =
      (purpose === 'REVEAL' || purpose === 'PAYOFF') && transitions < EDITORIAL.maxTransitions - 1;
    if (earned) transitions++;
    const caption = captionFor(segment, input.features, site);
    const feature = featureFor(segment, input.features);
    const base = {
      id: `${segment.kind}-${i + 1}`,
      purpose,
      caption,
      transitionIn: earned ? style : ('cut' as const),
      narration: narrationFor({
        purpose,
        caption,
        rehook: rehooks,
        ...(feature ? { feature: { name: feature.name, userValue: feature.userValue } } : {}),
      }),
    };
    if (purpose === 'REHOOK') rehooks++;
    const length = segment.endMs - segment.startMs;
    if (input.timeline.video && length >= EDITORIAL.minClipMs) {
      const cap = segment.kind === 'flow' ? EDITORIAL.maxFlowMs : EDITORIAL.maxRouteMs;
      // Round the speed first: durationMs must equal (end - start) / speed exactly.
      const speed = Math.round(Math.min(EDITORIAL.maxSpeed, Math.max(1, length / cap)) * 100) / 100;
      // Beyond the speed limit, keep the end of the span: that is where results appear.
      const kept = Math.min(length, Math.round(cap * speed));
      const startMs = segment.endMs - kept;
      beats.push({
        ...base,
        durationMs: Math.round(kept / speed),
        visual: {
          type: 'clip',
          startMs,
          endMs: segment.endMs,
          speed: Math.round(speed * 100) / 100,
        },
      });
    } else {
      const shots = segment.screenshots.length ? segment.screenshots : [];
      shots.slice(0, 3).forEach((path, k) => {
        beats.push({
          ...base,
          id: shots.length > 1 ? `${base.id}-${k + 1}` : base.id,
          transitionIn: k === 0 ? base.transitionIn : 'cut',
          // One line per segment: later screenshots of the same page stay quiet.
          narration: k === 0 ? base.narration : '',
          durationMs: EDITORIAL.stillMs,
          visual: { type: 'still', path },
        });
      });
    }
  });

  beats.push({
    id: 'loop',
    purpose: 'LOOP',
    durationMs: EDITORIAL.endCardMs,
    caption: '',
    visual: { type: 'card', title: clip(name, 80), subtitle: promise },
    transitionIn: transitions < EDITORIAL.maxTransitions ? style : 'cut',
    // A sign-off needs a real name; "That's This project." helps nobody.
    narration: name === UNNAMED ? '' : `That's ${spoken(name)}`,
  });

  // Never say the same thing twice in a row (e.g. a hook promise that is also the home
  // tagline): introduce the product instead, once, or stay quiet.
  let last = '';
  let introduced = false;
  for (const [i, beat] of beats.entries()) {
    let line = beat.narration ?? '';
    if (line && last && same(line, last)) {
      line = !introduced && name !== UNNAMED ? `Here's ${spoken(name)}` : '';
      introduced = true;
      beats[i] = { ...beat, narration: line };
    }
    if (line) last = line;
  }

  return StoryboardSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    generatedAt: (input.now ?? (() => new Date()))().toISOString(),
    tool: { name: 'demopilot', version: input.toolVersion },
    runId: input.runId,
    title: clip(name, 80),
    promise,
    beats: beats.slice(0, 40),
  });
}

/** Clip beats must last exactly (end - start) / speed; the composer relies on it. */
export function clipDurationMs(visual: { startMs: number; endMs: number; speed: number }): number {
  return Math.round((visual.endMs - visual.startMs) / visual.speed);
}

/** Check a storyboard (generated or hand-edited) against the editorial rules. */
export function reviewStoryboard(board: Storyboard): StoryboardIssue[] {
  const issues: StoryboardIssue[] = [];
  const add = (
    severity: StoryboardIssue['severity'],
    rule: string,
    message: string,
    beat?: string,
  ) => issues.push({ severity, rule, message, ...(beat ? { beat } : {}) });

  const first = board.beats[0];
  if (first?.purpose !== 'HOOK')
    add('error', 'hook-first', 'The first beat must be the HOOK.', first?.id);
  else if (first.visual.type !== 'card' && !first.caption)
    add('error', 'hook-text', 'The hook needs text on frame 0 (a card or a caption).', first.id);
  if (first && first.durationMs > EDITORIAL.maxHookMs)
    add(
      'warning',
      'hook-length',
      `The hook lasts ${first.durationMs} ms; make the promise clear within ~2 s.`,
      first.id,
    );
  const last = board.beats.at(-1);
  if (board.beats.length > 1 && last?.purpose !== 'LOOP')
    add(
      'warning',
      'loop-last',
      'End on a LOOP beat that flows back into the first frame.',
      last?.id,
    );

  let t = 0;
  let lastHook = 0;
  let transitions = 0;
  const total = board.beats.reduce((sum, b) => sum + b.durationMs, 0);
  for (const beat of board.beats) {
    if (beat.transitionIn !== 'cut') {
      transitions++;
      if (!['REVEAL', 'PAYOFF', 'LOOP'].includes(beat.purpose))
        add(
          'error',
          'transition-earned',
          `Transition "${beat.transitionIn}" on a ${beat.purpose} beat; use a hard cut except on reveals.`,
          beat.id,
        );
      if (beat === first)
        add('error', 'transition-earned', 'The first beat cannot have a transition.', beat.id);
    }
    if (beat.visual.type === 'clip') {
      if (beat.visual.endMs <= beat.visual.startMs)
        add('error', 'clip-range', 'Clip ends before it starts.', beat.id);
      else if (Math.abs(clipDurationMs(beat.visual) - beat.durationMs) > 50)
        add(
          'error',
          'clip-duration',
          `durationMs must be (endMs - startMs) / speed = ${clipDurationMs(beat.visual)}.`,
          beat.id,
        );
    } else if (beat.durationMs > EDITORIAL.maxStillMs && beat !== first && beat !== last) {
      add(
        'warning',
        'visual-change',
        `${beat.visual.type} held for ${beat.durationMs} ms; change the picture every 2–3 s.`,
        beat.id,
      );
    }
    if (beat.caption.length > EDITORIAL.maxCaptionChars)
      add(
        'warning',
        'caption-length',
        `Caption has ${beat.caption.length} characters; keep it under ${EDITORIAL.maxCaptionChars}.`,
        beat.id,
      );
    if (beat.purpose !== 'SETUP') {
      if (t - lastHook > EDITORIAL.maxBeatGapMs)
        add(
          'warning',
          'rehook-gap',
          `${Math.round((t - lastHook) / 100) / 10} s without a new hook, reveal or twist (aim for 5–8 s).`,
          beat.id,
        );
      lastHook = t;
    }
    if (beat.purpose === 'PAYOFF') {
      if (t + beat.durationMs < total / 2)
        add(
          'warning',
          'payoff-timing',
          'The payoff ends in the first half; it should land in the last third.',
          beat.id,
        );
      if (total - (t + beat.durationMs) < 500)
        add(
          'warning',
          'payoff-timing',
          'The payoff is in the final half-second; leave room for the loop.',
          beat.id,
        );
    }
    t += beat.durationMs;
  }
  const styles = new Set(board.beats.map((b) => b.transitionIn).filter((x) => x !== 'cut'));
  if (styles.size > 1)
    add(
      'warning',
      'transition-style',
      `${styles.size} transition styles (${[...styles].join(', ')}); keep one style per video so it reads as a signature.`,
    );
  if (transitions > EDITORIAL.maxTransitions)
    add(
      'warning',
      'max-transitions',
      `${transitions} transitions; use at most ${EDITORIAL.maxTransitions}.`,
    );
  if (total < EDITORIAL.minTotalMs || total > EDITORIAL.maxTotalMs)
    add(
      'warning',
      'length',
      `Total length ${Math.round(total / 1000)} s; aim for ${EDITORIAL.minTotalMs / 1000}–${EDITORIAL.maxTotalMs / 1000} s (do not pad, do not cram).`,
    );
  return issues;
}
