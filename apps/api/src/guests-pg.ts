import type pg from 'pg';
import { MINE, withTenant, type Db } from './db.ts';

export interface GuestInput { id?: string; name?: string; phone?: string; email?: string }

// Reads a guest from a request body: either one already on file, or enough to add a new one.
export function guestInput(v: unknown, str: (v: unknown) => string | undefined): GuestInput | undefined {
  const g = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const guest = { id: str(g.id), name: str(g.name), phone: str(g.phone), email: str(g.email) };
  const tooLong = (guest.name?.length ?? 0) > 120 || (guest.phone?.length ?? 0) > 40 || (guest.email?.length ?? 0) > 254;
  return (guest.id || guest.name) && !tooLong ? guest : undefined;
}

// Someone with the same name and phone number is the same guest, so their visits stay together.
export async function resolveGuest(client: pg.PoolClient, tenantId: string, g: GuestInput): Promise<string | undefined> {
  if (g.id) return (await client.query('SELECT id FROM guests WHERE id = $1', [g.id])).rows[0]?.id;
  const known = g.phone && (await client.query(`SELECT id FROM guests WHERE ${MINE} AND phone = $1 AND lower(name) = lower($2) ORDER BY created_at LIMIT 1`, [g.phone, g.name])).rows[0];
  if (known) return known.id;
  return (await client.query('INSERT INTO guests (tenant_id, name, phone, email) VALUES ($1,$2,$3,$4) RETURNING id', [tenantId, g.name, g.phone ?? null, g.email ?? null])).rows[0].id;
}

export async function searchGuests(db: Db, tenantId: string, q: string) {
  return withTenant(db, tenantId, async client => (await client.query(
    `SELECT g.id, g.name, g.phone, g.email,
            (SELECT COUNT(*)::int FROM bookings b WHERE b.guest_id = g.id AND b.status IN ('in_house','checked_out')) AS stays,
            (SELECT COUNT(*)::int FROM reservations r WHERE r.${MINE} AND r.guest_id = g.id AND r.status IN ('seated','done')) AS "tableVisits"
     FROM guests g WHERE g.${MINE} AND (strpos(lower(g.name), lower($1)) > 0 OR strpos(g.phone, $1) > 0) ORDER BY g.name LIMIT 20`, [q])).rows);
}
