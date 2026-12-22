// The monitor stays quiet about a healthy business and names every kind of fault put in front of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool, withPlatform } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { chargePastNights } from '../src/hotel-pg.ts';
import { runMonitor } from '../src/monitor.ts';
import { DEFAULT_PLANS, seedPlatform } from '../src/seed.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let n = 0;
const key = () => `k${++n}`;

test('quiet when all is well, and every fault is named', async t => {
  await seedPlatform(pool, 'root@dineflow', 'platform-pass');
  const server = createApp(pool, 'secret', { loginLimit: 1000 });
  await new Promise<void>(r => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const as = (token: string | null) => async (method: string, path: string, body?: object) => {
    const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} });
    const data = await r.json() as any;
    assert.ok(r.ok, `${method} ${path}: ${r.status} ${JSON.stringify(data)}`);
    return data;
  };
  const login = async (tenantId: string, email: string, password: string) => as((await as(null)('POST', '/auth/login', { tenantId, email, password })).token);
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const { tenant } = await admin('POST', '/platform/tenants', { name: 'Hotel', country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode: 'hotel', ownerEmail: 'o@h', ownerPassword: 'owner-pass-1' });
  const own = await login(tenant.id, 'o@h', 'owner-pass-1');

  const outlet = await own('POST', '/outlets', { name: 'Main' });
  const rice = await own('POST', '/ingredients', { name: 'Rice', unit: 'g' });
  await own('POST', '/stock/receipts', { idempotencyKey: key(), outletId: outlet.id, ingredientId: rice.id, qty: 100, totalCostMinor: 1000 });
  const item = await own('POST', '/menu/items', { name: 'Curry', priceMinor: 500 });
  await own('POST', `/menu/items/${item.id}/recipe`, { lines: [{ ingredientId: rice.id, qty: 7 }] });
  const type = await own('POST', '/hotel/room-types', { outletId: outlet.id, name: 'Deluxe', sleeps: 2, rateMinor: 9000 });
  await own('POST', '/hotel/rooms', { roomTypeId: type.id, numbers: ['1', '2', '3'] });
  const { today, rooms } = await own('GET', '/hotel/setup');
  const plus = (d: number) => new Date(Date.parse(today) + d * 86_400_000).toISOString().slice(0, 10);
  const book = (from: number, nights: number) => own('POST', '/hotel/bookings', { idempotencyKey: key(), outletId: outlet.id, roomTypeId: type.id, arrival: plus(from), departure: plus(from + nights), guest: { name: `G${n}` }, guestsCount: 1 });
  const order = async (payment: object) => {
    const o = await own('POST', '/orders', { idempotencyKey: key(), outletId: outlet.id, type: 'dine_in', items: [{ itemId: item.id, qty: 1 }] });
    const p = await own('POST', `/orders/${o.id}/payments`, { idempotencyKey: key(), amountMinor: 500, ...payment });
    await own('POST', `/orders/${o.id}/status`, { status: 'completed' });
    return { o, p };
  };
  const guest = await book(0, 2), ahead = await book(3, 1);
  await own('POST', `/hotel/bookings/${ahead.id}/payments`, { idempotencyKey: key(), method: 'bank', amountMinor: 2000 });
  await own('POST', `/hotel/bookings/${guest.id}/check-in`);
  const signed = await order({ method: 'room', bookingId: guest.id });
  await own('POST', `/orders/${signed.o.id}/refunds`, { idempotencyKey: key(), paymentId: signed.p.id, amountMinor: 200, reason: 'cold' });
  const sold = await order({ method: 'cash' });
  const [table] = [await own('POST', '/dining/tables', { outletId: outlet.id, label: '1', seats: 2 })];
  for (const time of ['12:00', '15:00']) await own('POST', '/dining/reservations', { idempotencyKey: key(), outletId: outlet.id, tableId: table.id, date: plus(1), time, party: 2, guest: { name: 'R' } });
  await chargePastNights(pool);
  assert.deepEqual(await runMonitor(pool), []);

  // Faults no route allows, made straight in the database.
  const sql = (q: string, v: unknown[] = []) => withPlatform(pool, c => c.query(q, v));
  const finds = async (...expected: string[]) => assert.deepEqual([...new Set((await runMonitor(pool))!.map(p => p.check))].sort(), expected.sort());
  const owner = (await sql(`SELECT id FROM users WHERE email = 'o@h'`)).rows[0].id;

  await sql('UPDATE stock_balances SET qty = qty + 1, value_minor = value_minor + 5');
  await finds('stock_history', 'stock_in_books');
  await sql('UPDATE stock_balances SET qty = qty - 1, value_minor = value_minor - 5');

  await sql(`INSERT INTO payments (tenant_id, order_id, method, amount_minor, status, idempotency_key, captured_at) VALUES ($1, $2, 'cash', 500, 'captured', 'x', now())`, [tenant.id, sold.o.id]);
  await finds('sale_not_in_books', 'order_overpaid');
  await sql(`DELETE FROM payments WHERE idempotency_key = 'x'`);

  await sql('ALTER TABLE folio_entries DISABLE TRIGGER USER');
  await sql(`UPDATE folio_entries SET order_id = NULL WHERE amount_minor = 500`);
  await finds('room_payment_lost');
  await sql(`UPDATE folio_entries SET order_id = $1 WHERE amount_minor = 500`, [signed.o.id]);
  await sql(`INSERT INTO folio_entries (tenant_id, booking_id, kind, description, amount_minor, by, idempotency_key) VALUES ($1, $2, 'extra', 'x', 5, $3, 'x')`, [tenant.id, ahead.id, owner]);
  await finds('guest_bills_in_books');
  await sql(`DELETE FROM folio_entries WHERE idempotency_key = 'x'`);
  await sql(`UPDATE bookings SET status = 'checked_out' WHERE id = $1`, [ahead.id]);
  await finds('closed_bill_open', 'guest_bills_in_books');
  await sql(`UPDATE bookings SET status = 'booked' WHERE id = $1`, [ahead.id]);

  await sql('UPDATE booking_nights SET night = night - 3 WHERE booking_id = $1 AND night = $2', [guest.id, plus(1)]);
  await finds('night_not_charged');
  await sql('UPDATE booking_nights SET night = night + 3 WHERE booking_id = $1 AND night = $2', [guest.id, plus(-2)]);

  await sql('ALTER TABLE bookings DROP CONSTRAINT bookings_no_double');
  const later = await book(5, 1);
  await sql(`UPDATE bookings SET room_id = $2, arrival = $3, departure = $4 WHERE id = $1`, [later.id, rooms[0].id, plus(0), plus(1)]);
  await finds('room_double_booked');
  await sql('DELETE FROM booking_nights WHERE booking_id = $1', [later.id]);
  await sql('DELETE FROM bookings WHERE id = $1', [later.id]);

  await sql('ALTER TABLE reservations DROP CONSTRAINT reservations_no_double');
  await sql(`UPDATE reservations SET ends_at = ends_at + interval '3 hours'`);
  await finds('table_double_booked');
  await sql(`UPDATE reservations SET ends_at = ends_at - interval '3 hours'`);

  await sql('ALTER TABLE journal_lines DISABLE TRIGGER USER');
  await sql(`UPDATE journal_lines SET debit_minor = debit_minor + 1 WHERE id = (SELECT l.id FROM journal_lines l JOIN journal_entries e ON e.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id WHERE e.source = 'consumption' AND a.code = '5000' LIMIT 1)`);
  await finds('entry_unbalanced');

  const seen = await admin('GET', '/platform/monitor');
  assert.equal(seen.runs[0].problems[0].tenant, 'Hotel');
  await assert.rejects(own('GET', '/platform/monitor'), /401/);
});

test('the website quotes the same plans, prices and limits that are sold', async () => {
  const site = readFileSync(new URL('../../web/src/site/plans.ts', import.meta.url), 'utf8');
  for (const p of DEFAULT_PLANS) {
    const line = site.split('\n').find(l => l.includes(`name: '${p.name}'`));
    assert.ok(line, `${p.name} is missing from the website`);
    assert.match(line, new RegExp(`usd: ${p.priceUsdCents! / 100}\\b`));
    for (const limit of ['outlets', 'users']) assert.match(line, new RegExp(`${limit}: ${p.limits[limit] ?? 'null'}\\b`), `${p.name}: ${limit}`);
  }
});

test('plans are listed with their prices, cheapest first', async () => {
  const plans = await F.listPlans(pool);
  assert.deepEqual(plans.map(p => p.priceUsdCents), [900, 4900, 19900, 59900, 150000]);
  assert.equal(plans[0].limits.outlets, 1);
});
