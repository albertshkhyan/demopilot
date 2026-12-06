import type { Framework, LaunchCandidate } from '@demopilot/contracts';

const SCRIPT_PURPOSES: ReadonlyArray<readonly [string, LaunchCandidate['purpose']]> = [
  ['dev', 'dev'],
  ['develop', 'dev'],
  ['start', 'start'],
  ['serve', 'serve'],
  ['preview', 'preview'],
];

const PORT_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)--port[=\s]+(\d{2,5})\b/,
  /(?:^|\s)-p[=\s]+(\d{2,5})\b/,
  /\bPORT=(\d{2,5})\b/,
];

/** Infer a port from a script body. Purely textual: the script is never executed. */
export function inferPortFromScript(command: string): number | undefined {
  for (const pattern of PORT_PATTERNS) {
    const match = command.match(pattern)?.[1];
    if (match) {
      const port = Number(match);
      if (port > 0 && port < 65536) return port;
    }
  }
  return undefined;
}

export function findLaunchCandidates(
  scripts: Readonly<Record<string, string>>,
  frameworks: readonly Framework[],
): LaunchCandidate[] {
  const frameworkPort = frameworks.find((f) => f.defaultPort !== undefined)?.defaultPort;
  const candidates: LaunchCandidate[] = [];
  for (const [script, purpose] of SCRIPT_PURPOSES) {
    const body = scripts[script];
    if (body === undefined) continue;
    const scriptPort = inferPortFromScript(body);
    const inferredPort = scriptPort ?? frameworkPort;
    const portNote =
      scriptPort !== undefined
        ? `port ${scriptPort} declared in the script`
        : frameworkPort !== undefined
          ? `framework default port ${frameworkPort}`
          : 'no port could be inferred';
    candidates.push({
      script,
      purpose,
      confidence: purpose === 'dev' ? 'high' : purpose === 'start' ? 'medium' : 'low',
      rationale: `"${script}" is a conventional ${purpose} script; ${portNote}.`,
      ...(inferredPort !== undefined ? { inferredPort } : {}),
    });
  }
  return candidates;
}
