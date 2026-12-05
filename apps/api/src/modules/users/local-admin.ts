import { sql, type Database } from '../../db/client.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { hashPassword } from '../../lib/password.ts';
import { audit } from '../audit/audit.ts';
import { destroyUserSessions } from '../auth/sessions.ts';

export class LocalAdminError extends Error {
  override name = 'LocalAdminError';
}

/**
 * Creates a local (break-glass) school administrator, or resets the password of an existing
 * one and signs it out everywhere. Accounts that sign in through SSO are left alone.
 */
export async function createLocalAdmin(
  db: Database,
  input: { username: string; name: string; password: string },
): Promise<{ userId: string; created: boolean }> {
  const hash = await hashPassword(input.password);
  return db.tx(async (tx) => {
    const existing = await tx.one<{ id: string; has_identity: boolean }>(sql`
      select u.id, exists (select 1 from user_identities i where i.user_id = u.id) as has_identity
      from users u where u.username = ${input.username}
      for no key update`);
    if (existing?.has_identity) {
      throw new LocalAdminError(
        `用户名 ${input.username} 属于统一身份认证账号，请另选用户名 ` +
          `(${input.username} signs in through SSO; choose another username)`,
      );
    }
    let userId: string;
    if (existing) {
      userId = existing.id;
      await tx.query(sql`
        update users set password_hash = ${hash}, enabled = true where id = ${userId}`);
      await destroyUserSessions(tx, userId);
    } else {
      userId = uuidv7();
      await tx.query(sql`
        insert into users (id, username, name, source, password_hash)
        values (${userId}, ${input.username}, ${input.name}, 'local', ${hash})`);
    }
    await tx.query(sql`
      insert into admin_roles (id, user_id, department_id) values (${uuidv7()}, ${userId}, null)
      on conflict do nothing`);
    await audit(tx, null, {
      action: existing ? 'admin.local_reset' : 'admin.local_created',
      targetType: 'user',
      targetId: userId,
      data: { username: input.username, via: 'cli' },
    });
    return { userId, created: !existing };
  });
}
