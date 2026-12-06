import { createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, parse, relative, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import {
  CaptureTimelineSchema,
  SCHEMA_VERSION,
  type ExecutionPlan,
  type ProjectAnalysis,
  type RunManifest,
} from '@demopilot/contracts';
import type { Logger } from '@demopilot/logger';
import { analyzeProject, displayPath } from '@demopilot/project-analyzer';
import { createRunId, runsDir, writeJsonAtomic } from './artifacts.js';
import { DemoPilotError } from './errors.js';
import { isPortInUse, waitForUrl } from './network.js';
import { buildExecutionPlan, getStep, type PlanOptions } from './plan.js';
import { createLauncher, type Launcher } from './launcher.js';
import { findExecutable } from './process.js';
import { getDockerStatus } from './sandbox/docker.js';
import type { CaptureResult, Recorder } from './recorder.js';
import { COMPOSE_STAGES, RunTracker } from './run-tracker.js';

export interface ApprovalRequest {
  readonly plan: ExecutionPlan;
  readonly analysis: ProjectAnalysis;
}

export interface RunCaptureOptions {
  readonly projectDir: string;
  /** Output root; the run is written to <outputRoot>/runs/<runId>/. */
  readonly outputRoot: string;
  readonly toolVersion: string;
  /** Monorepo package to launch (name or path), as listed by the workspace root. */
  readonly workspacePackage?: string;
  readonly planOptions?: PlanOptions;
  readonly recorder: Recorder;
  /** Human approval checkpoint. Nothing is executed unless this resolves to true. */
  readonly approve: (request: ApprovalRequest) => Promise<boolean>;
  /** If set, the run aborts unless the freshly built plan has exactly this id. */
  readonly expectedPlanId?: string;
  readonly log: Logger;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

export interface RunCaptureResult {
  readonly runDir: string;
  readonly manifest: RunManifest;
  readonly capture?: CaptureResult;
}

/**
 * The first working vertical slice of the pipeline:
 * discovery → analysis → environment detection → [approval] → launch → recording → export.
 * Stages beyond these are recorded as not_implemented in the run manifest.
 */
export async function runCapture(options: RunCaptureOptions): Promise<RunCaptureResult> {
  const now = options.now ?? (() => new Date());
  const projectRoot = resolve(options.projectDir);
  const runId = createRunId(now());
  const runDir = join(runsDir(resolve(options.outputRoot)), runId);
  const log = options.log.child({ runId });
  const tracker = new RunTracker(runDir, runId, displayPath(projectRoot), log, now);
  await mkdir(runDir, { recursive: true });
  await tracker.persist();

  let app: Launcher | undefined;
  const onAbort = (): void => void app?.stop(0);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const throwIfAborted = (): void => {
    if (options.signal?.aborted) throw new DemoPilotError('APPROVAL_REJECTED', 'Run cancelled.');
  };

  try {
    await tracker.stage(
      'discovery',
      async () => {
        const info = await stat(projectRoot).catch(() => undefined);
        if (!info?.isDirectory()) {
          throw new DemoPilotError(
            'PLAN_INVALID_OPTION',
            `Not a directory: ${displayPath(projectRoot)}`,
          );
        }
        if (projectRoot === parse(projectRoot).root || projectRoot === homedir()) {
          throw new DemoPilotError(
            'PLAN_INVALID_OPTION',
            'Refusing to run on a filesystem root or home directory. Point DemoPilot at a project directory.',
          );
        }
        return displayPath(projectRoot);
      },
      (root) => `project directory ${root}`,
    );

    const analysis = await tracker.stage(
      'analysis',
      async () => {
        const result = await analyzeProject(projectRoot, {
          toolVersion: options.toolVersion,
          now,
          ...(options.workspacePackage !== undefined
            ? { workspacePackage: options.workspacePackage }
            : {}),
        });
        const path = join(runDir, 'project-analysis.json');
        await writeJsonAtomic(path, result);
        await tracker.addArtifact('project-analysis', path);
        return result;
      },
      (a) =>
        `kinds: ${a.kinds.join(', ')}; frameworks: ${a.frameworks.map((f) => f.name).join(', ') || 'none'}`,
    );

    const plan = await tracker.stage(
      'environment-detection',
      async () => {
        const built = buildExecutionPlan(analysis, { ...options.planOptions, now });
        const launch = getStep(built, 'run-script');
        if (built.isolation.mode === 'container') {
          const dockerStatus = await getDockerStatus();
          if (!dockerStatus.available) {
            throw new DemoPilotError(
              'SANDBOX_UNAVAILABLE',
              `Container isolation needs Docker: ${dockerStatus.reason ?? 'unavailable'}. Start Docker or use --isolation host.`,
            );
          }
        }
        const executable = built.isolation.mode === 'container' ? 'docker' : (launch.argv[0] ?? '');
        if (!(await findExecutable(executable))) {
          throw new DemoPilotError(
            'EXECUTABLE_NOT_FOUND',
            `"${executable}" was not found on PATH.`,
          );
        }
        const port = Number(launch.env['PORT']);
        if (await isPortInUse(port)) {
          throw new DemoPilotError(
            'PORT_IN_USE',
            `Port ${port} is already in use. Refusing to continue: DemoPilot could end up recording a different application. Stop it or pass --port.`,
          );
        }
        const path = join(runDir, 'execution-plan.json');
        await writeJsonAtomic(path, built);
        await tracker.addArtifact('execution-plan', path);
        tracker.manifest.planId = built.planId;
        return built;
      },
      (p) =>
        `plan ${p.planId.slice(0, 12)}; ${getStep(p, 'run-script').argv.join(' ')} (${p.isolation.mode}) on ${getStep(p, 'capture').baseUrl}`,
    );

    if (options.expectedPlanId !== undefined && options.expectedPlanId !== plan.planId) {
      throw new DemoPilotError(
        'PLAN_CHANGED',
        `The execution plan changed since it was reviewed (expected ${options.expectedPlanId.slice(0, 12)}, got ${plan.planId.slice(0, 12)}). Review it again.`,
      );
    }
    throwIfAborted();
    if (!(await options.approve({ plan, analysis }))) {
      log.warn('execution plan rejected; nothing was executed');
      await tracker.finish('rejected', 'Execution plan was not approved.');
      return { runDir, manifest: tracker.manifest };
    }
    throwIfAborted();

    const waitStep = getStep(plan, 'wait-for-url');
    const captureStep = getStep(plan, 'capture');
    const terminateStep = getStep(plan, 'terminate');
    const appLogPath = join(runDir, 'app.log');
    const appLog = createWriteStream(appLogPath, { flags: 'w' });

    try {
      await tracker.stage(
        'launch',
        async () => {
          app = createLauncher({ plan, projectRoot, runId, appLog, log });
          const started = app;
          await started.start();
          const status = await waitForUrl(waitStep.url, {
            timeoutMs: waitStep.timeoutMs,
            checkAbort: () =>
              options.signal?.aborted
                ? 'Run cancelled.'
                : started.isRunning()
                  ? undefined
                  : `The launched process exited before ${waitStep.url} responded. See app.log.`,
          });
          return { where: started.describe(), status };
        },
        (r) => `${r.where}; ${waitStep.url} answered HTTP ${r.status}`,
      );

      let recordStep = captureStep;
      const discover = options.recorder.discover?.bind(options.recorder);
      if (captureStep.discover) {
        if (!discover) {
          throw new DemoPilotError(
            'CAPTURE_FAILED',
            `Recorder "${options.recorder.name}" cannot discover routes.`,
          );
        }
        const found = await tracker.stage(
          'exploration',
          async () => {
            const result = await withTimeout(
              discover({
                step: captureStep,
                outputDir: runDir,
                log,
                ...(options.signal ? { signal: options.signal } : {}),
              }),
              captureStep.timeoutMs,
              'Exploration',
            );
            const path = join(runDir, 'discovered-routes.json');
            await writeJsonAtomic(path, {
              baseUrl: captureStep.baseUrl,
              configuredRoutes: captureStep.routes,
              discovered: result.routes,
              pagesVisited: result.pagesVisited,
              skipped: result.skipped,
            });
            await tracker.addArtifact('discovered-routes', path);
            return result;
          },
          (r) =>
            `${r.routes.length} new route(s) found on ${r.pagesVisited} page(s): ${r.routes.join(', ') || 'none'}`,
        );
        recordStep = { ...captureStep, routes: [...captureStep.routes, ...found.routes] };
      } else {
        await tracker.skip('exploration', 'not requested (use --discover-routes)');
      }

      const recordingApp = app;
      const capture = await tracker.stage(
        'recording',
        () =>
          withTimeout(
            options.recorder.capture({
              step: recordStep,
              outputDir: runDir,
              log,
              ...(options.signal ? { signal: options.signal } : {}),
            }),
            captureStep.timeoutMs,
            'Capture',
          ).catch(async (error: unknown) => {
            // A browser error is often a symptom: say so when the app itself has stopped.
            // Its exit can reach us a moment after the browser noticed, so allow up to 2 s.
            for (let i = 0; i < 20 && recordingApp?.isRunning(); i++) {
              await new Promise((r) => setTimeout(r, 100));
            }
            if (recordingApp && !recordingApp.isRunning()) {
              const isolation = plan.isolation;
              throw new DemoPilotError(
                'CAPTURE_FAILED',
                `The app stopped while it was being recorded (${error instanceof Error ? error.message.split('\n')[0] : String(error)}). See app.log. "Killed" or exit code 137 there usually means it ran out of memory${
                  isolation.mode === 'container'
                    ? `: the container limit is ${isolation.limits.memoryMb} MB. Raise it with --sandbox-memory <MB>; Docker's own VM memory caps it too`
                    : ''
                }.`,
                { cause: error },
              );
            }
            throw error;
          }),
        (r) =>
          `${r.files.length} file(s) from ${r.pages.length} page(s); ${r.blockedRequests} external request(s) blocked`,
      );

      for (const id of COMPOSE_STAGES) {
        await tracker.skip(id, 'runs separately: demopilot compose');
      }

      await tracker.stage(
        'export',
        async () => {
          for (const file of capture.files)
            await tracker.addArtifact(file.kind === 'video' ? 'video' : 'screenshot', file.path);
          if (capture.timeline) {
            const path = join(runDir, 'capture-timeline.json');
            const video = capture.files.find((f) => f.kind === 'video');
            await writeJsonAtomic(
              path,
              CaptureTimelineSchema.parse({
                schemaVersion: SCHEMA_VERSION,
                video: video ? relative(runDir, video.path) : null,
                viewport: recordStep.viewport,
                segments: capture.timeline.map((s) => ({
                  ...s,
                  screenshots: s.screenshots.map((p) => relative(runDir, p)),
                })),
              }),
            );
            await tracker.addArtifact('capture-timeline', path);
          }
          return capture.files.length;
        },
        (n) => `${n} media artifact(s) recorded in run-manifest.json`,
      );

      await app?.stop(terminateStep.graceMs);
      app = undefined;
      appLog.end();
      await finished(appLog);
      await tracker.addArtifact('app-log', appLogPath);
      await tracker.finish('succeeded');
      return { runDir, manifest: tracker.manifest, capture };
    } finally {
      await app?.stop(terminateStep.graceMs);
      if (!appLog.writableEnded) appLog.end();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await tracker.finish('failed', message);
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DemoPilotError('CAPTURE_FAILED', `${label} exceeded ${ms} ms.`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
