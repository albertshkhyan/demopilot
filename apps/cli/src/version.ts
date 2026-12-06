import { readFileSync } from 'node:fs';

/** Version from apps/cli/package.json (works from both src/ and dist/). */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;
