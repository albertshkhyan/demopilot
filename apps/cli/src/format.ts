import type { ExecutionPlan, ProjectAnalysis, RunManifest } from '@demopilot/contracts';

const line = (label: string, value: string): string => `  ${label.padEnd(18)} ${value}`;

export function formatAnalysis(a: ProjectAnalysis): string {
  const out: string[] = [];
  out.push(
    `Project analysis — ${a.project.name ?? '(unnamed)'}${a.project.version ? `@${a.project.version}` : ''}`,
  );
  out.push(line('Root', a.project.root));
  if (a.project.workspacePackage) out.push(line('Workspace package', a.project.workspacePackage));
  out.push(line('Type', a.kinds.join(', ')));
  out.push(
    line(
      'Package manager',
      `${a.packageManager.name} (${a.packageManager.source}${a.packageManager.lockfile ? `: ${a.packageManager.lockfile}` : ''})`,
    ),
  );
  out.push(
    line(
      'Dependencies',
      `${a.dependencies.runtime} runtime, ${a.dependencies.dev} dev — ${a.dependencies.installed ? 'installed' : 'NOT installed'}`,
    ),
  );
  if (a.environment.nodeEngine) out.push(line('Node engine', a.environment.nodeEngine));
  out.push('', 'Frameworks');
  if (a.frameworks.length === 0) out.push('  (none detected)');
  for (const f of a.frameworks)
    out.push(`  • ${f.name} [${f.kind}, ${f.confidence}] — ${f.evidence.join('; ')}`);
  out.push('', 'Scripts');
  if (a.scripts.length === 0) out.push('  (none)');
  for (const s of a.scripts) out.push(`  ${s.name.padEnd(16)} ${s.command}`);
  out.push('', 'Launch candidates');
  if (a.launchCandidates.length === 0) out.push('  (none)');
  for (const c of a.launchCandidates)
    out.push(`  • ${c.script} [${c.confidence}] — ${c.rationale}`);
  if (a.workspace) {
    out.push('', `Workspace packages (from ${a.workspace.source})`);
    if (a.workspace.packages.length === 0) out.push('  (none found)');
    for (const p of a.workspace.packages) {
      const launch = p.launchScripts.length
        ? `launch: ${p.launchScripts.join(', ')}`
        : 'no launch script';
      out.push(
        `  • ${p.path}${p.name ? ` (${p.name})` : ''} — ${p.frameworks.join(', ') || p.kinds.join(', ')}; ${launch}`,
      );
    }
  }
  if (a.configFiles.length) out.push('', 'Config files', `  ${a.configFiles.join(', ')}`);
  if (a.sensitiveFiles.length) {
    out.push('', 'Sensitive files (contents NOT read)');
    for (const s of a.sensitiveFiles) out.push(`  ! ${s.path} — ${s.reason}`);
  }
  if (a.warnings.length) {
    out.push('', 'Warnings');
    for (const w of a.warnings) out.push(`  ! ${w}`);
  }
  return out.join('\n');
}

export function formatPlan(plan: ExecutionPlan): string {
  const out: string[] = [`Execution plan ${plan.planId.slice(0, 12)} — ${plan.projectRoot}`];
  const iso = plan.isolation;
  out.push(
    iso.mode === 'container'
      ? `Isolation: Docker container — ${iso.image}\n           limits ${iso.limits.memoryMb} MB, ${iso.limits.cpus} CPU, ${iso.limits.pids} processes; network: outbound allowed\n           not copied: ${iso.excluded.join(', ')}`
      : 'Isolation: NONE — runs directly on this machine as your user',
    '',
  );
  plan.steps.forEach((step, i) => {
    out.push(`  ${i + 1}. ${step.description}`);
    switch (step.kind) {
      case 'prepare-sandbox':
        break;
      case 'install-dependencies':
        out.push(`     argv:    ${JSON.stringify(step.argv)}  (inside sandbox)`);
        out.push(`     timeout: ${step.timeoutMs / 1000}s`);
        break;
      case 'run-script':
        out.push(`     argv:    ${JSON.stringify(step.argv)}  (no shell)`);
        out.push(`     script:  ${step.scriptBody}`);
        if (step.cwd !== '.') out.push(`     cwd:     ${step.cwd}`);
        out.push(
          `     env:     ${Object.entries(step.env)
            .map(([k, v]) => `${k}=${v}`)
            .join(
              ' ',
            )} ${plan.isolation.mode === 'container' ? '(no host variables)' : '+ allowlisted system vars'}`,
        );
        break;
      case 'wait-for-url':
        out.push(`     timeout: ${step.timeoutMs / 1000}s`);
        break;
      case 'capture':
        out.push(`     routes:  ${step.routes.join(', ')}`);
        out.push(
          `     viewport ${step.viewport.width}x${step.viewport.height}; video ${step.video ? 'on' : 'off'}; external requests ${step.blockExternalRequests ? 'blocked' : 'ALLOWED'}`,
        );
        if (step.discover) {
          out.push(
            `     discover: up to ${step.discover.maxRoutes} more same-origin route(s), link depth ${step.discover.maxDepth} (logout/delete-like links and downloads are never followed)`,
          );
        }
        for (const flow of step.flows) {
          out.push(
            `     flow:    ${flow.name} on ${flow.route} — ${flow.steps.map((a) => a.action).join(' → ')}`,
          );
        }
        break;
      case 'terminate':
        out.push(`     grace:   ${step.graceMs / 1000}s`);
        break;
    }
  });
  out.push('', 'Before you approve');
  for (const r of plan.risks) out.push(`  ! ${r}`);
  out.push('', `Full plan id: ${plan.planId}`);
  return out.join('\n');
}

const ICON: Record<string, string> = {
  succeeded: '✓',
  failed: '✗',
  running: '…',
  pending: '·',
  skipped: '-',
  not_implemented: '○',
};

export function formatManifest(m: RunManifest, runDir: string): string {
  const out = [
    `Run ${m.runId} — ${m.status.toUpperCase()}`,
    line('Project', m.projectRoot),
    line('Directory', runDir),
  ];
  if (m.planId) out.push(line('Plan', m.planId.slice(0, 12)));
  if (m.error) out.push(line('Error', m.error));
  out.push('', 'Stages');
  for (const s of m.stages) {
    const timing = s.durationMs !== undefined ? ` (${(s.durationMs / 1000).toFixed(1)}s)` : '';
    const label = s.status === 'not_implemented' ? 'not implemented yet' : s.status;
    out.push(
      `  ${ICON[s.status] ?? '?'} ${s.id.padEnd(24)} ${label}${timing}${s.message ? ` — ${s.message}` : ''}`,
    );
  }
  if (m.artifacts.length) {
    out.push('', 'Artifacts');
    for (const a of m.artifacts)
      out.push(`  ${a.kind.padEnd(18)} ${a.path} (${formatBytes(a.bytes)})`);
  }
  return out.join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
