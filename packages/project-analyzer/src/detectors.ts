import type { Confidence, Framework, ProjectKind } from '@demopilot/contracts';
import type { PackageJsonInfo } from './package-json.js';

export interface DetectionContext {
  readonly pkg: PackageJsonInfo | undefined;
  /** Merged runtime, dev and peer dependencies: name -> version range. */
  readonly deps: ReadonlyMap<string, string>;
  readonly rootFiles: ReadonlySet<string>;
  readonly hasPublicIndexHtml: boolean;
}

/**
 * A framework detector is the smallest unit of the adapter architecture: it recognises
 * one technology from static evidence only. Detectors never execute project code.
 */
export interface FrameworkDetector {
  readonly id: string;
  readonly name: string;
  detect(ctx: DetectionContext): Framework | undefined;
}

function byDependency(
  id: string,
  name: string,
  kind: ProjectKind,
  depNames: readonly string[],
  options: { defaultPort?: number; configPrefix?: string; confidence?: Confidence } = {},
): FrameworkDetector {
  return {
    id,
    name,
    detect(ctx) {
      const dep = depNames.find((d) => ctx.deps.has(d));
      if (!dep) return undefined;
      const evidence = [`dependency: ${dep}@${ctx.deps.get(dep) ?? '?'}`];
      const prefix = options.configPrefix;
      if (prefix) {
        for (const f of ctx.rootFiles) if (f.startsWith(prefix)) evidence.push(`config file: ${f}`);
      }
      return {
        id,
        name,
        kind,
        confidence: options.confidence ?? 'high',
        evidence,
        ...(options.defaultPort ? { defaultPort: options.defaultPort } : {}),
      };
    },
  };
}

const NODE_FILE_SCRIPT = /^\s*node\s+(?:--[\w-]+(?:=\S+)?\s+)*\.?\/?[\w./-]+\.(?:m?js|cjs)\b/;

/** Ordered: more specific frameworks first. */
export const FRAMEWORK_DETECTORS: readonly FrameworkDetector[] = [
  byDependency('expo', 'Expo', 'mobile-app', ['expo'], { defaultPort: 8081 }),
  byDependency('react-native', 'React Native', 'mobile-app', ['react-native'], {
    defaultPort: 8081,
  }),
  {
    // An Expo app with react-native-web also serves a web build from its dev server, so it
    // can be captured in the browser while native capture is still planned.
    id: 'expo-web',
    name: 'Expo for web (react-native-web)',
    detect(ctx) {
      if (!ctx.deps.has('expo') || !ctx.deps.has('react-native-web')) return undefined;
      return {
        id: 'expo-web',
        name: 'Expo for web (react-native-web)',
        kind: 'web-app',
        confidence: 'high',
        evidence: [
          `dependency: expo@${ctx.deps.get('expo') ?? '?'}`,
          `dependency: react-native-web@${ctx.deps.get('react-native-web') ?? '?'}`,
        ],
        defaultPort: 8081,
      };
    },
  },
  byDependency('nextjs', 'Next.js', 'web-app', ['next'], {
    defaultPort: 3000,
    configPrefix: 'next.config.',
  }),
  byDependency('nuxt', 'Nuxt', 'web-app', ['nuxt'], {
    defaultPort: 3000,
    configPrefix: 'nuxt.config.',
  }),
  byDependency('sveltekit', 'SvelteKit', 'web-app', ['@sveltejs/kit'], {
    defaultPort: 5173,
    configPrefix: 'svelte.config.',
  }),
  byDependency('astro', 'Astro', 'web-app', ['astro'], {
    defaultPort: 4321,
    configPrefix: 'astro.config.',
  }),
  byDependency(
    'react-router',
    'React Router (framework mode) / Remix',
    'web-app',
    ['@react-router/dev', '@remix-run/dev'],
    { defaultPort: 5173 },
  ),
  byDependency('angular', 'Angular', 'web-app', ['@angular/core'], {
    defaultPort: 4200,
    configPrefix: 'angular.json',
  }),
  byDependency('create-react-app', 'Create React App', 'web-app', ['react-scripts'], {
    defaultPort: 3000,
  }),
  byDependency('vite', 'Vite', 'web-app', ['vite'], {
    defaultPort: 5173,
    configPrefix: 'vite.config.',
  }),
  byDependency('mcp-server', 'Model Context Protocol server', 'mcp-server', [
    '@modelcontextprotocol/sdk',
  ]),
  byDependency('nestjs', 'NestJS', 'backend-service', ['@nestjs/core'], { defaultPort: 3000 }),
  byDependency('express', 'Express', 'backend-service', ['express'], { confidence: 'medium' }),
  byDependency('fastify', 'Fastify', 'backend-service', ['fastify'], { confidence: 'medium' }),
  byDependency('hono', 'Hono', 'backend-service', ['hono'], { confidence: 'medium' }),
  byDependency('koa', 'Koa', 'backend-service', ['koa'], { confidence: 'medium' }),
  byDependency('react', 'React', 'web-app', ['react'], { confidence: 'low' }),
  {
    id: 'node-http-server',
    name: 'Node.js server script (heuristic)',
    detect(ctx) {
      const scripts = ctx.pkg?.scripts ?? {};
      const entry = ['dev', 'start'].find((s) => NODE_FILE_SCRIPT.test(scripts[s] ?? ''));
      if (!entry) return undefined;
      const evidence = [`script "${entry}" runs a Node.js file directly`];
      if (ctx.hasPublicIndexHtml) evidence.push('static HTML entry point found');
      return {
        id: 'node-http-server',
        name: 'Node.js server script (heuristic)',
        kind: ctx.hasPublicIndexHtml ? 'web-app' : 'backend-service',
        confidence: 'low',
        evidence,
      };
    },
  },
  {
    id: 'node-cli',
    name: 'Node.js command-line tool',
    detect(ctx) {
      return ctx.pkg?.hasBin
        ? {
            id: 'node-cli',
            name: 'Node.js command-line tool',
            kind: 'cli',
            confidence: 'high',
            evidence: ['package.json declares "bin"'],
          }
        : undefined;
    },
  },
];

/** React is reported only when no more specific React-based framework was found. */
const SUPERSEDES_REACT = new Set([
  'nextjs',
  'react-router',
  'create-react-app',
  'expo',
  'expo-web',
  'react-native',
  'vite',
]);

export function detectFrameworks(ctx: DetectionContext): Framework[] {
  const found: Framework[] = [];
  for (const detector of FRAMEWORK_DETECTORS) {
    const result = detector.detect(ctx);
    if (result) found.push(result);
  }
  const hasReactFramework = found.some((f) => SUPERSEDES_REACT.has(f.id));
  // The heuristic detector is only useful when nothing concrete was found.
  const hasConcrete = found.some((f) => f.id !== 'node-http-server' && f.id !== 'node-cli');
  return found.filter(
    (f) =>
      !(f.id === 'react' && hasReactFramework) && !(f.id === 'node-http-server' && hasConcrete),
  );
}

export function deriveKinds(
  frameworks: readonly Framework[],
  pkg: PackageJsonInfo | undefined,
): ProjectKind[] {
  const kinds = new Set<ProjectKind>(frameworks.map((f) => f.kind));
  if (kinds.size === 0 && pkg?.hasEntryPoint) kinds.add('library');
  if (kinds.size === 0) kinds.add('unknown');
  return [...kinds];
}
