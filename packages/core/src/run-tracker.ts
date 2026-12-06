import { stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  PIPELINE_STAGES,
  SCHEMA_VERSION,
  type ArtifactKind,
  type RunManifest,
  type StageId,
  type StageRecord,
} from '@demopilot/contracts';
import type { Logger } from '@demopilot/logger';
import { RUN_MANIFEST_FILE, writeJsonAtomic } from './artifacts.js';

/** Stages that the current version actually implements. Everything else is reported honestly. */
export const IMPLEMENTED_STAGES: ReadonlySet<StageId> = new Set<StageId>([
  'discovery',
  'analysis',
  'environment-detection',
  'launch',
  'exploration',
  'recording',
  'storyboard',
  'script',
  'voice-over',
  'composition',
  'quality-validation',
  'export',
]);

/** Stages `demopilot compose` runs on an existing capture run. */
export const COMPOSE_STAGES: readonly StageId[] = [
  'storyboard',
  'script',
  'voice-over',
  'composition',
  'quality-validation',
];

/**
 * Observable pipeline execution: every stage transition is logged and persisted to
 * run-manifest.json, so `demopilot status` (or any other process) can follow a run.
 */
export class RunTracker {
  readonly manifest: RunManifest;
  private readonly startTimes = new Map<StageId, number>();

  constructor(
    readonly runDir: string,
    runId: string,
    projectRoot: string,
    private readonly log: Logger,
    private readonly now: () => Date = () => new Date(),
    /** Continue an existing run (e.g. `compose` after `capture`) instead of starting one. */
    existing?: RunManifest,
  ) {
    this.manifest = existing ?? {
      schemaVersion: SCHEMA_VERSION,
      runId,
      startedAt: now().toISOString(),
      status: 'running',
      projectRoot,
      stages: PIPELINE_STAGES.map((id): StageRecord =>
        IMPLEMENTED_STAGES.has(id) ? { id, status: 'pending' } : { id, status: 'not_implemented' },
      ),
      artifacts: [],
    };
  }

  persist(): Promise<void> {
    return writeJsonAtomic(join(this.runDir, RUN_MANIFEST_FILE), this.manifest);
  }

  private record(id: StageId): StageRecord {
    const record = this.manifest.stages.find((s) => s.id === id);
    if (!record) throw new Error(`Unknown stage ${id}`);
    return record;
  }

  /** Run fn as stage `id`, recording status, timing and failure. */
  async stage<T>(id: StageId, fn: () => Promise<T>, describe?: (result: T) => string): Promise<T> {
    const record = this.record(id);
    record.status = 'running';
    record.startedAt = this.now().toISOString();
    this.startTimes.set(id, Date.now());
    this.log.info(`stage ${id}: running`, { stage: id });
    await this.persist();
    try {
      const result = await fn();
      this.complete(record, 'succeeded', describe?.(result));
      await this.persist();
      return result;
    } catch (error) {
      this.complete(record, 'failed', error instanceof Error ? error.message : String(error));
      await this.persist();
      throw error;
    }
  }

  private complete(record: StageRecord, status: 'succeeded' | 'failed', message?: string): void {
    record.status = status;
    record.finishedAt = this.now().toISOString();
    record.durationMs = Date.now() - (this.startTimes.get(record.id) ?? Date.now());
    if (message !== undefined) record.message = message;
    this.log[status === 'failed' ? 'error' : 'info'](`stage ${record.id}: ${status}`, {
      stage: record.id,
      durationMs: record.durationMs,
      ...(message ? { detail: message } : {}),
    });
  }

  /** Mark a stage as deliberately not run, with the reason. */
  async skip(id: StageId, message: string): Promise<void> {
    const record = this.record(id);
    record.status = 'skipped';
    record.message = message;
    await this.persist();
  }

  async addArtifact(kind: ArtifactKind, absolutePath: string): Promise<void> {
    const info = await stat(absolutePath);
    const path = relative(this.runDir, absolutePath);
    // Re-running a stage replaces its artifact instead of listing it twice.
    this.manifest.artifacts = this.manifest.artifacts.filter((a) => a.path !== path);
    this.manifest.artifacts.push({ kind, path, bytes: info.size });
  }

  async finish(status: 'succeeded' | 'failed' | 'rejected', error?: string): Promise<void> {
    for (const stage of this.manifest.stages)
      if (stage.status === 'pending') stage.status = 'skipped';
    this.manifest.status = status;
    this.manifest.finishedAt = this.now().toISOString();
    if (error !== undefined) this.manifest.error = error;
    await this.persist();
  }
}
