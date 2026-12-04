// Accounts. Only administrators create them; there is no sign-up. Passwords are hashed with
// scrypt. Five wrong passwords lock an account for five minutes.

import { randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { pool } from '../../db.ts';
import { settings } from '../settings.ts';

const scrypt = (password: string, salt: Buffer, length: number, options: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCallback(password, salt, length, options, (error, key) => (error ? reject(error) : resolve(key))),
  );

export const minPasswordLength = 12;
const maxFailures = 5;
const lockoutMinutes = 5;
// N = 2^15: about 50 ms on a laptop. Stored with the hash, so it can be raised later.
const cost = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export type User = { id: string; email: string; isAdmin: boolean };

export class UserError extends Error {}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 32, cost);
  return `scrypt$${cost.N}$${cost.r}$${cost.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: cost.maxmem,
  });
  return timingSafeEqual(actual, expected);
}

function checkPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < minPasswordLength)
    throw new UserError(`Passwords must be at least ${minPasswordLength} characters.`);
  return password;
}

const columns = 'id, email, is_admin AS "isAdmin"';

export async function findUser(id: string): Promise<User | undefined> {
  // Ids come from tokens and URLs; anything that isn't a UUID can't be one.
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  return (await pool.query(`SELECT ${columns} FROM users WHERE id = $1`, [id])).rows[0];
}

export async function listUsers(): Promise<User[]> {
  return (await pool.query(`SELECT ${columns} FROM users ORDER BY lower(email)`)).rows;
}

/** The user, 'locked', or null for an unknown email or a wrong password (the caller says the same for both). */
export async function signIn(email: string, password: string): Promise<User | 'locked' | null> {
  const { rows } = await pool.query(
    `SELECT ${columns}, password_hash AS "passwordHash", locked_until AS "lockedUntil" FROM users WHERE lower(email) = lower($1)`,
    [email],
  );
  const user = rows[0] as (User & { passwordHash: string; lockedUntil: Date | null }) | undefined;
  if (!user) {
    // As long as a real check, so the time doesn't say whether the email exists.
    await hashPassword(password);
    return null;
  }
  // Even the right password is refused while the account is locked.
  if (user.lockedUntil && user.lockedUntil > new Date()) return 'locked';

  if (await verifyPassword(password, user.passwordHash)) {
    await pool.query('UPDATE users SET failed_sign_ins = 0, locked_until = null WHERE id = $1', [user.id]);
    return { id: user.id, email: user.email, isAdmin: user.isAdmin };
  }
  const { rows: updated } = await pool.query(
    `UPDATE users SET
       failed_sign_ins = CASE WHEN failed_sign_ins + 1 >= $2 THEN 0 ELSE failed_sign_ins + 1 END,
       locked_until = CASE WHEN failed_sign_ins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE null END
     WHERE id = $1 RETURNING locked_until AS "lockedUntil"`,
    [user.id, maxFailures, lockoutMinutes],
  );
  return updated[0]?.lockedUntil ? 'locked' : null;
}

export async function createUser(email: unknown, password: unknown, isAdmin: boolean): Promise<void> {
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email.trim())) throw new UserError('Enter a valid email address.');
  const hash = await hashPassword(checkPassword(password));
  const { rowCount } = await pool.query(
    'INSERT INTO users (email, password_hash, is_admin) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [email.trim(), hash, isAdmin],
  );
  if (!rowCount) throw new UserError(`There is already a user ${email.trim()}.`);
}

/** Also ends the user's sessions and tokens: whoever had the old password is signed out. */
export async function setPassword(id: string, password: unknown): Promise<boolean> {
  const hash = await hashPassword(checkPassword(password));
  if (!(await findUser(id))) return false;
  await pool.query('UPDATE users SET password_hash = $2, failed_sign_ins = 0, locked_until = null WHERE id = $1', [id, hash]);
  await endSessions(id);
  return true;
}

export async function deleteUser(id: string): Promise<boolean> {
  if (!(await findUser(id))) return false;
  await endSessions(id);
  await pool.query('DELETE FROM users WHERE id = $1', [id]);
  return true;
}

/** Sessions, grants, codes and tokens all carry the account, so this ends them at once. */
async function endSessions(accountId: string): Promise<void> {
  await pool.query('DELETE FROM oidc_payloads WHERE account_id = $1', [accountId]);
}

/** Creates the first administrator from FIRST_ADMIN_EMAIL and FIRST_ADMIN_PASSWORD when there are no users. */
export async function ensureFirstAdmin(): Promise<void> {
  const { rowCount } = await pool.query('SELECT 1 FROM users LIMIT 1');
  if (rowCount) return;
  const { email, password } = settings.firstAdmin;
  if (!email || !password)
    throw new Error('There are no users yet. Set FIRST_ADMIN_EMAIL and FIRST_ADMIN_PASSWORD for the first start.');
  await createUser(email, password, true);
  console.log(`Created the first administrator, ${email}.`);
}
