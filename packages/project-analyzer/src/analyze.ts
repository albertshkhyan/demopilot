import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ProjectAnalysisSchema, SCHEMA_VERSION, type ProjectAnalysis } from '@demopilot/contracts';
import { detectFrameworks, deriveKinds } from './detectors.js';
import { FileTooLargeError, isDirectory, listDir, readRegularFile } from './fs-utils.js';
import { findLaunchCandidates } from './launch.js';
import { optional, parsePackageJson, type PackageJsonInfo } from './package-json.js';
import { detectPackageManager } from './package-manager.js';
import { findSensitiveFiles } from './sensitive.js';
import {
  findWorkspacePackages,
  parsePnpmWorkspaceYaml,
  selectWorkspacePackage,
} from './workspace.js';

export class AnalysisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnalysisError';
  }
}

export interface AnalyzeOptions {
  /** DemoPilot version recorded in the report. */
  readonly toolVersion: string;
  readonly now?: () => Date;
  /**
   * Analyze one package of a monorepo (name or workspace-relative path). The directory
   * passed to analyzeProject must be the workspace root; the package must be listed by it.
   */
  readonly workspacePackage?: string;
}

/** Root-level files that tell us something about the project. Names only; contents are not read. */
const KNOWN_CONFIG_FILE =
  /^(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|pnpm-workspace\.yaml|turbo\.json|nx\.json|lerna\.json|(?:next|nuxt|vite|vitest|astro|svelte|remix|react-router|tailwind|postcss|webpack|rollup|metro|babel|playwright)\.config\.[cm]?[jt]s|angular\.json|app\.json|app\.config\.[jt]s|eas\.json|Dockerfile|docker-compose\.ya?ml|compose\.ya?ml|Cargo\.toml|go\.mod|pyproject\.toml|requirements\.txt|Gemfile|pom\.xml|build\.gradle(?:\.kts)?|Podfile|Package\.swift|deno\.jsonc?|bunfig\.toml|vercel\.json|netlify\.toml|\.nvmrc|\.node-version|demopilot\.config\.json)$/;

/** Replace the home directory with "~" so reports can be shared without exposing usernames. */
export function displayPath(absolutePath: string): string {
  const home = homedir();
  return home.length > 1 && absolutePath.startsWith(home)
    ? '~' + absolutePath.slice(home.length)
    : absolutePath;
}

/**
 * Statically analyze a local project. Reads a bounded set of files, never executes
 * project code, never follows symlinks, and never reads files flagged as sensitive.
 */
export async function analyzeProject(
  projectDir: string,
  options: AnalyzeOptions,
): Promise<ProjectAnalysis> {
  const root = resolve(projectDir);
  if (!isAbsolute(root) || !(await isDirectory(root))) {
    throw new AnalysisError(`Not a directory: ${displayPath(root)}`);
  }
  if (options.workspacePackage !== undefined) {
    return analyzeWorkspacePackage(root, options.workspacePackage, options);
  }

  const warnings: string[] = [];
  const entries = await listDir(root);
  const rootFiles = new Set(entries.filter((e) => e.isFile).map((e) => e.name));
  const rootDirs = new Set(entries.filter((e) => e.isDirectory).map((e) => e.name));

  let pkg: PackageJsonInfo | undefined;
  try {
    const text = await readRegularFile(join(root, 'package.json'));
    if (text !== undefined) pkg = parsePackageJson(text, warnings);
  } catch (error) {
    if (!(error instanceof FileTooLargeError)) throw error;
    warnings.push('package.json is larger than 1 MiB and was not read.');
  }
  if (!rootFiles.has('package.json')) {
    warnings.push(
      'No package.json found. This version analyzes Node.js/JavaScript projects only; other ecosystems are reported by marker files.',
    );
  }

  const deps = new Map<string, string>([
    ...Object.entries(pkg?.peerDependencies ?? {}),
    ...Object.entries(pkg?.devDependencies ?? {}),
    ...Object.entries(pkg?.dependencies ?? {}),
  ]);
  const hasPublicIndexHtml =
    rootFiles.has('index.html') ||
    (rootDirs.has('public') &&
      (await stat(join(root, 'public', 'index.html')).catch(() => undefined))?.isFile() === true);

  const frameworks = detectFrameworks({ pkg, deps, rootFiles, hasPublicIndexHtml });
  const scripts = pkg?.scripts ?? {};
  const runtimeCount = Object.keys(pkg?.dependencies ?? {}).length;
  const devCount = Object.keys(pkg?.devDependencies ?? {}).length;
  const installed = runtimeCount + devCount === 0 || rootDirs.has('node_modules');
  const isWorkspaceRoot = rootFiles.has('pnpm-workspace.yaml') || (pkg?.hasWorkspaces ?? false);

  if (!installed) {
    warnings.push(
      'Dependencies are not installed (no node_modules). DemoPilot never installs dependencies automatically.',
    );
  }
  let workspace: ProjectAnalysis['workspace'];
  if (isWorkspaceRoot) {
    const yaml = rootFiles.has('pnpm-workspace.yaml')
      ? await readRegularFile(join(root, 'pnpm-workspace.yaml')).catch(() => undefined)
      : undefined;
    const patterns =
      yaml !== undefined ? parsePnpmWorkspaceYaml(yaml) : [...(pkg?.workspacePatterns ?? [])];
    if (patterns.length === 0) {
      warnings.push(
        'No workspace package patterns could be read (only the "packages:" list form is supported).',
      );
    }
    const packages = await findWorkspacePackages(root, patterns);
    workspace = {
      source: yaml !== undefined ? 'pnpm-workspace.yaml' : 'package.json',
      patterns,
      packages,
    };
    // Suggest a web app first: that is what DemoPilot can record today.
    const launchable = packages
      .filter((p) => p.launchScripts.length > 0)
      .sort((a, b) => Number(b.kinds.includes('web-app')) - Number(a.kinds.includes('web-app')));
    warnings.push(
      launchable.length > 0
        ? `This is a monorepo/workspace root with ${packages.length} package(s). Choose one to launch with --package, e.g. --package ${launchable[0]?.path ?? ''}.`
        : `This is a monorepo/workspace root with ${packages.length} package(s), none with a launch script.`,
    );
  }
  if (Object.keys(scripts).length === 0 && pkg) warnings.push('package.json defines no scripts.');

  const sensitive = await findSensitiveFiles(root);
  if (sensitive.truncated)
    warnings.push('Sensitive-file scan stopped early: the project tree is very large.');
  if (sensitive.files.length > 0) {
    warnings.push(
      `${sensitive.files.length} potentially sensitive file(s) found. Their contents were not read. Make sure the app you record does not display secrets.`,
    );
  }

  const analysis: ProjectAnalysis = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    tool: { name: 'demopilot', version: options.toolVersion },
    project: {
      root: displayPath(root),
      hasPackageJson: pkg !== undefined,
      ...optional('name', pkg?.name),
      ...optional('version', pkg?.version),
      ...optional('description', pkg?.description),
    },
    packageManager: detectPackageManager(rootFiles, pkg?.packageManager),
    kinds: deriveKinds(frameworks, pkg),
    frameworks,
    scripts: Object.entries(scripts).map(([name, command]) => ({ name, command })),
    launchCandidates: findLaunchCandidates(scripts, frameworks),
    dependencies: { runtime: runtimeCount, dev: devCount, installed },
    environment: { ...optional('nodeEngine', pkg?.nodeEngine), isWorkspaceRoot },
    ...(workspace ? { workspace } : {}),
    configFiles: [...rootFiles].filter((f) => KNOWN_CONFIG_FILE.test(f)).sort(),
    sensitiveFiles: sensitive.files,
    warnings,
  };
  // Validate our own output: a contract violation here is a DemoPilot bug.
  return ProjectAnalysisSchema.parse(analysis);
}

/**
 * Analysis of one monorepo package. Frameworks, scripts and launch candidates come from
 * the package; the package manager, install state and sensitive files from the workspace
 * root (which is what gets copied into a sandbox and where dependencies are installed).
 */
async function analyzeWorkspacePackage(
  root: string,
  selector: string,
  options: AnalyzeOptions,
): Promise<ProjectAnalysis> {
  const rootOptions: AnalyzeOptions = {
    toolVersion: options.toolVersion,
    ...(options.now ? { now: options.now } : {}),
  };
  const rootAnalysis = await analyzeProject(root, rootOptions);
  if (!rootAnalysis.workspace) {
    throw new AnalysisError(
      `${displayPath(root)} is not a monorepo/workspace root, so --package cannot be used.`,
    );
  }
  const selected = selectWorkspacePackage(rootAnalysis.workspace.packages, selector);
  if (!selected) {
    const available =
      rootAnalysis.workspace.packages.map((p) => p.name ?? p.path).join(', ') || 'none';
    throw new AnalysisError(`No workspace package "${selector}". Available: ${available}.`);
  }
  const pkgAnalysis = await analyzeProject(join(root, selected.path), rootOptions);
  const installed = pkgAnalysis.dependencies.installed || rootAnalysis.dependencies.installed;
  return ProjectAnalysisSchema.parse({
    ...pkgAnalysis,
    project: {
      ...pkgAnalysis.project,
      root: rootAnalysis.project.root,
      workspacePackage: selected.path,
    },
    packageManager: rootAnalysis.packageManager,
    dependencies: { ...pkgAnalysis.dependencies, installed },
    environment: { ...pkgAnalysis.environment, isWorkspaceRoot: false },
    sensitiveFiles: rootAnalysis.sensitiveFiles,
    warnings: [
      `Analyzing workspace package ${selected.path}${selected.name ? ` (${selected.name})` : ''}; scripts run in that directory.`,
      ...pkgAnalysis.warnings.filter(
        (w) => !(installed && w.startsWith('Dependencies are not installed')),
      ),
    ],
  });
}
