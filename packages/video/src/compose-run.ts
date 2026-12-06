import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
  type Placement,
} from './narration.js';
import {
  fileMusicArgs,
  finalMixArgs,
  generatedMusicArgs,
  toSrt,
  toVtt,
  transitionMidpointsMs,
  whooshArgs,
} from './soundtrack.js';

/** Stem levels before the final mix: the voice sits ~16 LU above the music bed. */
const VOICE_STEM_LUFS = -16;
const MUSIC_BED_LUFS = -32;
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
  /** Music bed: none (default), generated (a synthesised pad), or the user's own file. */
  readonly music?: 'none' | 'generated' | { readonly file: string };
  /** A soft whoosh on every transition (default false). */
  readonly transitionSounds?: boolean;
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
  let soundtrack: string | undefined;
  let soundSummary = '';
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
  let noVoice: string | undefined;
  if (options.narration === false) noVoice = 'Narration was turned off (--no-narration).';
  else if (!lines.length) noVoice = 'The storyboard has no narration lines.';
  else if (!engine)
    noVoice = 'No local speech engine was found (Kokoro, say or espeak-ng; see docs/narration.md).';
  const music = options.music ?? 'none';
  const wantSfx =
    options.transitionSounds === true && storyboard.beats.some((b) => b.transitionIn !== 'cut');
  if (!engine && music === 'none' && !wantSfx) silentReason = noVoice;

  if (engine) {
    await tracker.stage(
      'script',
      () => Promise.resolve(lines.reduce((n, l) => n + l.text.split(/\s+/).length, 0)),
      (n) => `${lines.length} lines, ${n} words, from the storyboard`,
    );
  } else {
    await tracker.skip('script', noVoice ?? 'no narration');
  }

  if (silentReason) {
    await tracker.skip('voice-over', silentReason);
  } else {
    const result = await tracker.stage(
      'voice-over',
      async () => {
        const run = options.signal ? { signal: options.signal } : {};
        const dir = join(runDir, 'audio');
        const work = join(dir, '.work');
        await rm(work, { recursive: true, force: true });
        await mkdir(work, { recursive: true });
        let fitted: Storyboard = storyboard;
        let warnings: string[] = [];
        let voiceStem: string | undefined;
        let placed: { placement: Placement; text: string; beat: string }[] = [];
        let meta: { version?: string } = {};

        if (engine) {
          const raw = lines.map((l, k) => ({
            text: l.text,
            out: join(work, `raw-${k}.${engine.id === 'say' ? 'aiff' : 'wav'}`),
          }));
          log.info('speaking narration', {
            engine: engine.id,
            voice: engine.voice,
            lines: lines.length,
          });
          meta = await engine.synthesize(raw, work, options.signal);
          const lineMs = new Map<number, number>();
          const clean = new Map<number, string>();
          for (const [k, l] of lines.entries()) {
            const out = join(work, `line-${k}.wav`);
            lineMs.set(l.index, await cleanLine(raw[k]?.out ?? '', out, options.signal));
            clean.set(l.index, out);
          }
          const fit = fitNarration(storyboard.beats, lineMs);
          fitted = { ...storyboard, beats: fit.beats };
          warnings = fit.warnings;
          placed = fit.placements.map((p) => ({
            placement: p,
            text: fitted.beats[p.index]?.narration ?? '',
            beat: fitted.beats[p.index]?.id ?? '',
          }));
          const mixed = join(work, 'voice-raw.wav');
          await runTool(
            'ffmpeg',
            mixArgs(
              fit.placements.map((p) => ({ path: clean.get(p.index) ?? '', placement: p })),
              expectedDurationMs(fitted.beats),
              mixed,
            ),
            run,
          );
          voiceStem = join(dir, 'narration.wav');
          await normalizeLoudness(mixed, voiceStem, options.signal, VOICE_STEM_LUFS);
        }

        const totalMs = expectedDurationMs(fitted.beats);
        let musicStem: string | undefined;
        if (music !== 'none') {
          const rawMusic = join(work, 'music-raw.wav');
          await runTool(
            'ffmpeg',
            music === 'generated'
              ? generatedMusicArgs(totalMs, rawMusic)
              : fileMusicArgs(music.file, totalMs, rawMusic),
            run,
          );
          musicStem = join(work, 'music.wav');
          // Without a voice on top, the music is the soundtrack: level it like one.
          await normalizeLoudness(
            rawMusic,
            musicStem,
            options.signal,
            voiceStem ? MUSIC_BED_LUFS : LOUDNESS.integratedLufs,
          );
        }
        const midpoints = wantSfx ? transitionMidpointsMs(fitted.beats) : [];
        let sfxStem: string | undefined;
        if (midpoints.length) {
          sfxStem = join(work, 'sfx.wav');
          await runTool('ffmpeg', whooshArgs(midpoints, totalMs, sfxStem), run);
        }

        const mix = join(work, 'soundtrack-raw.wav');
        await runTool(
          'ffmpeg',
          finalMixArgs(
            {
              ...(voiceStem ? { voice: voiceStem } : {}),
              ...(musicStem ? { music: musicStem } : {}),
              ...(sfxStem ? { sfx: sfxStem } : {}),
            },
            totalMs,
            mix,
          ),
          run,
        );
        const track = join(dir, 'soundtrack.wav');
        const loudness = await normalizeLoudness(mix, track, options.signal);
        await rm(work, { recursive: true, force: true });
        await tracker.addArtifact('soundtrack', track);

        const musicKind = music === 'none' ? 'none' : music === 'generated' ? 'generated' : 'file';
        let script: NarrationScript | undefined;
        if (engine && voiceStem) {
          const timed = placed.map((p) => ({
            startMs: p.placement.startMs,
            durationMs: p.placement.durationMs,
            text: p.text,
          }));
          const srt = join(runDir, 'video', 'demo.srt');
          const vtt = join(runDir, 'video', 'demo.vtt');
          await mkdir(join(runDir, 'video'), { recursive: true });
          await writeFile(srt, toSrt(timed));
          await writeFile(vtt, toVtt(timed));
          await tracker.addArtifact('subtitles', srt);
          await tracker.addArtifact('subtitles', vtt);
          script = NarrationScriptSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            generatedAt: now().toISOString(),
            engine: {
              id: engine.id,
              voice: engine.voice,
              ...(meta.version ? { version: meta.version } : {}),
            },
            lines: placed.map((p) => ({
              beat: p.beat,
              text: p.text,
              startMs: p.placement.startMs,
              durationMs: p.placement.durationMs,
              tempo: p.placement.tempo,
            })),
            loudness,
            audio: 'audio/narration.wav',
            soundtrack: 'audio/soundtrack.wav',
            music: musicKind,
            transitionSounds: midpoints.length,
            subtitles: ['video/demo.srt', 'video/demo.vtt'],
          });
          await writeJsonAtomic(join(runDir, 'narration.json'), script);
          await tracker.addArtifact('narration-audio', voiceStem);
          await tracker.addArtifact('narration-script', join(runDir, 'narration.json'));
        }
        // The storyboard on disk is the one the video is cut to.
        await writeJsonAtomic(join(runDir, 'storyboard.json'), fitted);
        const parts = [
          script
            ? `${script.lines.length} lines spoken with ${script.engine.id} (${script.engine.voice})`
            : `no voice (${noVoice ?? 'none'})`,
          musicKind === 'none'
            ? ''
            : `${musicKind} music${script ? ', ducked under the voice' : ''}`,
          midpoints.length ? `${midpoints.length} transition sound(s)` : '',
          `${loudness.integratedLufs.toFixed(1)} LUFS, true peak ${loudness.truePeakDb.toFixed(1)} dBTP`,
        ];
        return { fitted, script, track, warnings, summary: parts.filter(Boolean).join('; ') };
      },
      (r) => r.summary,
    );
    storyboard = result.fitted;
    narration = result.script;
    soundtrack = result.track;
    soundSummary = result.summary;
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
        if (soundtrack) {
          const voiced = v.path.replace(/\.mp4$/, '.voiced.mp4');
          await runTool(
            'ffmpeg',
            muxArgs(v.path, soundtrack, voiced),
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
          soundtrack
            ? {
                name: 'audio',
                passed: info.audio,
                detail: `Soundtrack: ${soundSummary}.`,
              }
            : {
                name: 'audio',
                passed: !info.audio,
                detail: `Silent: ${silentReason ?? 'no narration'}`,
              },
        ];
        if (soundtrack && info.audio) {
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
          `Automated video checks failed (${report.videos
            .flatMap((v) =>
              v.checks.filter((c) => !c.passed).map((c) => `${v.format} ${c.name}: ${c.detail}`),
            )
            .join('; ')}); see qa-report.json.`,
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
