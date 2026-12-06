import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CaptureTimelineSchema,
  FeatureReportSchema,
  NarrationScriptSchema,
  ProjectAnalysisSchema,
  QaReportSchema,
  RunManifestSchema,
  SCHEMA_VERSION,
  StoryboardSchema,
  type FeatureReport,
  type NarrationScript,
  type QaReport,
  type RunManifest,
  type Storyboard,
  type StoryboardIssue,
  type Transition,
  type VideoFormat,
  type VoiceEngineId,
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
import { measureLoudness, probe, runTool } from './ffmpeg.js';
import {
  LOUDNESS,
  cleanLine,
  createVoiceEngine,
  fitNarration,
  mixArgs,
  muxArgs,
  normalizeLoudness,
} from './narration.js';
import { expectedDurationMs } from './compose.js';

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
  /** Speak the storyboard's narration lines (default true when an engine is available). */
  readonly narration?: boolean;
  /** Speech engine: 'auto' (default) picks Kokoro, then say, then espeak-ng. */
  readonly voiceEngine?: 'auto' | VoiceEngineId;
  readonly voice?: string;
  /** Environment used to find speech engines (default process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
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
  /** Present when the videos are narrated. */
  readonly narration?: NarrationScript;
  /** Why the videos are silent, when they are. */
  readonly silentReason?: string;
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

  const { storyboard: drafted, issues: draftIssues } = await tracker.stage(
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

  // script → voice-over: speak each beat's line, then fit the storyboard around it.
  let storyboard = drafted;
  let issues = draftIssues;
  let narration: NarrationScript | undefined;
  let narrationAudio: string | undefined;
  let silentReason: string | undefined;
  const lines = storyboard.beats
    .map((b, index) => ({ index, beat: b.id, text: (b.narration ?? '').trim() }))
    .filter((l) => l.text);
  const engine =
    options.narration === false || !lines.length
      ? undefined
      : await createVoiceEngine({
          engine: options.voiceEngine ?? 'auto',
          ...(options.voice !== undefined ? { voice: options.voice } : {}),
          ...(options.env ? { env: options.env } : {}),
        });
  if (options.narration === false) silentReason = 'Narration was turned off (--no-narration).';
  else if (!lines.length) silentReason = 'The storyboard has no narration lines.';
  else if (!engine)
    silentReason =
      'No local speech engine was found (Kokoro, say or espeak-ng; see docs/narration.md).';

  if (!engine) {
    await tracker.skip('script', silentReason ?? 'no narration');
    await tracker.skip('voice-over', silentReason ?? 'no narration');
  } else {
    await tracker.stage(
      'script',
      () => Promise.resolve(lines.reduce((n, l) => n + l.text.split(/\s+/).length, 0)),
      (n) => `${lines.length} lines, ${n} words, from the storyboard`,
    );
    const result = await tracker.stage(
      'voice-over',
      async () => {
        const dir = join(runDir, 'audio');
        const work = join(dir, '.work');
        await rm(work, { recursive: true, force: true });
        await mkdir(work, { recursive: true });
        const raw = lines.map((l, k) => ({
          text: l.text,
          out: join(work, `raw-${k}.${engine.id === 'say' ? 'aiff' : 'wav'}`),
        }));
        log.info('speaking narration', {
          engine: engine.id,
          voice: engine.voice,
          lines: lines.length,
        });
        const meta = await engine.synthesize(raw, work, options.signal);
        const lineMs = new Map<number, number>();
        const clean: string[] = [];
        for (const [k, l] of lines.entries()) {
          const out = join(work, `line-${k}.wav`);
          lineMs.set(l.index, await cleanLine(raw[k]?.out ?? '', out, options.signal));
          clean.push(out);
        }
        const fit = fitNarration(storyboard.beats, lineMs);
        const fitted: Storyboard = { ...storyboard, beats: fit.beats };
        const totalMs = expectedDurationMs(fitted.beats);
        const mixed = join(work, 'mix.wav');
        await runTool(
          'ffmpeg',
          mixArgs(
            fit.placements.map((p) => ({
              path: clean[lines.findIndex((l) => l.index === p.index)] ?? '',
              placement: p,
            })),
            totalMs,
            mixed,
          ),
          options.signal ? { signal: options.signal } : {},
        );
        const audio = join(dir, 'narration.wav');
        const loudness = await normalizeLoudness(mixed, audio, options.signal);
        await rm(work, { recursive: true, force: true });
        const script = NarrationScriptSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          generatedAt: now().toISOString(),
          engine: {
            id: engine.id,
            voice: engine.voice,
            ...(meta.version ? { version: meta.version } : {}),
          },
          lines: fit.placements.map((p) => ({
            beat: fitted.beats[p.index]?.id ?? '',
            text: fitted.beats[p.index]?.narration ?? '',
            startMs: p.startMs,
            durationMs: p.durationMs,
            tempo: p.tempo,
          })),
          loudness,
          audio: 'audio/narration.wav',
        });
        // The storyboard on disk is the one the video is cut to.
        await writeJsonAtomic(join(runDir, 'storyboard.json'), fitted);
        await writeJsonAtomic(join(runDir, 'narration.json'), script);
        await tracker.addArtifact('narration-audio', audio);
        await tracker.addArtifact('narration-script', join(runDir, 'narration.json'));
        return { fitted, script, audio, warnings: fit.warnings };
      },
      (r) =>
        `${r.script.lines.length} lines spoken with ${r.script.engine.id} (${r.script.engine.voice}); ${r.script.loudness.integratedLufs.toFixed(1)} LUFS, true peak ${r.script.loudness.truePeakDb.toFixed(1)} dBTP`,
    );
    storyboard = result.fitted;
    narration = result.script;
    narrationAudio = result.audio;
    issues = [
      ...reviewStoryboard(storyboard),
      ...result.warnings.map((message) => ({
        severity: 'warning' as const,
        rule: 'narration-fit',
        message,
      })),
    ];
  }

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
        if (narrationAudio) {
          const voiced = v.path.replace(/\.mp4$/, '.voiced.mp4');
          await runTool(
            'ffmpeg',
            muxArgs(v.path, narrationAudio, voiced),
            options.signal ? { signal: options.signal } : {},
          );
          await rename(voiced, v.path);
        }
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
          narration
            ? {
                name: 'audio',
                passed: info.audio,
                detail: `Narration by ${narration.engine.id} (${narration.engine.voice}).`,
              }
            : {
                name: 'audio',
                passed: !info.audio,
                detail: `Silent: ${silentReason ?? 'no narration'}`,
              },
        ];
        if (narration && info.audio) {
          const m = await measureLoudness(v.path, options.signal);
          checks.push({
            name: 'loudness',
            passed:
              Math.abs(m.integrated - LOUDNESS.integratedLufs) <= LOUDNESS.toleranceLu &&
              m.truePeak <= LOUDNESS.maxTruePeakDb,
            detail: `${m.integrated.toFixed(1)} LUFS, true peak ${m.truePeak.toFixed(1)} dBTP (target ${LOUDNESS.integratedLufs} LUFS, peak ≤ ${LOUDNESS.maxTruePeakDb} dBTP)`,
          });
        }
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
  return {
    manifest: tracker.manifest,
    storyboard,
    issues,
    videos,
    qa,
    ...(narration ? { narration } : {}),
    ...(silentReason ? { silentReason } : {}),
  };
}
