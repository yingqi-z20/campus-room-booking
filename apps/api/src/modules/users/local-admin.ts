import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@rooms/shared/contracts';
import { sql, type Database } from '../../db/client.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { hashPassword, passwordProblem } from '../../lib/password.ts';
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
  const rule = passwordProblem(input.password, input.username);
  if (rule) {
    throw new LocalAdminError(
      `密码不符合要求（${rule}）。长度须为 ${MIN_PASSWORD_LENGTH} 到 ${MAX_PASSWORD_LENGTH} 个 Unicode 码点，` +
        '忽略大小写后至少有 5 种字符，不得包含长度达到 3 个 UTF-16 编码单元的用户名。' +
        ` (Use ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} Unicode code points, ` +
        'at least 5 distinct characters, and no username of 3 or more UTF-16 code units, ignoring case.)',
    );
  }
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
