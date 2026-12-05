import { createHash } from 'node:crypto';
import { createReadStream, type ReadStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { AppError } from '../../lib/errors.ts';
import { randomToken } from '../../lib/ids.ts';

export const VARIANTS = ['large', 'thumb'] as const;
export type Variant = (typeof VARIANTS)[number];

export interface ProcessedImage {
  sha256: string;
  width: number;
  height: number;
  variants: Record<Variant, Buffer>;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Recognises JPEG, PNG and WebP by their magic bytes (never by name or declared type). */
export function sniffImage(buf: Buffer): 'jpeg' | 'png' | 'webp' | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG)) return 'png';
  if (
    buf.length >= 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

/**
 * Re-encodes an uploaded photo as WebP in two sizes. Orientation is applied and all
 * metadata (EXIF, GPS, colour profiles) is dropped; decoding bombs are refused.
 */
export async function processPhoto(input: Buffer): Promise<ProcessedImage> {
  if (!sniffImage(input)) throw new AppError('INVALID_IMAGE');
  try {
    const base = sharp(input, { failOn: 'error', limitInputPixels: 60_000_000 }).rotate();
    const large = await base
      .clone()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
    const thumb = await base
      .clone()
      .resize({ width: 480, height: 360, fit: 'cover' })
      .webp({ quality: 78 })
      .toBuffer({ resolveWithObject: true });
    return {
      sha256: createHash('sha256').update(large.data).digest('hex'),
      width: large.info.width,
      height: large.info.height,
      variants: { large: large.data, thumb: thumb.data },
    };
  } catch (err) {
    throw new AppError('INVALID_IMAGE', { cause: err });
  }
}

export const filePath = (dir: string, id: string, variant: Variant) =>
  join(dir, 'photos', `${id}-${variant}.webp`);

/** Writes all variants atomically (temporary name, then rename). */
export async function storeImage(dir: string, id: string, image: ProcessedImage): Promise<void> {
  await mkdir(join(dir, 'photos'), { recursive: true });
  for (const variant of VARIANTS) {
    const target = filePath(dir, id, variant);
    const temp = `${target}.${randomToken(6)}.tmp`;
    await writeFile(temp, image.variants[variant], { mode: 0o640 });
    await rename(temp, target);
  }
}

export async function removeImage(dir: string, id: string): Promise<void> {
  await Promise.all(VARIANTS.map((v) => rm(filePath(dir, id, v), { force: true })));
}

export async function openImage(
  dir: string,
  id: string,
  variant: Variant,
): Promise<{ stream: ReadStream; size: number } | null> {
  const path = filePath(dir, id, variant);
  try {
    const s = await stat(path);
    if (!s.isFile()) return null;
    return { stream: createReadStream(path), size: s.size };
  } catch {
    return null;
  }
}
