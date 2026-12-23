// Read-only figures for the dashboard. "Sales" means money actually received (captured payments
// less refunds, without tax and service
// charge) on the day it was received, in the tenant's own time zone. The ledger posts sales the
// same way, so the two agree unless someone posts to the sales accounts by hand.
import { MINE, withTenant, type Db } from './db.ts';

export interface DashboardAccess { inventory: boolean; purchasing: boolean; invoices: boolean; cash: boolean }

export async function dashboard(db: Db, tenantId: string, days: number, outletId: string | null, access: DashboardAccess) {
  return withTenant(db, tenantId, async client => {
    const { tz, today } = (await client.query('SELECT timezone AS tz, (now() AT TIME ZONE timezone)::date AS today FROM tenants WHERE id = $1', [tenantId])).rows[0];
    const num = (v: unknown) => Number(v ?? 0);

    // Two back-to-back windows, so the previous one gives the comparison.
    const daily = (await client.query(
      `WITH money AS (
         SELECT (p.captured_at AT TIME ZONE $2)::date AS day, p.amount_minor - p.tax_minor - p.service_minor AS net, p.order_id, p.method
         FROM payments p WHERE p.${MINE} AND p.status = 'captured' AND p.captured_at > now() - make_interval(days => $3 * 2 + 1)
         UNION ALL
         SELECT (r.at AT TIME ZONE $2)::date, -(r.amount_minor - r.tax_minor - r.service_minor), r.order_id, p.method
         FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.${MINE} AND r.at > now() - make_interval(days => $3 * 2 + 1)
       ), sales AS (
         SELECT m.day, SUM(m.net) AS net FROM money m JOIN orders o ON o.id = m.order_id
         WHERE $4::uuid IS NULL OR o.outlet_id = $4 GROUP BY m.day
       ), placed AS (
         SELECT (created_at AT TIME ZONE $2)::date AS day, COUNT(*) AS n, SUM(net_minor) AS value FROM orders
         WHERE ${MINE} AND status <> 'cancelled' AND created_at > now() - make_interval(days => $3 * 2 + 1) AND ($4::uuid IS NULL OR outlet_id = $4)
         GROUP BY 1
       )
       SELECT d::date AS day, COALESCE(s.net, 0) AS net, COALESCE(p.n, 0) AS orders, COALESCE(p.value, 0) AS value
       FROM generate_series($1::date - ($3 * 2 - 1), $1::date, interval '1 day') d
       LEFT JOIN sales s ON s.day = d::date LEFT JOIN placed p ON p.day = d::date ORDER BY d`,
      [today, tz, days, outletId],
    )).rows.map(r => ({ date: r.day as string, salesMinor: num(r.net), orders: num(r.orders), orderValueMinor: num(r.value) }));
    const total = (rows: typeof daily) => {
      const orders = rows.reduce((s, r) => s + r.orders, 0);
      const value = rows.reduce((s, r) => s + r.orderValueMinor, 0);
      return { salesMinor: rows.reduce((s, r) => s + r.salesMinor, 0), orders, averageOrderMinor: orders ? Math.round(value / orders) : null };
    };

    // The first bound lets an index narrow it down; the second is the exact day.
    const since = 'now() - make_interval(days => $3::int + 1)';
    const inWindow = `o.${MINE} AND o.created_at > ${since} AND (o.created_at AT TIME ZONE $2)::date > $1::date - $3::int AND o.status <> 'cancelled' AND ($4::uuid IS NULL OR o.outlet_id = $4)`;
    const topItems = (await client.query(
      // A combo counts as one thing sold, together with what its parts added to the price.
      `SELECT m.id AS item_id, MAX(m.name) AS name, SUM(l.qty) FILTER (WHERE l.part_of IS NULL) AS qty, SUM(l.qty * l.unit_price_minor) AS value
       FROM order_lines l JOIN orders o ON o.id = l.order_id LEFT JOIN order_lines c ON c.id = l.part_of JOIN menu_items m ON m.id = COALESCE(c.item_id, l.item_id)
       WHERE ${inWindow} GROUP BY m.id ORDER BY value DESC, name LIMIT 6`,
      [today, tz, days, outletId],
    )).rows.map(r => ({ itemId: r.item_id, name: r.name, qty: num(r.qty), valueMinor: num(r.value) }));

    const money = (group: string, name: string) => client.query(
      `SELECT ${name} AS key, SUM(x.net) AS net FROM (
         SELECT p.order_id, p.method, p.amount_minor - p.tax_minor - p.service_minor AS net FROM payments p
         WHERE p.${MINE} AND p.status = 'captured' AND p.captured_at > ${since} AND (p.captured_at AT TIME ZONE $2)::date > $1::date - $3::int
         UNION ALL
         SELECT r.order_id, p.method, -(r.amount_minor - r.tax_minor - r.service_minor) FROM refunds r JOIN payments p ON p.id = r.payment_id
         WHERE r.${MINE} AND r.at > ${since} AND (r.at AT TIME ZONE $2)::date > $1::date - $3::int
       ) x JOIN orders o ON o.id = x.order_id JOIN outlets ot ON ot.id = o.outlet_id
       WHERE $4::uuid IS NULL OR o.outlet_id = $4 GROUP BY ${group} ORDER BY 2 DESC`,
      [today, tz, days, outletId],
    ).then(r => r.rows.map(x => ({ name: x.key as string, salesMinor: num(x.net) })));

    const count = async (sql: string, params: unknown[] = []) => num((await client.query(sql, params)).rows[0].n);
    const atOutlet = '($1::uuid IS NULL OR outlet_id = $1)';
    const attention = {
      openOrders: await count(`SELECT COUNT(*) AS n FROM orders WHERE ${MINE} AND status NOT IN ('completed','cancelled') AND ${atOutlet}`, [outletId]),
      pendingPayments: await count(`SELECT COUNT(*) AS n FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.${MINE} AND p.status = 'pending' AND ($1::uuid IS NULL OR o.outlet_id = $1)`, [outletId]),
      openShifts: access.cash ? await count(`SELECT COUNT(*) AS n FROM cash_shifts WHERE ${MINE} AND closed_at IS NULL AND ${atOutlet}`, [outletId]) : null,
      lowStock: access.inventory ? await count(`SELECT COUNT(*) AS n FROM stock_balances b JOIN ingredients i ON i.id = b.ingredient_id WHERE b.${MINE} AND b.qty <= i.reorder_level AND ${atOutlet}`, [outletId]) : null,
      ordersToApprove: access.purchasing ? await count(`SELECT COUNT(*) AS n FROM purchase_orders WHERE ${MINE} AND status = 'draft' AND ${atOutlet}`, [outletId]) : null,
      overdueInvoices: access.invoices ? await count(
        `SELECT COUNT(*) AS n FROM supplier_invoices i JOIN purchase_orders po ON po.id = i.purchase_order_id
         WHERE i.${MINE} AND i.due_date < $2::date AND ($1::uuid IS NULL OR po.outlet_id = $1)
           AND i.total_minor > COALESCE((SELECT SUM(p.amount_minor) FROM supplier_payments p WHERE p.invoice_id = i.id), 0)`,
        [outletId, today],
      ) : null,
    };

    const current = daily.slice(days);
    return {
      days, today: today as string, daily: current.map(({ orderValueMinor: _, ...d }) => d),
      current: total(current), previous: total(daily.slice(0, days)), todaySalesMinor: daily.at(-1)!.salesMinor, todayOrders: daily.at(-1)!.orders,
      topItems, byMethod: await money('x.method', 'x.method'), byOutlet: await money('ot.id', 'ot.name'), attention,
    };
  });
}

// Tax and service charge per outlet, which the owner's tax return is made from. Orders count when the money
// is received, less refunds; room bills when the night or extra is charged, as in the books. An order's tax is shared between its taxes in the way its bill shares it.
export async function taxReport(db: Db, tenantId: string, from: string, to: string) {
  return withTenant(db, tenantId, async client => {
    const rows = (await client.query(
      `WITH money AS (
         SELECT order_id, amount_minor AS amount, tax_minor AS tax, service_minor AS service, captured_at AS at FROM payments WHERE ${MINE} AND status = 'captured'
         UNION ALL SELECT order_id, -amount_minor, -tax_minor, -service_minor, at FROM refunds WHERE ${MINE}
       ), inside AS (
         SELECT o.outlet_id, o.taxes, o.tax_minor, m.* FROM money m JOIN orders o ON o.id = m.order_id
         WHERE m.at >= ($1::date)::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $3) AND m.at < ($2::date + 1)::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $3)
       ), stays AS (
         SELECT b.outlet_id, e.amount_minor AS amount, e.tax_minor AS tax, e.service_minor AS service, e.taxes FROM folio_entries e JOIN bookings b ON b.id = e.booking_id
         WHERE e.${MINE} AND e.kind IN ('night','extra','adjustment','cancellation') AND COALESCE(e.night, (e.at AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $3))::date) BETWEEN $1 AND $2
       ), named AS (
         SELECT false AS rooms, i.outlet_id, e->>'name' AS name, (e->>'bp')::int AS bp, i.tax * (e->>'minor')::numeric / i.tax_minor AS minor FROM inside i CROSS JOIN jsonb_array_elements(i.taxes) e WHERE i.tax_minor > 0
         UNION ALL SELECT true, s.outlet_id, e->>'name', (e->>'bp')::int, (e->>'minor')::numeric FROM stays s CROSS JOIN jsonb_array_elements(s.taxes) e
       )
       SELECT ot.id, ot.name, ot.tax_number, s.rooms, s.amount, s.tax, s.service, COALESCE(t.taxes, '[]') AS taxes
       FROM (SELECT false AS rooms, outlet_id, SUM(amount) AS amount, SUM(tax) AS tax, SUM(service) AS service FROM inside GROUP BY outlet_id
             UNION ALL SELECT true, outlet_id, SUM(amount), SUM(tax), SUM(service) FROM stays GROUP BY outlet_id) s JOIN outlets ot ON ot.id = s.outlet_id
       LEFT JOIN LATERAL (SELECT json_agg(json_build_object('name', x.name, 'bp', x.bp, 'minor', x.minor) ORDER BY x.name, x.bp) AS taxes FROM (
         SELECT n.name, n.bp, round(SUM(n.minor)) AS minor FROM named n WHERE n.outlet_id = ot.id AND n.rooms = s.rooms GROUP BY 1, 2) x) t ON true
       ORDER BY ot.name, s.rooms`, [from, to, tenantId])).rows;
    const outlets = rows.map(r => ({
      outletId: r.id as string, name: r.name as string, rooms: r.rooms as boolean, taxNumber: r.tax_number as string | null, totalMinor: Number(r.amount),
      salesMinor: Number(r.amount) - Number(r.tax) - Number(r.service), serviceMinor: Number(r.service), taxMinor: Number(r.tax), taxes: r.taxes as { name: string; bp: number; minor: number }[],
    }));
    return { from, to, outlets };
  });
}
