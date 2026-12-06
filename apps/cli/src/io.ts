import { createInterface } from 'node:readline/promises';

/** All terminal interaction goes through this interface so commands are testable. */
export interface CliIO {
  out(text: string): void;
  err(text: string): void;
  readonly interactive: boolean;
  confirm(question: string): Promise<boolean>;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

export function processIO(): CliIO {
  return {
    out: (t) => void process.stdout.write(t.endsWith('\n') ? t : t + '\n'),
    err: (t) => void process.stderr.write(t.endsWith('\n') ? t : t + '\n'),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    async confirm(question) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await rl.question(`${question} [y/N] `);
        return /^y(es)?$/i.test(answer.trim());
      } finally {
        rl.close();
      }
    },
    env: process.env,
    cwd: process.cwd(),
  };
}

export const EXIT = {
  ok: 0,
  error: 1,
  /** Usage error or a planned (not implemented) command. */
  usage: 2,
  /** The user did not approve the execution plan. */
  rejected: 3,
} as const;
