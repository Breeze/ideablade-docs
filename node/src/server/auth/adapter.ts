// oidc-provider's storage, in PostgreSQL: one table for every kind of thing it keeps. Access
// tokens are opaque and live here too, so a revoked or deleted token stops working at once.

import type { Adapter, AdapterPayload } from 'oidc-provider';
import { pool } from '../../db.ts';

/**
 * How long a used refresh token still works. A client can lose the answer to a refresh (Claude
 * Code ending halfway), or two of its processes can send the same token; without this, the second
 * use would sign the user out. Reuse after it still revokes the whole grant (see find).
 */
const refreshTokenGraceSeconds = 60;

export class PostgresAdapter implements Adapter {
  private readonly type: string;

  constructor(type: string) {
    this.type = type;
  }

  async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
    await pool.query(
      `INSERT INTO oidc_payloads (id, type, payload, grant_id, uid, account_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::int > 0 THEN now() + make_interval(secs => $7) END)
       ON CONFLICT (id, type) DO UPDATE SET payload = $3, grant_id = $4, uid = $5, account_id = $6, expires_at = EXCLUDED.expires_at`,
      [id, this.type, payload, payload.grantId ?? null, payload.uid ?? null, payload.accountId ?? null, Math.ceil(expiresIn ?? 0)],
    );
  }

  private async findWhere(column: 'id' | 'uid', value: string): Promise<AdapterPayload | undefined> {
    const { rows } = await pool.query(
      `SELECT payload, COALESCE(consumed_at <= now() - make_interval(secs => $3), false) AS consumed FROM oidc_payloads
       WHERE ${column} = $1 AND type = $2 AND (expires_at IS NULL OR expires_at > now())`,
      [value, this.type, this.type === 'RefreshToken' ? refreshTokenGraceSeconds : 0],
    );
    const row = rows[0] as { payload: AdapterPayload; consumed: boolean } | undefined;
    return row && { ...row.payload, ...(row.consumed && { consumed: true }) };
  }

  find(id: string) {
    return this.findWhere('id', id);
  }

  findByUid(uid: string) {
    return this.findWhere('uid', uid);
  }

  /** Device flow only, which this server doesn't offer. */
  async findByUserCode(): Promise<undefined> {
    return undefined;
  }

  /** Keeps the time of the first use, so that reusing a refresh token doesn't extend its grace period. */
  async consume(id: string): Promise<void> {
    await pool.query('UPDATE oidc_payloads SET consumed_at = COALESCE(consumed_at, now()) WHERE id = $1 AND type = $2', [id, this.type]);
  }

  async destroy(id: string): Promise<void> {
    await pool.query('DELETE FROM oidc_payloads WHERE id = $1 AND type = $2', [id, this.type]);
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    await pool.query('DELETE FROM oidc_payloads WHERE grant_id = $1', [grantId]);
  }
}

/** Expired codes, tokens and sessions. They're never found again, so this only saves space. */
export async function deleteExpired(): Promise<void> {
  await pool.query('DELETE FROM oidc_payloads WHERE expires_at < now()');
}
