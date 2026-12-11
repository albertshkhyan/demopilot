/**
 * @demopilot/contracts — typed, runtime-validated data contracts shared by every
 * DemoPilot package. Every artifact DemoPilot writes to disk is described here.
 *
 * Rule: if it crosses a package boundary or is persisted, it has a schema here.
 */
import { z } from 'zod';

export const SCHEMA_VERSION = 1 as const;

/* ------------------------------------------------------------------ */
/* Pipeline                                                            */
/* ------------------------------------------------------------------ */

/** The 15 stages of the DemoPilot pipeline, in execution order. */
export const PIPELINE_STAGES = [
  'discovery',
  'analysis',
  'environment-detection',
  'launch',
  'exploration',
  'feature-identification',
  'marketing-strategy',
  'storyboard',
  'interaction-planning',
  'recording',
  'script',
  'voice-over',
  'composition',
  'quality-validation',
  'export',
] as const;

export const StageIdSchema = z.enum(PIPELINE_STAGES);
export type StageId = z.infer<typeof StageIdSchema>;

export const StageStatusSchema = z.enum([
  'pending',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'not_implemented',
]);
export type StageStatus = z.infer<typeof StageStatusSchema>;

/* ------------------------------------------------------------------ */
/* Project analysis                                                    */
/* ------------------------------------------------------------------ */

export const ConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type Confidence = z.infer<typeof ConfidenceSchema>;

export const ProjectKindSchema = z.enum([
  'web-app',
  'mobile-app',
  'mcp-server',
  'cli',
  'backend-service',
  'library',
  'unknown',
]);
export type ProjectKind = z.infer<typeof ProjectKindSchema>;

export const PackageManagerNameSchema = z.enum(['npm', 'pnpm', 'yarn', 'bun']);
export type PackageManagerName = z.infer<typeof PackageManagerNameSchema>;

export const FrameworkSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: ProjectKindSchema,
  confidence: ConfidenceSchema,
  /** Human-readable facts that led to the detection, e.g. "dependency: next@15.0.0". */
  evidence: z.array(z.string()),
  defaultPort: z.number().int().positive().optional(),
});
export type Framework = z.infer<typeof FrameworkSchema>;

export const ScriptSchema = z.object({
  name: z.string(),
  /** Raw script body from package.json. Untrusted: displayed for review, never interpreted. */
  command: z.string(),
});
export type Script = z.infer<typeof ScriptSchema>;

export const LaunchCandidateSchema = z.object({
  script: z.string(),
  purpose: z.enum(['dev', 'start', 'preview', 'serve']),
  confidence: ConfidenceSchema,
  rationale: z.string(),
  /** Port inferred from the script body or framework defaults, if any. */
  inferredPort: z.number().int().positive().optional(),
});
export type LaunchCandidate = z.infer<typeof LaunchCandidateSchema>;

export const SensitiveFileSchema = z.object({
  /** Path relative to the project root. File contents are never read. */
  path: z.string(),
  reason: z.string(),
});
export type SensitiveFile = z.infer<typeof SensitiveFileSchema>;

/** Workspace-relative POSIX path that stays inside the project ("." for the root). */
export const RelativePathSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (p) =>
      p === '.' || (!p.startsWith('/') && !p.split('/').some((seg) => seg === '..' || seg === '')),
    'must be a relative path inside the project',
  );

export const WorkspacePackageSchema = z.object({
  name: z.string().optional(),
  /** Path relative to the workspace root. */
  path: RelativePathSchema,
  kinds: z.array(ProjectKindSchema),
  frameworks: z.array(z.string()),
  launchScripts: z.array(z.string()),
});
export type WorkspacePackage = z.infer<typeof WorkspacePackageSchema>;

export const ProjectAnalysisSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  generatedAt: z.iso.datetime(),
  tool: z.object({ name: z.literal('demopilot'), version: z.string() }),
  project: z.object({
    /** Display path; the user's home directory is replaced by "~". */
    root: z.string(),
    hasPackageJson: z.boolean(),
    /** Set when the analysis targets one package of a monorepo; root is then the workspace root. */
    workspacePackage: RelativePathSchema.optional(),
    name: z.string().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
  }),
  packageManager: z.object({
    name: PackageManagerNameSchema,
    source: z.enum(['packageManager-field', 'lockfile', 'default']),
    lockfile: z.string().optional(),
  }),
  kinds: z.array(ProjectKindSchema),
  frameworks: z.array(FrameworkSchema),
  scripts: z.array(ScriptSchema),
  launchCandidates: z.array(LaunchCandidateSchema),
  dependencies: z.object({
    runtime: z.number().int().nonnegative(),
    dev: z.number().int().nonnegative(),
    installed: z.boolean(),
  }),
  environment: z.object({
    nodeEngine: z.string().optional(),
    isWorkspaceRoot: z.boolean(),
  }),
  /** Packages of a monorepo, when the analyzed directory is a workspace root. */
  workspace: z
    .object({
      source: z.enum(['pnpm-workspace.yaml', 'package.json']),
      patterns: z.array(z.string()),
      packages: z.array(WorkspacePackageSchema),
    })
    .optional(),
  /** Recognised configuration/marker files present at the project root. */
  configFiles: z.array(z.string()),
  sensitiveFiles: z.array(SensitiveFileSchema),
  warnings: z.array(z.string()),
});
export type ProjectAnalysis = z.infer<typeof ProjectAnalysisSchema>;

/* ------------------------------------------------------------------ */
/* Execution plan                                                      */
/* ------------------------------------------------------------------ */

export const ViewportSchema = z.object({
  width: z.number().int().min(320).max(3840),
  height: z.number().int().min(240).max(2160),
});
export type Viewport = z.infer<typeof ViewportSchema>;

export const RunScriptStepSchema = z.object({
  kind: z.literal('run-script'),
  id: z.string(),
  description: z.string(),
  /** Exact argv that will be spawned without a shell, e.g. ["npm", "run", "dev"]. */
  argv: z.array(z.string()).min(1),
  /** Script body from package.json that the package manager will execute. Shown for review. */
  scriptBody: z.string(),
  /** Working directory, relative to the project root. */
  cwd: RelativePathSchema,
  /** Extra environment variables set by DemoPilot (never secrets). */
  env: z.record(z.string(), z.string()),
});

export const WaitForUrlStepSchema = z.object({
  kind: z.literal('wait-for-url'),
  id: z.string(),
  description: z.string(),
  url: z.url(),
  timeoutMs: z.number().int().positive(),
});

/* ------------------------------------------------------------------ */
/* Interaction flows                                                   */
/* ------------------------------------------------------------------ */

const Selector = z.string().min(1).max(500);
const RoutePath = z
  .string()
  .regex(/^\/(?!\/)\S*$/, 'must be a path starting with a single "/"')
  .max(2000);

/** One deterministic browser action. Selectors are Playwright selectors (CSS, text=, role=…). */
export const FlowActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), selector: Selector }).strict(),
  z.object({ action: z.literal('hover'), selector: Selector }).strict(),
  z
    .object({
      action: z.literal('type'),
      selector: Selector,
      text: z.string().max(1000),
      /** Delay between keystrokes in ms, so typing is visible in the video. */
      delayMs: z.number().int().min(0).max(500).optional(),
    })
    .strict(),
  z.object({ action: z.literal('press'), key: z.string().min(1).max(50) }).strict(),
  z.object({ action: z.literal('wait'), ms: z.number().int().min(0).max(30_000) }).strict(),
  z.object({ action: z.literal('waitFor'), selector: Selector }).strict(),
  z.object({ action: z.literal('scroll'), y: z.number().int().min(-20_000).max(20_000) }).strict(),
  z.object({ action: z.literal('goto'), route: RoutePath }).strict(),
  z
    .object({
      action: z.literal('screenshot'),
      name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, 'lowercase letters, digits and dashes'),
    })
    .strict(),
]);
export type FlowAction = z.infer<typeof FlowActionSchema>;

export const FlowSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, 'lowercase letters, digits and dashes'),
    /** Route the flow starts on. */
    route: RoutePath,
    steps: z.array(FlowActionSchema).min(1).max(200),
  })
  .strict();
export type Flow = z.infer<typeof FlowSchema>;

/** Breadth-first discovery of same-origin routes by following links in the running app. */
export const DiscoverySchema = z
  .object({
    maxRoutes: z.number().int().min(1).max(100),
    maxDepth: z.number().int().min(1).max(5),
  })
  .strict();
export type Discovery = z.infer<typeof DiscoverySchema>;

/**
 * demopilot.config.json in the analyzed project. The project is untrusted, so this file
 * may only describe WHAT to record. Security settings (isolation, network) are accepted
 * on the command line only.
 */
export const ProjectConfigSchema = z
  .object({
    $schema: z.string().optional(),
    script: z.string().max(100).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    routes: z.array(RoutePath).min(1).max(50).optional(),
    viewport: ViewportSchema.optional(),
    video: z.boolean().optional(),
    startupTimeoutSeconds: z.number().positive().max(3600).optional(),
    flows: z.array(FlowSchema).max(20).optional(),
    discover: DiscoverySchema.optional(),
  })
  .strict();
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const CaptureStepSchema = z.object({
  kind: z.literal('capture'),
  id: z.string(),
  description: z.string(),
  baseUrl: z.url(),
  routes: z.array(z.string().startsWith('/')).min(1),
  viewport: ViewportSchema,
  screenshots: z.boolean(),
  video: z.boolean(),
  /** When true, the browser aborts every request to a non-loopback host. */
  blockExternalRequests: z.boolean(),
  /** Scripted interactions, run after the routes. */
  flows: z.array(FlowSchema),
  /** When set, routes are discovered at run time and captured after `routes`. */
  discover: DiscoverySchema.nullable(),
  timeoutMs: z.number().int().positive(),
});

export const TerminateStepSchema = z.object({
  kind: z.literal('terminate'),
  id: z.string(),
  description: z.string(),
  targetStepId: z.string(),
  graceMs: z.number().int().nonnegative(),
});

/** Container sandbox: the project is copied (not mounted) into a hardened container. */
export const ContainerIsolationSchema = z.object({
  mode: z.literal('container'),
  runtime: z.literal('docker'),
  /** Image pinned by digest. */
  image: z.string().regex(/@sha256:[a-f0-9]{64}$/),
  limits: z.object({
    memoryMb: z.number().int().min(256).max(65_536),
    cpus: z.number().min(0.25).max(64),
    pids: z.number().int().min(32).max(32_768),
  }),
  /** "bridge": outbound network allowed (needed to install dependencies). */
  network: z.literal('bridge'),
  /** Paths left out of the copy (relative patterns), e.g. node_modules, .git, .env files. */
  excluded: z.array(z.string()),
});
export const IsolationSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('host') }),
  ContainerIsolationSchema,
]);
export type Isolation = z.infer<typeof IsolationSchema>;
export type ContainerIsolation = z.infer<typeof ContainerIsolationSchema>;

export const PrepareSandboxStepSchema = z.object({
  kind: z.literal('prepare-sandbox'),
  id: z.string(),
  description: z.string(),
});

export const InstallDependenciesStepSchema = z.object({
  kind: z.literal('install-dependencies'),
  id: z.string(),
  description: z.string(),
  /** Exact argv executed inside the sandbox. */
  argv: z.array(z.string()).min(1),
  timeoutMs: z.number().int().positive(),
});

export const ExecutionStepSchema = z.discriminatedUnion('kind', [
  PrepareSandboxStepSchema,
  InstallDependenciesStepSchema,
  RunScriptStepSchema,
  WaitForUrlStepSchema,
  CaptureStepSchema,
  TerminateStepSchema,
]);
export type ExecutionStep = z.infer<typeof ExecutionStepSchema>;
export type RunScriptStep = z.infer<typeof RunScriptStepSchema>;
export type WaitForUrlStep = z.infer<typeof WaitForUrlStepSchema>;
export type CaptureStep = z.infer<typeof CaptureStepSchema>;
export type TerminateStep = z.infer<typeof TerminateStepSchema>;
export type PrepareSandboxStep = z.infer<typeof PrepareSandboxStepSchema>;
export type InstallDependenciesStep = z.infer<typeof InstallDependenciesStepSchema>;

export const ExecutionPlanSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** sha256 of the plan content (excluding generatedAt). Changes whenever anything executable changes. */
  planId: z.string().regex(/^[a-f0-9]{64}$/),
  generatedAt: z.iso.datetime(),
  projectRoot: z.string(),
  /** Where the project's code runs. "host" means NO isolation. */
  isolation: IsolationSchema,
  steps: z.array(ExecutionStepSchema).min(1),
  /** Facts the user must understand before approving, e.g. "This runs arbitrary code from package.json". */
  risks: z.array(z.string()),
  requiresApproval: z.literal(true),
});
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;

/* ------------------------------------------------------------------ */
/* Run manifest                                                        */
/* ------------------------------------------------------------------ */

export const ArtifactKindSchema = z.enum([
  'project-analysis',
  'execution-plan',
  'screenshot',
  'video',
  'app-log',
  'discovered-routes',
  'capture-timeline',
  'storyboard',
  'composed-video',
  'contact-sheet',
  'qa-report',
  'narration-script',
  'narration-audio',
  'soundtrack',
  'subtitles',
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ArtifactSchema = z.object({
  kind: ArtifactKindSchema,
  /** Path relative to the run directory. */
  path: z.string(),
  bytes: z.number().int().nonnegative(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const StageRecordSchema = z.object({
  id: StageIdSchema,
  status: StageStatusSchema,
  startedAt: z.iso.datetime().optional(),
  finishedAt: z.iso.datetime().optional(),
  durationMs: z.number().nonnegative().optional(),
  message: z.string().optional(),
});
export type StageRecord = z.infer<typeof StageRecordSchema>;

export const RunManifestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: z.string(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  status: z.enum(['running', 'succeeded', 'failed', 'rejected']),
  projectRoot: z.string(),
  planId: z.string().optional(),
  stages: z.array(StageRecordSchema),
  artifacts: z.array(ArtifactSchema),
  error: z.string().optional(),
});
export type RunManifest = z.infer<typeof RunManifestSchema>;

// ---------------------------------------------------------------------------
// AI: feature identification
// ---------------------------------------------------------------------------

export const AiProviderIdSchema = z.enum(['anthropic', 'openai', 'gemini', 'ollama']);
export type AiProviderId = z.infer<typeof AiProviderIdSchema>;

/** A same-origin path suggested by a model. Never a URL: no scheme, no host. */
const SuggestedRouteSchema = z
  .string()
  .max(200)
  .regex(/^\/(?!\/)[^\s\\]*$/, 'must be a path starting with a single "/"');

/**
 * What a model must return for feature identification. Every field is required (no
 * optionals) so the same schema works with strict structured-output modes.
 */
export const ModelFeatureOutputSchema = z.object({
  audience: z.string().max(300),
  features: z
    .array(
      z.object({
        name: z.string().min(1).max(80),
        summary: z.string().max(400),
        userValue: z.string().max(400),
        evidence: z.array(z.string().max(300)).max(5),
        suggestedRoutes: z.array(SuggestedRouteSchema).max(5),
        confidence: z.enum(['low', 'medium', 'high']),
      }),
    )
    .max(12),
});
export type ModelFeatureOutput = z.infer<typeof ModelFeatureOutputSchema>;

/** Record of one untrusted document that was sent to a model. */
export const ModelInputRecordSchema = z.object({
  source: z.string(),
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  redactions: z.number().int().nonnegative(),
});
export type ModelInputRecord = z.infer<typeof ModelInputRecordSchema>;

export const FeatureReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  generatedAt: z.iso.datetime(),
  tool: z.object({ name: z.literal('demopilot'), version: z.string() }),
  projectRoot: z.string(),
  model: z.object({
    provider: AiProviderIdSchema,
    model: z.string(),
    endpoint: z.string(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
  }),
  /** Untrusted documents the model saw (after redaction and truncation). */
  inputs: z.array(ModelInputRecordSchema),
  audience: z.string(),
  features: ModelFeatureOutputSchema.shape.features,
  warnings: z.array(z.string()),
});
export type FeatureReport = z.infer<typeof FeatureReportSchema>;

// ---------------------------------------------------------------------------
// Composition: capture timeline, storyboard, QA
// ---------------------------------------------------------------------------

/** When each captured route/flow is on screen in the session recording. */
export const TimelineSegmentSchema = z.object({
  kind: z.enum(['route', 'flow']),
  /** Route path, or flow name for flows. */
  label: z.string().max(200),
  route: z.string().max(2048),
  title: z.string().max(500),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  /** Screenshots taken during the segment, relative to the run directory. */
  screenshots: z.array(RelativePathSchema),
});
export type TimelineSegment = z.infer<typeof TimelineSegmentSchema>;

export const CaptureTimelineSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** Session recording, relative to the run directory; null when video was off. */
  video: RelativePathSchema.nullable(),
  viewport: ViewportSchema,
  segments: z.array(TimelineSegmentSchema),
});
export type CaptureTimeline = z.infer<typeof CaptureTimelineSchema>;

/**
 * Beat purposes (editorial rules contributed by Curio Thread Studio): every beat must
 * move the viewer's question forward, or it is cut.
 */
export const BeatPurposeSchema = z.enum(['HOOK', 'SETUP', 'REHOOK', 'REVEAL', 'PAYOFF', 'LOOP']);
export type BeatPurpose = z.infer<typeof BeatPurposeSchema>;

/**
 * cut, fade, zoomin, circleopen and dissolve are FFmpeg xfade transitions. noise-dissolve,
 * zoom-warp and lens are WebGL shader transitions (Curio Thread Studio originals); each
 * falls back to an xfade transition when WebGL is unavailable.
 */
export const TransitionSchema = z.enum([
  'cut',
  'fade',
  'zoomin',
  'circleopen',
  'dissolve',
  'noise-dissolve',
  'zoom-warp',
  'lens',
]);
export type Transition = z.infer<typeof TransitionSchema>;

export const BeatVisualSchema = z.discriminatedUnion('type', [
  /** Full-frame text card rendered by DemoPilot. */
  z.object({ type: z.literal('card'), title: z.string().max(80), subtitle: z.string().max(160) }),
  /** A span of the session recording, optionally sped up. */
  z.object({
    type: z.literal('clip'),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    speed: z.number().min(0.5).max(3),
    /**
     * Which part of a recording taller than its box to show: `scroll` (default) holds on
     * the top, then scrolls down; `top`, `center` and `bottom` hold on that part.
     */
    focus: z.enum(['scroll', 'top', 'center', 'bottom']).optional(),
  }),
  /** A screenshot from the run, shown with a slow push-in. */
  z.object({ type: z.literal('still'), path: RelativePathSchema }),
]);
export type BeatVisual = z.infer<typeof BeatVisualSchema>;

export const BeatSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  purpose: BeatPurposeSchema,
  durationMs: z.number().int().min(500).max(20_000),
  /** On-screen caption; empty for none. Kept short so it fits two lines. */
  caption: z.string().max(90),
  visual: BeatVisualSchema,
  /** How this beat starts. Hard cut by default; transitions are earned on reveals. */
  transitionIn: TransitionSchema,
  /** Words spoken over this beat. Omitted or empty: no voice on this beat. */
  narration: z.string().max(300).optional(),
});
export type Beat = z.infer<typeof BeatSchema>;

/** Local speech engines DemoPilot can drive. */
export const VoiceEngineIdSchema = z.enum(['kokoro', 'say', 'espeak-ng']);
export type VoiceEngineId = z.infer<typeof VoiceEngineIdSchema>;

/** narration.json: what was spoken, by which local engine, and when. */
export const NarrationScriptSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  generatedAt: z.iso.datetime(),
  engine: z.object({ id: VoiceEngineIdSchema, voice: z.string(), version: z.string().optional() }),
  lines: z.array(
    z.object({
      beat: z.string(),
      text: z.string().max(300),
      /** Position in the final video. */
      startMs: z.number().int().nonnegative(),
      /** Spoken length after any tempo change. */
      durationMs: z.number().int().positive(),
      /** 1 = natural pace; above 1 the line was sped up to fit its beat. */
      tempo: z.number().min(1).max(1.5),
    }),
  ),
  /** Loudness of the final soundtrack. */
  loudness: z.object({ integratedLufs: z.number(), truePeakDb: z.number() }),
  /** The voice-only stem (normalised), relative to the run directory. */
  audio: RelativePathSchema,
  /** The final mix muxed under the video: voice, ducked music, transition sounds. */
  soundtrack: RelativePathSchema,
  music: z.enum(['none', 'generated', 'file']),
  transitionSounds: z.number().int().nonnegative(),
  subtitles: z.array(RelativePathSchema),
});
export type NarrationScript = z.infer<typeof NarrationScriptSchema>;

export const StoryboardSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  generatedAt: z.iso.datetime(),
  tool: z.object({ name: z.literal('demopilot'), version: z.string() }),
  runId: z.string(),
  title: z.string().max(80),
  /** One sentence: what the viewer will know at the end. */
  promise: z.string().max(200),
  beats: z.array(BeatSchema).min(1).max(40),
});
export type Storyboard = z.infer<typeof StoryboardSchema>;

export const StoryboardIssueSchema = z.object({
  severity: z.enum(['error', 'warning']),
  beat: z.string().optional(),
  rule: z.string(),
  message: z.string(),
});
export type StoryboardIssue = z.infer<typeof StoryboardIssueSchema>;

export const VideoFormatSchema = z.enum(['landscape', 'vertical']);
export type VideoFormat = z.infer<typeof VideoFormatSchema>;

export const QaReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  generatedAt: z.iso.datetime(),
  storyboardIssues: z.array(StoryboardIssueSchema),
  videos: z.array(
    z.object({
      format: VideoFormatSchema,
      path: RelativePathSchema,
      contactSheet: RelativePathSchema,
      width: z.number().int(),
      height: z.number().int(),
      durationMs: z.number().int(),
      expectedDurationMs: z.number().int(),
      checks: z.array(z.object({ name: z.string(), passed: z.boolean(), detail: z.string() })),
    }),
  ),
  passed: z.boolean(),
});
export type QaReport = z.infer<typeof QaReportSchema>;
