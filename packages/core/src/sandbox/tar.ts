import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { sensitiveFileReason } from '@demopilot/project-analyzer';
import { DemoPilotError } from '../errors.js';

/** Directories never copied into the sandbox: host-specific installs, VCS data, caches. */
export const EXCLUDED_DIRS: readonly string[] = [
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.expo',
  '.cache',
  '.parcel-cache',
  'coverage',
  'demopilot-output',
];

export interface ProjectArchiveOptions {
  /** Directory name the project is placed under inside the archive. */
  readonly prefix: string;
  readonly uid: number;
  readonly gid: number;
  readonly maxTotalBytes?: number;
  readonly maxEntries?: number;
}

export interface ArchiveEntry {
  readonly path: string; // archive path, posix
  readonly type: 'file' | 'dir' | 'symlink';
  readonly absolute?: string;
  readonly size: number;
  readonly mode: number;
  readonly mtime: number; // seconds
  readonly linkTarget?: string;
}

export interface ProjectArchive {
  readonly entries: readonly ArchiveEntry[];
  readonly totalBytes: number;
  /** Relative paths that were deliberately left out, with the reason. */
  readonly excluded: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  /** Create a fresh tar stream of the entries. */
  stream(): Readable;
}

/**
 * Collect a project for copying into a sandbox. Never follows symlinks; keeps a symlink
 * only when its target stays inside the project. Sensitive files (by name) are excluded,
 * so secrets such as .env never reach the sandbox.
 */
export async function collectProject(
  root: string,
  options: ProjectArchiveOptions,
): Promise<ProjectArchive> {
  const absRoot = resolve(root);
  const maxTotal = options.maxTotalBytes ?? 1024 * 1024 * 1024;
  const maxEntries = options.maxEntries ?? 50_000;
  const entries: ArchiveEntry[] = [];
  const excluded: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;

  const rootStat = await lstat(absRoot);
  entries.push({
    path: options.prefix,
    type: 'dir',
    size: 0,
    mode: 0o755,
    mtime: Math.floor(rootStat.mtimeMs / 1000),
  });

  const walk = async (dir: string, rel: string): Promise<void> => {
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      const relPath = rel ? `${rel}/${name}` : name;
      const abs = join(dir, name);
      const st = await lstat(abs);
      const archivePath = posix.join(options.prefix, relPath);
      if (entries.length >= maxEntries) {
        throw new DemoPilotError(
          'PLAN_INVALID_OPTION',
          `Project has more than ${maxEntries} files; refusing to copy it into the sandbox.`,
        );
      }
      const mtime = Math.floor(st.mtimeMs / 1000);
      if (st.isDirectory()) {
        if (EXCLUDED_DIRS.includes(name)) {
          excluded.push({ path: `${relPath}/`, reason: 'excluded directory' });
          continue;
        }
        entries.push({ path: archivePath, type: 'dir', size: 0, mode: 0o755, mtime });
        await walk(abs, relPath);
      } else if (st.isFile()) {
        const reason = sensitiveFileReason(name);
        if (reason) {
          excluded.push({ path: relPath, reason });
          continue;
        }
        totalBytes += st.size;
        if (totalBytes > maxTotal) {
          throw new DemoPilotError(
            'PLAN_INVALID_OPTION',
            `Project exceeds ${Math.round(maxTotal / 1024 / 1024)} MiB; refusing to copy it into the sandbox.`,
          );
        }
        entries.push({
          path: archivePath,
          type: 'file',
          absolute: abs,
          size: st.size,
          mode: st.mode & 0o111 ? 0o755 : 0o644,
          mtime,
        });
      } else if (st.isSymbolicLink()) {
        const target = await readlink(abs);
        const resolved = resolve(dir, target);
        if (isAbsolute(target) || !(resolved === absRoot || resolved.startsWith(absRoot + sep))) {
          excluded.push({ path: relPath, reason: 'symlink pointing outside the project' });
          continue;
        }
        entries.push({
          path: archivePath,
          type: 'symlink',
          size: 0,
          mode: 0o777,
          mtime,
          linkTarget: target.split(sep).join('/'),
        });
      } else {
        excluded.push({ path: relPath, reason: 'special file' });
      }
    }
  };
  await walk(absRoot, '');

  return {
    entries,
    totalBytes,
    excluded,
    stream: () => Readable.from(tarChunks(entries, options.uid, options.gid)),
  };
}

async function* tarChunks(
  entries: readonly ArchiveEntry[],
  uid: number,
  gid: number,
): AsyncGenerator<Buffer> {
  for (const entry of entries) {
    const name = entry.type === 'dir' ? `${entry.path}/` : entry.path;
    if (
      Buffer.byteLength(name) > 100 ||
      (entry.linkTarget && Buffer.byteLength(entry.linkTarget) > 100)
    ) {
      const records: Record<string, string> = { path: name };
      if (entry.linkTarget) records['linkpath'] = entry.linkTarget;
      const pax = Buffer.from(
        Object.entries(records)
          .map(([k, v]) => paxRecord(k, v))
          .join(''),
      );
      yield header({
        name: 'PaxHeader',
        size: pax.length,
        mode: 0o644,
        uid,
        gid,
        mtime: entry.mtime,
        type: 'x',
      });
      yield pad(pax);
    }
    const typeFlag = entry.type === 'file' ? '0' : entry.type === 'dir' ? '5' : '2';
    yield header({
      name: truncate(name, 100),
      size: entry.type === 'file' ? entry.size : 0,
      mode: entry.mode,
      uid,
      gid,
      mtime: entry.mtime,
      type: typeFlag,
      ...(entry.linkTarget ? { linkName: truncate(entry.linkTarget, 100) } : {}),
    });
    if (entry.type === 'file' && entry.absolute) {
      let written = 0;
      for await (const chunk of createReadStream(entry.absolute)) {
        const buf = chunk as Buffer;
        // A file that grows while being archived must not corrupt the stream.
        const allowed = buf.subarray(0, Math.max(0, entry.size - written));
        written += allowed.length;
        if (allowed.length) yield allowed;
        if (written >= entry.size) break;
      }
      if (written < entry.size) yield Buffer.alloc(entry.size - written); // file shrank
      const remainder = entry.size % 512;
      if (remainder) yield Buffer.alloc(512 - remainder);
    }
  }
  yield Buffer.alloc(1024); // two zero blocks mark the end of the archive
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length)
    length = String(length).length + Buffer.byteLength(body);
  return `${length}${body}`;
}

function truncate(value: string, bytes: number): string {
  const buf = Buffer.from(value);
  return buf.length <= bytes ? value : buf.subarray(buf.length - bytes).toString();
}

function pad(buf: Buffer): Buffer {
  const remainder = buf.length % 512;
  return remainder ? Buffer.concat([buf, Buffer.alloc(512 - remainder)]) : buf;
}

interface HeaderFields {
  name: string;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  type: string;
  linkName?: string;
}

function header(f: HeaderFields): Buffer {
  const h = Buffer.alloc(512);
  const write = (value: string, offset: number, length: number): void =>
    void h.write(value, offset, length, 'utf8');
  const octal = (n: number, length: number): string =>
    n.toString(8).padStart(length - 1, '0') + '\0';
  write(f.name, 0, 100);
  write(octal(f.mode, 8), 100, 8);
  write(octal(f.uid, 8), 108, 8);
  write(octal(f.gid, 8), 116, 8);
  write(octal(f.size, 12), 124, 12);
  write(octal(f.mtime, 12), 136, 12);
  write('        ', 148, 8); // checksum placeholder (spaces)
  write(f.type, 156, 1);
  if (f.linkName) write(f.linkName, 157, 100);
  write('ustar\0', 257, 6);
  write('00', 263, 2);
  let sum = 0;
  for (const byte of h) sum += byte;
  write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}
