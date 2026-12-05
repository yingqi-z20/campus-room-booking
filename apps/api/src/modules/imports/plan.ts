import type { ImportPreview, ImportRow } from '@rooms/shared/contracts';

/** A previewed import: what the client sees, and the writes it stands for. */
export interface Planned<Op> {
  preview: ImportPreview;
  ops: Op[];
}

export function counts(rows: readonly Pick<ImportRow, 'action'>[]): ImportPreview['counts'] {
  const c = { create: 0, update: 0, unchanged: 0, error: 0 };
  for (const r of rows) c[r.action]++;
  return c;
}
