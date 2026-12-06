import { join } from 'node:path';
import type { WorkspacePackage } from '@demopilot/contracts';
import { detectFrameworks, deriveKinds } from './detectors.js';
import { listDir, readRegularFile } from './fs-utils.js';
import { findLaunchCandidates } from './launch.js';
import { parsePackageJson, type PackageJsonInfo } from './package-json.js';

const MAX_PACKAGES = 200;
const MAX_GLOBSTAR_DEPTH = 4;
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.turbo']);

/**
 * Minimal reader for the `packages:` list of pnpm-workspace.yaml. Only the list form
 * pnpm documents is supported; anything else yields no patterns (analyzeProject then warns).
 */
export function parsePnpmWorkspaceYaml(text: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const item = /^\s+-\s*(.+?)\s*$/.exec(line);
    if (item?.[1]) {
      patterns.push(item[1].replace(/^(['"])(.*)\1$/, '$2'));
    } else if (/^\S/.test(line)) {
      inPackages = false; // next top-level key
    }
  }
  return patterns.slice(0, 100);
}

function segmentRegex(segment: string): RegExp {
  const escaped = segment
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

/** Directories (relative paths) under root matching one workspace glob. Symlinks are not followed. */
async function expand(root: string, pattern: string): Promise<string[]> {
  const segments = pattern.replace(/^\.\//, '').replace(/\/+$/, '').split('/').filter(Boolean);
  if (segments.some((s) => s === '..')) return [];
  const results: string[] = [];
  const walk = async (rel: string, index: number, starDepth: number): Promise<void> => {
    if (results.length > MAX_PACKAGES) return;
    if (index === segments.length) {
      results.push(rel || '.');
      return;
    }
    const segment = segments[index] ?? '';
    const dirs = (await listDir(join(root, rel))).filter(
      (e) => e.isDirectory && !e.isSymlink && !SKIP.has(e.name),
    );
    if (segment === '**') {
      await walk(rel, index + 1, starDepth); // ** matches zero directories
      if (starDepth >= MAX_GLOBSTAR_DEPTH) return;
      for (const d of dirs) await walk(rel ? `${rel}/${d.name}` : d.name, index, starDepth + 1);
      return;
    }
    const re = segmentRegex(segment);
    for (const d of dirs)
      if (re.test(d.name)) await walk(rel ? `${rel}/${d.name}` : d.name, index + 1, starDepth);
  };
  await walk('', 0, 0);
  return results;
}

async function readPackage(dir: string, warnings: string[]): Promise<PackageJsonInfo | undefined> {
  const text = await readRegularFile(join(dir, 'package.json')).catch(() => undefined);
  return text === undefined ? undefined : parsePackageJson(text, warnings);
}

/** Expand workspace patterns into packages and classify each one statically. */
export async function findWorkspacePackages(
  root: string,
  patterns: readonly string[],
): Promise<WorkspacePackage[]> {
  const include = new Set<string>();
  const exclude = new Set<string>();
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    for (const path of await expand(root, negated ? pattern.slice(1) : pattern))
      (negated ? exclude : include).add(path);
  }
  const packages: WorkspacePackage[] = [];
  for (const path of [...include].filter((p) => !exclude.has(p) && p !== '.').sort()) {
    if (packages.length >= MAX_PACKAGES) break;
    const dir = join(root, path);
    const ignoredWarnings: string[] = [];
    const pkg = await readPackage(dir, ignoredWarnings);
    if (!pkg) continue;
    const entries = await listDir(dir);
    const rootFiles = new Set(entries.filter((e) => e.isFile).map((e) => e.name));
    const deps = new Map([
      ...Object.entries(pkg.peerDependencies),
      ...Object.entries(pkg.devDependencies),
      ...Object.entries(pkg.dependencies),
    ]);
    const hasPublicIndexHtml = rootFiles.has('index.html');
    const frameworks = detectFrameworks({ pkg, deps, rootFiles, hasPublicIndexHtml });
    packages.push({
      ...(pkg.name !== undefined ? { name: pkg.name } : {}),
      path,
      kinds: deriveKinds(frameworks, pkg),
      frameworks: frameworks.map((f) => f.name),
      launchScripts: findLaunchCandidates(pkg.scripts, frameworks).map((c) => c.script),
    });
  }
  return packages;
}

/** Find a package by name or by path (normalised). */
export function selectWorkspacePackage(
  packages: readonly WorkspacePackage[],
  selector: string,
): WorkspacePackage | undefined {
  const normalized = selector.replace(/^\.\//, '').replace(/\/+$/, '');
  return packages.find((p) => p.name === selector || p.path === normalized);
}
