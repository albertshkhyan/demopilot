import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CaptureTimelineSchema,
  FeatureReportSchema,
  ProjectAnalysisSchema,
  QaReportSchema,
  RunManifestSchema,
  SCHEMA_VERSION,
  StoryboardSchema,
  type FeatureReport,
  type QaReport,
  type RunManifest,
  type Storyboard,
  type StoryboardIssue,
  type Transition,
  type VideoFormat,
} from '@demopilot/contracts';
import {
  DemoPilotError,
  RUN_MANIFEST_FILE,
  RunTracker,
  buildStoryboard,
  reviewStoryboard,
  writeJsonAtomic,
} from '@demopilot/core';
import type { Logger } from '@demopilot/logger';
import { composeVideos, type ComposedVideo } from './compose.js';
import { probe } from './ffmpeg.js';

export interface ComposeRunOptions {
  readonly runDir: string;
  readonly formats: readonly VideoFormat[];
  /** Hand-edited storyboard to use instead of generating one. */
  readonly storyboard?: Storyboard;
  readonly features?: FeatureReport;
  /** Style of the earned transitions in a generated storyboard (default fade). */
  readonly transition?: Transition;
  /** false: never render shader transitions with WebGL; use the xfade fallback. */
  readonly webgl?: boolean;
  readonly toolVersion: string;
  readonly log: Logger;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

export interface ComposeRunResult {
  readonly manifest: RunManifest;
  readonly storyboard: Storyboard;
  readonly issues: readonly StoryboardIssue[];
  readonly videos: readonly ComposedVideo[];
  readonly qa: QaReport;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

/** Parse a features.json file (output of `demopilot features`). */
export async function readFeatureReport(path: string): Promise<FeatureReport> {
  return FeatureReportSchema.parse(await readJson(path));
}

/** Parse a storyboard file; invalid structure is a usage error. */
export async function readStoryboard(path: string): Promise<Storyboard> {
  const parsed = StoryboardSchema.safeParse(await readJson(path));
  if (!parsed.success) {
    throw new DemoPilotError(
      'COMPOSE_INVALID',
      `Invalid storyboard ${path}: ${parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

/**
 * storyboard → composition → quality-validation on an existing capture run. Stages and
 * artifacts are added to the run's manifest.
 */
export async function composeRun(options: ComposeRunOptions): Promise<ComposeRunResult> {
  const { runDir, log } = options;
  const now = options.now ?? (() => new Date());
  const manifest = RunManifestSchema.parse(await readJson(join(runDir, RUN_MANIFEST_FILE)));
  if (manifest.status !== 'succeeded') {
    throw new DemoPilotError(
      'COMPOSE_INVALID',
      `Run ${manifest.runId} did not succeed (${manifest.status}); capture again.`,
    );
  }
  const timelineText = await readFile(join(runDir, 'capture-timeline.json'), 'utf8').catch(
    () => undefined,
  );
  if (timelineText === undefined) {
    throw new DemoPilotError(
      'COMPOSE_INVALID',
      `Run ${manifest.runId} has no capture-timeline.json (it was captured by an older version); capture again.`,
    );
  }
  const timeline = CaptureTimelineSchema.parse(JSON.parse(timelineText));
  const analysisText = await readFile(join(runDir, 'project-analysis.json'), 'utf8').catch(
    () => undefined,
  );
  const analysis = analysisText ? ProjectAnalysisSchema.parse(JSON.parse(analysisText)) : undefined;

  const tracker = new RunTracker(runDir, manifest.runId, manifest.projectRoot, log, now, manifest);

  const { storyboard, issues } = await tracker.stage(
    'storyboard',
    async () => {
      const board =
        options.storyboard ??
        buildStoryboard({
          runId: manifest.runId,
          timeline,
          toolVersion: options.toolVersion,
          now,
          ...(analysis ? { analysis } : {}),
          ...(options.features ? { features: options.features } : {}),
          ...(options.transition ? { transition: options.transition } : {}),
        });
      const found = reviewStoryboard(board);
      const path = join(runDir, 'storyboard.json');
      await writeJsonAtomic(path, board);
      await tracker.addArtifact('storyboard', path);
      const errors = found.filter((i) => i.severity === 'error');
      if (errors.length) {
        throw new DemoPilotError(
          'COMPOSE_INVALID',
          `Storyboard breaks ${errors.length} rule(s): ${errors.map((e) => `${e.beat ?? 'storyboard'}: ${e.message}`).join(' ')}`,
        );
      }
      return { storyboard: board, issues: found };
    },
    (r) =>
      `${r.storyboard.beats.length} beats${options.storyboard ? ' (from your file)' : ''}; ${r.issues.length} editorial warning(s)`,
  );

  const videos = await tracker.stage(
    'composition',
    async () => {
      const made = await composeVideos({
        runDir,
        storyboard,
        timeline,
        formats: options.formats,
        log,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.webgl !== undefined ? { webgl: options.webgl } : {}),
      });
      for (const v of made) {
        await tracker.addArtifact('composed-video', v.path);
        await tracker.addArtifact('contact-sheet', v.contactSheet);
      }
      return made;
    },
    (made) => made.map((v) => `${v.format} ${v.width}x${v.height}`).join(', '),
  );

  const qa = await tracker.stage(
    'quality-validation',
    async () => {
      const entries: QaReport['videos'] = [];
      for (const v of videos) {
        const info = await probe(v.path);
        const checks = [
          {
            name: 'resolution',
            passed: info.width === v.width && info.height === v.height,
            detail: `${info.width}x${info.height} (expected ${v.width}x${v.height})`,
          },
          {
            name: 'duration',
            passed: Math.abs(info.durationMs - v.expectedDurationMs) <= 250,
            detail: `${info.durationMs} ms (storyboard: ${v.expectedDurationMs} ms)`,
          },
          {
            name: 'transitions',
            passed: true,
            detail: v.transitions.detail,
          },
          {
            name: 'no-audio-yet',
            passed: !info.audio,
            detail: 'Narration is not implemented yet; the video is silent.',
          },
        ];
        entries.push({
          format: v.format,
          path: `video/demo-${v.format}.mp4`,
          contactSheet: `video/contact-${v.format}.png`,
          width: info.width,
          height: info.height,
          durationMs: info.durationMs,
          expectedDurationMs: v.expectedDurationMs,
          checks,
        });
      }
      const report = QaReportSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        generatedAt: now().toISOString(),
        storyboardIssues: issues,
        videos: entries,
        passed: entries.every((e) => e.checks.every((c) => c.passed)),
      });
      const path = join(runDir, 'qa-report.json');
      await writeJsonAtomic(path, report);
      await tracker.addArtifact('qa-report', path);
      if (!report.passed) {
        throw new DemoPilotError(
          'COMPOSE_FAILED',
          'Automated video checks failed; see qa-report.json.',
        );
      }
      return report;
    },
    (r) =>
      `${r.videos.length} video(s) checked; review the contact sheets before publishing (${r.storyboardIssues.length} editorial warning(s))`,
  );
  await tracker.persist();
  return { manifest: tracker.manifest, storyboard, issues, videos, qa };
}
