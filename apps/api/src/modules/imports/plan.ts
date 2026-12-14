import { createHash } from 'node:crypto';
import type { ImportKind, ImportPreview, ImportRow } from '@rooms/shared/contracts';

/** A previewed import: what the client sees, and the writes it stands for. */
export interface Planned<Op> {
  preview: ImportPreview;
  ops: Op[];
}

type PlanRow =
  | { action: 'error' }
  | {
      line: number;
      action: Exclude<ImportRow['action'], 'error'>;
      current: object | undefined;
      op: object;
    };

/**
 * Bind each operation to the values read for it, in file order. A concurrent edit
 * can leave both the target values and the set of changed columns identical.
 * Only the digest and the public row summaries go to the client.
 */
export function planToken(kind: ImportKind, rows: readonly PlanRow[]): string | null {
  const hash = createHash('sha256').update(kind);
  for (const row of rows) {
    if (row.action === 'error') return null;
    hash.update(JSON.stringify([row.line, row.action, row.current, row.op]));
  }
  return hash.digest('hex');
}

export function counts(rows: readonly Pick<ImportRow, 'action'>[]): ImportPreview['counts'] {
  const c = { create: 0, update: 0, unchanged: 0, error: 0 };
  for (const r of rows) c[r.action]++;
  return c;
}
