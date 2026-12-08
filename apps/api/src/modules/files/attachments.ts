import { constants, type ReadStream } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomToken } from '../../lib/ids.ts';

/** Booking attachments are kept as uploaded, named by their file ID only. */
export const ATTACHMENT_DIR = 'attachments';
const MAX_NAME_LENGTH = 120;
const MAX_EXTENSION_LENGTH = 16;
// Control characters and the bidirectional controls that can disguise an extension.
const UNSAFE_NAME_CHARS = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

export const attachmentPath = (dir: string, id: string) => join(dir, ATTACHMENT_DIR, id);

/**
 * The name shown and offered for download: the last path segment of what the client sent,
 * without control characters, at most 120 characters (keeping the extension).
 */
export function attachmentName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? '';
  const clean = base.normalize('NFC').replace(UNSAFE_NAME_CHARS, '').trim();
  const chars = [...clean];
  if (chars.length === 0) return 'attachment';
  if (chars.length <= MAX_NAME_LENGTH) return clean;
  const dot = clean.lastIndexOf('.');
  const extension = dot > 0 ? [...clean.slice(dot)] : [];
  if (extension.length === 0 || extension.length > MAX_EXTENSION_LENGTH) {
    return chars.slice(0, MAX_NAME_LENGTH).join('');
  }
  const stem = chars
    .slice(0, MAX_NAME_LENGTH - extension.length)
    .join('')
    .trimEnd();
  return stem + extension.join('');
}

/** Writes the file atomically (temporary name, then rename). */
export async function storeAttachment(dir: string, id: string, data: Buffer): Promise<void> {
  await mkdir(join(dir, ATTACHMENT_DIR), { recursive: true });
  const target = attachmentPath(dir, id);
  const temp = `${target}.${randomToken(6)}.tmp`;
  try {
    await writeFile(temp, data, { mode: 0o640 });
    await rename(temp, target);
  } catch (err) {
    // The worker can retry cleanup if the volume also refuses the removal.
    await rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function removeAttachment(dir: string, id: string): Promise<void> {
  await rm(attachmentPath(dir, id), { force: true });
}

export async function openAttachment(
  dir: string,
  id: string,
): Promise<{ stream: ReadStream; size: number } | null> {
  const path = attachmentPath(dir, id);
  // A nonblocking open lets the regular-file check reject a FIFO at this path.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    },
  );
  if (!file) return null;
  try {
    const info = await file.stat();
    if (info.isFile()) return { stream: file.createReadStream(), size: info.size };
  } catch (err) {
    await file.close();
    throw err;
  }
  await file.close();
  return null;
}
