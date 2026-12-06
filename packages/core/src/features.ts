import { join } from 'node:path';
import {
  FeatureReportSchema,
  ModelFeatureOutputSchema,
  SCHEMA_VERSION,
  type FeatureReport,
  type ProjectAnalysis,
} from '@demopilot/contracts';
import { redactValue } from '@demopilot/logger';
import {
  FileTooLargeError,
  listDir,
  readRegularFile,
  sensitiveFileReason,
} from '@demopilot/project-analyzer';
import {
  generateStructured,
  prepareDocument,
  renderUntrusted,
  untrustedDataRule,
  type ModelProvider,
  type PreparedDocument,
} from './ai/model.js';

const README = /^readme(?:\.(?:md|markdown|mdx|txt|rst))?$/i;
const MAX_README_BYTES = 24 * 1024;
const MAX_ANALYSIS_BYTES = 16 * 1024;

export interface FeatureInputs {
  readonly documents: readonly PreparedDocument[];
  readonly warnings: readonly string[];
}

async function findReadme(dir: string): Promise<string | undefined> {
  const entries = await listDir(dir).catch(() => []);
  return entries
    .filter((e) => e.isFile && README.test(e.name) && !sensitiveFileReason(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.length - b.length)[0];
}

/**
 * Collect exactly what would be sent to a model: a summary of the static analysis and
 * the README (of the workspace package if one was selected). Nothing else from the
 * project is read. Secrets are redacted and sizes capped before anything leaves.
 */
export async function collectFeatureInputs(
  projectRoot: string,
  analysis: ProjectAnalysis,
): Promise<FeatureInputs> {
  const warnings: string[] = [];
  const summary = {
    name: analysis.project.name,
    description: analysis.project.description,
    workspacePackage: analysis.project.workspacePackage,
    kinds: analysis.kinds,
    frameworks: analysis.frameworks.map((f) => f.name),
    scripts: analysis.scripts,
    launchCandidates: analysis.launchCandidates.map((c) => c.script),
    configFiles: analysis.configFiles,
    workspacePackages: analysis.workspace?.packages.map((p) => ({
      name: p.name,
      path: p.path,
      kinds: p.kinds,
    })),
  };
  const documents = [
    prepareDocument('project-analysis.json', JSON.stringify(summary, null, 2), MAX_ANALYSIS_BYTES),
  ];

  const dirs = analysis.project.workspacePackage
    ? [join(projectRoot, analysis.project.workspacePackage), projectRoot]
    : [projectRoot];
  for (const dir of dirs) {
    const name = await findReadme(dir);
    if (!name) continue;
    const rel = dir === projectRoot ? name : `${analysis.project.workspacePackage ?? ''}/${name}`;
    try {
      // Read with a 1 MiB ceiling, then cap what is sent.
      const text = await readRegularFile(join(dir, name));
      if (text !== undefined) documents.push(prepareDocument(rel, text, MAX_README_BYTES));
    } catch (error) {
      if (!(error instanceof FileTooLargeError)) throw error;
      warnings.push(`${rel} is larger than 1 MiB and was not read.`);
    }
    break;
  }
  if (documents.length === 1) warnings.push('No README found; only the static analysis is sent.');
  for (const d of documents) {
    if (d.record.truncated) warnings.push(`${d.source} was truncated to ${d.record.bytes} bytes.`);
    if (d.record.redactions > 0) {
      warnings.push(`${d.record.redactions} secret-like value(s) in ${d.source} were redacted.`);
    }
  }
  return { documents, warnings };
}

const SYSTEM = [
  'You are the product analyst of DemoPilot, a tool that records demo videos of software projects.',
  'Identify the features of the project that are worth showing in a short product demo, ranked by value to a user.',
  'Base every claim on the provided material and cite it in "evidence" (e.g. "README: Quick start section").',
  'Use "low" confidence for guesses. Suggest routes only when the material names concrete paths of the running app, as paths starting with "/".',
  'Return only JSON matching the provided schema.',
].join(' ');

/** Run feature identification with one model call (plus one retry on invalid output). */
export async function identifyFeatures(options: {
  readonly projectRoot: string;
  readonly displayRoot: string;
  readonly inputs: FeatureInputs;
  readonly provider: ModelProvider;
  readonly toolVersion: string;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
}): Promise<FeatureReport> {
  const { text, tag } = renderUntrusted(options.inputs.documents);
  const result = await generateStructured({
    provider: options.provider,
    system: `${SYSTEM}\n\n${untrustedDataRule(tag)}`,
    prompt: `List the demo-worthy features of this project (at most 12).\n\n${text}`,
    schema: ModelFeatureOutputSchema,
    schemaName: 'feature_report',
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // Model output is shown and persisted, so it gets the same redaction as logs.
  const output = redactValue(result.value) as typeof result.value;
  const warnings = [...options.inputs.warnings];
  if (result.attempts > 1) warnings.push(`The model needed ${result.attempts} attempts.`);
  return FeatureReportSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    tool: { name: 'demopilot', version: options.toolVersion },
    projectRoot: options.displayRoot,
    model: {
      provider: options.provider.id,
      model: options.provider.model,
      endpoint: options.provider.endpoint,
      ...(result.usage
        ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens }
        : {}),
    },
    inputs: options.inputs.documents.map((d) => d.record),
    audience: output.audience,
    features: output.features,
    warnings,
  });
}
