import { lstat, open, readdir } from 'node:fs/promises';

export const MAX_CONFIG_FILE_BYTES = 1024 * 1024;

export class FileTooLargeError extends Error {
  constructor(
    readonly path: string,
    readonly limit: number,
  ) {
    super(`File exceeds ${limit} bytes: ${path}`);
    this.name = 'FileTooLargeError';
  }
}

/**
 * Read a regular file as UTF-8 with a hard size limit. Symlinks are refused so that a
 * malicious repository cannot point DemoPilot at files outside the project.
 * Returns undefined when the path does not exist or is not a regular file.
 */
export async function readRegularFile(
  path: string,
  maxBytes = MAX_CONFIG_FILE_BYTES,
): Promise<string | undefined> {
  const stat = await lstat(path).catch(() => undefined);
  if (!stat?.isFile()) return undefined;
  if (stat.size > maxBytes) throw new FileTooLargeError(path, maxBytes);
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(stat.size);
    await handle.read(buffer, 0, stat.size, 0);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

export interface DirEntry {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
}

export async function listDir(path: string): Promise<DirEntry[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.map((e) => ({
    name: e.name,
    isFile: e.isFile(),
    isDirectory: e.isDirectory(),
    isSymlink: e.isSymbolicLink(),
  }));
}

export async function isDirectory(path: string): Promise<boolean> {
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isDirectory() ?? false;
}
