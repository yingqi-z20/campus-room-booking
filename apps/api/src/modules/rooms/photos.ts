import { MAX_GALLERY_PHOTOS, type RoomPhoto } from '@rooms/shared/contracts';
import type { AppContext } from '../../context.ts';
import { sql, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { assertRoomAccess, roomPredicate } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { processPhoto, removeImage, storeImage } from '../files/images.ts';
import { loadGallery, photoUrls } from './queries.ts';

async function assertEditable(ctx: AppContext, actor: Actor, roomId: string) {
  const room = await ctx.db.one<{ allowed: boolean }>(sql`
    select ${roomPredicate(actor.userId, 'edit')} as allowed from rooms r where r.id = ${roomId}`);
  if (!room) throw new AppError('NOT_FOUND');
  if (!room.allowed) throw new AppError('FORBIDDEN');
}

/** Locks the room for a change of its photos, then checks permission on committed data. */
async function lockEditable(tx: Tx, actor: Actor, roomId: string): Promise<string> {
  const room = await tx.one<{ department_id: string }>(sql`
    select department_id from rooms where id = ${roomId} for no key update`);
  if (!room) throw new AppError('NOT_FOUND');
  await assertRoomAccess(tx, actor.userId, [roomId], 'edit');
  return room.department_id;
}

/**
 * Processes an upload and writes its files, then `link` makes them live in the transaction
 * that locked the room. Files of a failed transaction are removed again.
 */
async function storeUpload(
  ctx: AppContext,
  actor: Actor,
  roomId: string,
  upload: Buffer,
  link: (tx: Tx, fileId: string, departmentId: string) => Promise<void>,
): Promise<string> {
  const image = await processPhoto(upload);
  const fileId = uuidv7();
  const dir = ctx.config.uploads.dir;
  await storeImage(dir, fileId, image);
  try {
    await ctx.db.tx(async (tx) => {
      const departmentId = await lockEditable(tx, actor, roomId);
      await tx.query(sql`
        insert into files (id, kind, sha256, width, height, bytes, created_by)
        values (${fileId}, 'room_photo', ${image.sha256}, ${image.width}, ${image.height},
                ${image.variants.large.length}, ${actor.userId})`);
      await link(tx, fileId, departmentId);
    });
  } catch (err) {
    await removeImage(dir, fileId);
    throw err;
  }
  return fileId;
}

/** Adds a photo at the end of the room's gallery (at most MAX_GALLERY_PHOTOS). */
export async function addGalleryPhoto(
  ctx: AppContext,
  actor: Actor,
  roomId: string,
  upload: Buffer,
): Promise<{ photo: RoomPhoto }> {
  await assertEditable(ctx, actor, roomId);
  // Refuse a full gallery before the work of processing the image; checked again below.
  const count = await ctx.db.one<{ n: number }>(
    sql`select count(*)::int as n from room_photos where room_id = ${roomId}`,
  );
  if ((count?.n ?? 0) >= MAX_GALLERY_PHOTOS) {
    throw new AppError('GALLERY_FULL', { params: { max: MAX_GALLERY_PHOTOS } });
  }
  const fileId = await storeUpload(ctx, actor, roomId, upload, async (tx, id, departmentId) => {
    const current = await tx.one<{ n: number; next: number }>(sql`
      select count(*)::int as n, coalesce(max(position) + 1, 0)::int as next
      from room_photos where room_id = ${roomId}`);
    if ((current?.n ?? 0) >= MAX_GALLERY_PHOTOS) {
      throw new AppError('GALLERY_FULL', { params: { max: MAX_GALLERY_PHOTOS } });
    }
    await tx.query(sql`
      insert into room_photos (room_id, file_id, position, created_by)
      values (${roomId}, ${id}, ${current?.next ?? 0}, ${actor.userId})`);
    await audit(tx, actor, {
      action: 'room.gallery_add',
      targetType: 'room',
      targetId: roomId,
      roomId,
      departmentId,
      data: { fileId: id },
    });
  });
  return { photo: photoUrls(fileId) };
}

/** Takes a photo out of the gallery; the cleanup job deletes its files later. */
export async function removeGalleryPhoto(
  ctx: AppContext,
  actor: Actor,
  roomId: string,
  fileId: string,
): Promise<void> {
  await ctx.db.tx(async (tx) => {
    const departmentId = await lockEditable(tx, actor, roomId);
    const gone = await tx.query(sql`
      delete from room_photos where room_id = ${roomId} and file_id = ${fileId} returning file_id`);
    if (gone.length === 0) throw new AppError('NOT_FOUND');
    await audit(tx, actor, {
      action: 'room.gallery_remove',
      targetType: 'room',
      targetId: roomId,
      roomId,
      departmentId,
      data: { fileId },
    });
  });
}

/**
 * Puts the gallery in the given order. The list must name exactly the room's gallery
 * photos; otherwise someone changed it meanwhile (CONFLICT).
 */
export async function orderGallery(
  ctx: AppContext,
  actor: Actor,
  roomId: string,
  fileIds: readonly string[],
): Promise<{ gallery: RoomPhoto[] }> {
  await ctx.db.tx(async (tx) => {
    const departmentId = await lockEditable(tx, actor, roomId);
    const current = await tx.query<{ file_id: string }>(
      sql`select file_id from room_photos where room_id = ${roomId}`,
    );
    const known = new Set(current.map((r) => r.file_id));
    if (
      new Set(fileIds).size !== fileIds.length ||
      fileIds.length !== known.size ||
      fileIds.some((id) => !known.has(id))
    ) {
      throw new AppError('CONFLICT');
    }
    if (fileIds.length === 0) return;
    await tx.query(sql`
      update room_photos p set position = v.ord - 1
      from unnest(${sql.param([...fileIds])}::uuid[]) with ordinality as v(file_id, ord)
      where p.room_id = ${roomId} and p.file_id = v.file_id`);
    await audit(tx, actor, {
      action: 'room.gallery_order',
      targetType: 'room',
      targetId: roomId,
      roomId,
      departmentId,
      data: { fileIds },
    });
  });
  return { gallery: await loadGallery(ctx.db, roomId) };
}

/** Replaces the room photo. Files are written first; the database row makes them live. */
export async function setRoomPhoto(
  ctx: AppContext,
  actor: Actor,
  roomId: string,
  upload: Buffer,
): Promise<{ photo: RoomPhoto }> {
  await assertEditable(ctx, actor, roomId);
  const fileId = await storeUpload(ctx, actor, roomId, upload, async (tx, id, departmentId) => {
    await tx.query(sql`
      update rooms set photo_id = ${id}, revision = revision + 1 where id = ${roomId}`);
    await audit(tx, actor, {
      action: 'room.photo',
      targetType: 'room',
      targetId: roomId,
      roomId,
      departmentId,
      data: { fileId: id },
    });
  });
  return { photo: photoUrls(fileId) };
}

export async function clearRoomPhoto(ctx: AppContext, actor: Actor, roomId: string) {
  await ctx.db.tx(async (tx) => {
    const departmentId = await lockEditable(tx, actor, roomId);
    await tx.query(
      sql`update rooms set photo_id = null, revision = revision + 1 where id = ${roomId}`,
    );
    await audit(tx, actor, {
      action: 'room.photo_removed',
      targetType: 'room',
      targetId: roomId,
      roomId,
      departmentId,
    });
  });
}
