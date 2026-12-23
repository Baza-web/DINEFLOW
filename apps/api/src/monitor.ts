// Checks, across every restaurant, that the figures which must agree do agree. Each check works the
// answer out a second way, from the raw records, so it also catches faults in the code that wrote them.
// It only reads and reports: nothing is ever corrected automatically.
import type pg from 'pg';
import { withPlatform } from './db.ts';

export interface Problem { check: string; tenantId: string; tenant: string; count: number; example: string }
interface Check { code: string; about: string; sql: string }

// Ledger balance of an account per tenant, debits less credits.
const LEDGER = `ledger AS (SELECT a.tenant_id, a.code, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_lines l JOIN accounts a ON a.id = l.account_id GROUP BY a.tenant_id, a.code)`;
// When a tenant's books began: at the plan change that turned them on, or else at the first entry.
// (Sources left out can carry an earlier date than the day they were posted.)
const BOOKS = `books AS (SELECT s.tenant_id, COALESCE(s.books_since, MIN(e.at)) AS since FROM subscriptions s JOIN plan_modules m ON m.plan_id = s.plan_id AND m.module = 'finance' JOIN journal_entries e ON e.tenant_id = s.tenant_id WHERE e.source NOT IN ('manual','reversal','royalty','royalty_paid','room_night') GROUP BY s.tenant_id, s.books_since)`;
const FOLIO = `folio AS (SELECT b.tenant_id, b.id, b.number, b.status, COALESCE(SUM(f.amount_minor), 0) AS balance FROM bookings b LEFT JOIN folio_entries f ON f.booking_id = b.id GROUP BY b.id)`;

// Every query returns one row per fault: tenant_id and a short, readable example.
const CHECKS: Check[] = [
  { code: 'entry_unbalanced', about: 'Every journal entry has equal debits and credits', sql: `
    SELECT e.tenant_id, 'Entry ' || e.number AS example FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id GROUP BY e.id HAVING SUM(l.debit_minor) <> SUM(l.credit_minor)` },
  { code: 'stock_history', about: 'Stock on hand equals everything received, used and counted', sql: `
    SELECT b.tenant_id, i.name || ': ' || b.qty || ' on hand, ' || COALESCE(m.qty, 0) || ' from its history' AS example
    FROM stock_balances b JOIN ingredients i ON i.id = b.ingredient_id
    LEFT JOIN (SELECT outlet_id, ingredient_id, SUM(qty) AS qty, SUM(value_minor) AS value FROM movements GROUP BY 1, 2) m ON m.outlet_id = b.outlet_id AND m.ingredient_id = b.ingredient_id
    WHERE b.qty <> COALESCE(m.qty, 0) OR b.value_minor <> COALESCE(m.value, 0)` },
  { code: 'stock_in_books', about: 'The stock account equals the value of stock on hand', sql: `
    WITH ${LEDGER}, ${BOOKS}, stock AS (SELECT tenant_id, SUM(value_minor) AS value FROM stock_balances GROUP BY tenant_id)
    SELECT k.tenant_id, 'Books ' || COALESCE(l.net, 0) || ', stock ' || COALESCE(s.value, 0) AS example FROM books k
    LEFT JOIN ledger l ON l.tenant_id = k.tenant_id AND l.code = '1200' LEFT JOIN stock s ON s.tenant_id = k.tenant_id
    WHERE COALESCE(l.net, 0) <> COALESCE(s.value, 0)` },
  { code: 'sale_not_in_books', about: 'Every payment and refund is in the books for the right amount', sql: `
    WITH ${BOOKS}, money AS (
      SELECT tenant_id, 'payment:' || id AS key, amount_minor, captured_at AS at, order_id FROM payments WHERE status = 'captured'
      UNION ALL SELECT tenant_id, 'refund:' || id, amount_minor, at, order_id FROM refunds)
    SELECT m.tenant_id, 'Order #' || o.number || ', ' || split_part(m.key, ':', 1) || ' of ' || m.amount_minor AS example
    FROM money m JOIN books k ON k.tenant_id = m.tenant_id AND m.at >= k.since JOIN orders o ON o.id = m.order_id
    LEFT JOIN journal_entries e ON e.tenant_id = m.tenant_id AND e.source_key = m.key
    WHERE m.amount_minor > 0 AND m.amount_minor IS DISTINCT FROM (SELECT SUM(debit_minor) FROM journal_lines WHERE journal_entry_id = e.id)` },
  { code: 'supplier_not_in_books', about: 'Every supplier invoice and payment is in the books for the right amount', sql: `
    WITH ${BOOKS}, due AS (
      SELECT i.tenant_id, 'invoice:' || i.id AS key, '2000' AS account, i.total_minor AS amount, i.created_at AS at, i.invoice_number, 'invoice ' AS what FROM supplier_invoices i
      UNION ALL SELECT i.tenant_id, 'invoice_cancelled:' || i.id, '2000', -i.total_minor, i.cancelled_at, i.invoice_number, 'cancelled invoice ' FROM supplier_invoices i WHERE i.cancelled_at IS NOT NULL
      UNION ALL SELECT p.tenant_id, 'supplier_payment:' || p.id, CASE WHEN p.kind = 'money_back' THEN '5050' ELSE '2000' END, CASE WHEN p.kind = 'money_back' THEN p.amount_minor ELSE -p.amount_minor END, p.at, i.invoice_number, 'payment of invoice ' FROM supplier_payments p JOIN supplier_invoices i ON i.id = p.invoice_id)
    SELECT d.tenant_id, 'Supplier ' || d.what || d.invoice_number AS example FROM due d JOIN books k ON k.tenant_id = d.tenant_id AND d.at >= k.since
    WHERE d.amount IS DISTINCT FROM (SELECT SUM(l.credit_minor - l.debit_minor) FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id JOIN accounts a ON a.id = l.account_id AND a.code = d.account WHERE e.tenant_id = d.tenant_id AND e.source_key = d.key)` },
  { code: 'cash_unexplained', about: 'Cash put in or taken out of a drawer matches the record it was for', sql: `
    WITH ${BOOKS} SELECT m.tenant_id, replace(m.kind, '_', ' ') || ' of ' || abs(m.amount_minor) AS example
    FROM cash_movements m LEFT JOIN books k ON k.tenant_id = m.tenant_id AND m.at >= k.since
    WHERE CASE
      WHEN m.kind IN ('bank','expense') THEN k.since IS NOT NULL AND abs(m.amount_minor) IS DISTINCT FROM (SELECT SUM(l.debit_minor) FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id WHERE e.tenant_id = m.tenant_id AND e.source_key = 'cash:' || m.id)
      WHEN m.kind = 'supplier' THEN NOT EXISTS (SELECT 1 FROM supplier_payments p WHERE p.tenant_id = m.tenant_id AND p.method = 'cash' AND p.at = m.at AND p.amount_minor = CASE WHEN p.kind = 'money_back' THEN m.amount_minor ELSE -m.amount_minor END)
      WHEN m.kind = 'stock' THEN NOT EXISTS (SELECT 1 FROM movements s WHERE s.tenant_id = m.tenant_id AND s.type = 'receipt' AND s.at = m.at)
      WHEN m.kind IN ('guest_payment','guest_refund') THEN NOT EXISTS (SELECT 1 FROM folio_entries f WHERE f.tenant_id = m.tenant_id AND f.method = 'cash' AND f.at = m.at AND f.amount_minor = -m.amount_minor)
      ELSE false END` },
  { code: 'drawer_in_books', about: 'What each closed drawer was over or short is in the books', sql: `
    WITH ${BOOKS} SELECT s.tenant_id, 'Drawer closed ' || s.closed_at::date || ', ' || (s.counted_minor - s.expected_minor) AS example
    FROM cash_shifts s JOIN books k ON k.tenant_id = s.tenant_id AND s.closed_at >= k.since
    WHERE s.counted_minor - s.expected_minor <> COALESCE((
      SELECT SUM(l.credit_minor - l.debit_minor) FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id JOIN accounts a ON a.id = l.account_id AND a.code = '5200'
      WHERE e.tenant_id = s.tenant_id AND e.source_key = ANY(ARRAY(SELECT 'late:' || p.id FROM payments p WHERE p.shift_id = s.id AND p.arrived_at IS NOT NULL UNION ALL SELECT 'recount:' || c.id FROM cash_movements c WHERE c.shift_id = s.id UNION ALL SELECT 'counted:' || c.id FROM cash_recounts c WHERE c.shift_id = s.id) || ('shift:' || s.id))), 0)` },
  { code: 'order_total', about: 'Every order adds up: its lines, less the discount, with service charge and tax, make its total', sql: `
    SELECT o.tenant_id, 'Order #' || o.number AS example FROM orders o
    LEFT JOIN (SELECT order_id, SUM(qty * unit_price_minor) AS value FROM order_lines GROUP BY order_id) l ON l.order_id = o.id
    WHERE o.subtotal_minor <> COALESCE(l.value, 0) OR o.tax_minor <> (SELECT COALESCE(SUM((t->>'minor')::bigint), 0) FROM jsonb_array_elements(o.taxes) t)
      OR o.total_minor <> o.subtotal_minor - o.discount_minor + o.service_minor + CASE WHEN o.tax_included THEN 0 ELSE o.tax_minor END
      OR (NOT o.tax_included AND o.net_minor <> o.subtotal_minor - o.discount_minor)` },
  { code: 'tax_taken', about: 'The tax and service charge in the money received are what the bills say', sql: `
    SELECT o.tenant_id, 'Order #' || o.number || ', tax ' || o.tax_minor || ', received ' || m.tax AS example FROM orders o
    JOIN LATERAL (SELECT COALESCE(SUM(amount), 0) AS paid, COALESCE(SUM(tax), 0) AS tax, COALESCE(SUM(service), 0) AS service, COUNT(*) AS n FROM (
      SELECT amount_minor AS amount, tax_minor AS tax, service_minor AS service FROM payments WHERE order_id = o.id AND status = 'captured'
      UNION ALL SELECT -amount_minor, -tax_minor, -service_minor FROM refunds WHERE order_id = o.id) x) m ON m.n > 0
    -- A payment of a cent or two cannot always hold its share, so each may be out by one.
    WHERE o.total_minor > 0 AND (abs(m.tax - o.tax_minor * m.paid::numeric / o.total_minor) > m.n OR abs(m.service - (o.total_minor - o.tax_minor - o.net_minor) * m.paid::numeric / o.total_minor) > m.n)` },
  { code: 'tax_in_books', about: 'The tax and service charge in the books are what was received or charged to rooms', sql: `
    WITH ${BOOKS}, money AS (
      SELECT tenant_id, 'payment:' || id AS key, tax_minor AS tax, service_minor AS service, captured_at AS at FROM payments WHERE status = 'captured'
      UNION ALL SELECT tenant_id, 'refund:' || id, -tax_minor, -service_minor, at FROM refunds
      UNION ALL SELECT tenant_id, CASE WHEN kind = 'night' THEN 'night:' || booking_id || ':' || night ELSE 'folio:' || id END, tax_minor, service_minor, at FROM folio_entries WHERE kind IN ('night','extra','adjustment'))
    SELECT m.tenant_id, replace(m.key, ':', ' ') AS example FROM money m JOIN books k ON k.tenant_id = m.tenant_id AND m.at >= k.since
    JOIN journal_entries e ON e.tenant_id = m.tenant_id AND e.source_key = m.key
    JOIN LATERAL (SELECT COALESCE(SUM(l.credit_minor - l.debit_minor) FILTER (WHERE a.code = '2400'), 0) AS tax, COALESCE(SUM(l.credit_minor - l.debit_minor) FILTER (WHERE a.code = '4050'), 0) AS service
      FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = e.id) b ON true
    WHERE b.tax <> m.tax OR b.service <> m.service` },
  { code: 'guest_order', about: 'Every guest order that was accepted became an order for the same amount', sql: `
    SELECT q.tenant_id, 'Order #' || o.number AS example FROM qr_orders q JOIN orders o ON o.id = q.order_id WHERE o.subtotal_minor <> q.subtotal_minor OR o.outlet_id <> q.outlet_id OR o.tenant_id <> q.tenant_id` },
  { code: 'order_overpaid', about: 'No order has more money taken than its total, or more refunded than paid', sql: `
    SELECT o.tenant_id, 'Order #' || o.number AS example FROM orders o
    JOIN LATERAL (SELECT COALESCE(SUM(amount_minor), 0) AS paid FROM payments WHERE order_id = o.id AND status = 'captured') p ON true
    JOIN LATERAL (SELECT COALESCE(SUM(amount_minor), 0) AS back FROM refunds WHERE order_id = o.id) r ON true
    WHERE r.back > p.paid OR p.paid - r.back > CASE WHEN o.status = 'cancelled' THEN 0 ELSE o.total_minor END` },
  { code: 'room_double_booked', about: 'No room has two guests, or two bookings for one night', sql: `
    SELECT a.tenant_id, 'Bookings #' || a.number || ' and #' || b.number AS example FROM bookings a JOIN bookings b ON b.room_id = a.room_id AND b.number > a.number
    WHERE a.status IN ('booked','in_house') AND b.status IN ('booked','in_house') AND (daterange(a.arrival, a.departure) && daterange(b.arrival, b.departure) OR (a.status = 'in_house' AND b.status = 'in_house'))` },
  { code: 'table_double_booked', about: 'No table has two parties at one time', sql: `
    SELECT a.tenant_id, 'Table ' || t.label AS example FROM reservations a JOIN reservations b ON b.table_id = a.table_id AND b.id > a.id JOIN dining_tables t ON t.id = a.table_id
    WHERE a.status IN ('booked','seated') AND b.status IN ('booked','seated') AND (tstzrange(a.starts_at, a.ends_at) && tstzrange(b.starts_at, b.ends_at) OR (a.status = 'seated' AND b.status = 'seated'))` },
  { code: 'guest_bills_in_books', about: 'Guest accounts and deposits in the books equal the guest bills', sql: `
    WITH ${LEDGER}, ${BOOKS}, ${FOLIO}, bills AS (
      SELECT tenant_id, SUM(balance) FILTER (WHERE status <> 'booked') AS owed, SUM(balance) FILTER (WHERE status = 'booked') AS deposits FROM folio GROUP BY tenant_id)
    SELECT b.tenant_id, 'Books ' || COALESCE(g.net, 0) || ' and ' || COALESCE(d.net, 0) || ', bills ' || COALESCE(b.owed, 0) || ' and ' || COALESCE(b.deposits, 0) AS example
    FROM bills b JOIN books k ON k.tenant_id = b.tenant_id
    LEFT JOIN ledger g ON g.tenant_id = b.tenant_id AND g.code = '1150' LEFT JOIN ledger d ON d.tenant_id = b.tenant_id AND d.code = '2300'
    WHERE COALESCE(g.net, 0) <> COALESCE(b.owed, 0) OR COALESCE(d.net, 0) <> COALESCE(b.deposits, 0)` },
  { code: 'closed_bill_open', about: 'A finished booking owes nothing and is owed nothing', sql: `
    WITH ${FOLIO} SELECT tenant_id, 'Booking #' || number || ' has ' || balance || ' left' AS example FROM folio WHERE status IN ('checked_out','cancelled','no_show') AND balance <> 0` },
  { code: 'room_payment_lost', about: 'Every order signed to a room is on that guest\'s bill', sql: `
    WITH signed AS (
      SELECT p.tenant_id, p.booking_id, p.order_id, SUM(p.amount_minor - COALESCE((SELECT SUM(amount_minor) FROM refunds r WHERE r.payment_id = p.id), 0)) AS due
      FROM payments p WHERE p.booking_id IS NOT NULL AND p.status = 'captured' GROUP BY 1, 2, 3)
    SELECT s.tenant_id, 'Order #' || o.number AS example FROM signed s JOIN orders o ON o.id = s.order_id
    WHERE s.due <> COALESCE((SELECT SUM(amount_minor) FROM folio_entries f WHERE f.booking_id = s.booking_id AND f.order_id = s.order_id), 0)` },
  { code: 'night_not_charged', about: 'Nights that have passed are on the guest\'s bill', sql: `
    SELECT b.tenant_id, 'Booking #' || b.number || ', night of ' || n.night AS example FROM booking_nights n JOIN bookings b ON b.id = n.booking_id JOIN tenants t ON t.id = b.tenant_id
    WHERE NOT n.charged AND b.status IN ('in_house','checked_out') AND n.night < (now() AT TIME ZONE t.timezone - interval '3 hours')::date
    UNION ALL SELECT b.tenant_id, 'Booking #' || b.number || ' does not add up' FROM bookings b
    WHERE COALESCE((SELECT SUM(total_minor) FROM booking_nights WHERE booking_id = b.id AND charged), 0) <> COALESCE((SELECT SUM(amount_minor) FROM folio_entries WHERE booking_id = b.id AND kind = 'night'), 0)` },
  { code: 'room_charges', about: 'Room bills carry the service charge and tax of the rates agreed at booking', sql: `
    SELECT b.tenant_id, 'Booking #' || b.number || ', night of ' || n.night AS example FROM booking_nights n JOIN bookings b ON b.id = n.booking_id
    CROSS JOIN LATERAL (SELECT round(n.rate_minor * (b.stay_rates->>'serviceBp')::numeric / 10000) AS service, (b.stay_rates->>'taxIncluded')::boolean AS included, jsonb_array_length(b.stay_rates->'taxes') AS taxes) r
    LEFT JOIN folio_entries f ON f.booking_id = b.id AND f.night = n.night
    WHERE (NOT r.included AND n.net_minor <> n.rate_minor) OR ((r.included OR r.taxes = 0) AND n.total_minor <> n.rate_minor + r.service)
      OR (n.charged AND n.rate_minor > 0 AND (f.service_minor <> r.service OR (NOT r.included AND f.amount_minor - f.tax_minor - f.service_minor <> n.net_minor)
        OR f.tax_minor <> (SELECT COALESCE(SUM((t->>'minor')::bigint), 0) FROM jsonb_array_elements(f.taxes) t)))` },
];

// Holds a lock for its whole length, so several API instances never run it at once. The result is
// kept for 90 days.
export async function runMonitor(pool: pg.Pool): Promise<Problem[] | undefined> {
  const started = Date.now();
  return withPlatform(pool, async client => {
    if (!(await client.query('SELECT pg_try_advisory_xact_lock(727002) AS mine')).rows[0].mine) return undefined;
    await client.query('SET LOCAL statement_timeout = 0');
    const problems: Problem[] = [];
    for (const c of CHECKS) {
      const text = `SELECT f.tenant_id, t.name, COUNT(*)::int AS n, MIN(f.example) AS example FROM (${c.sql}) f JOIN tenants t ON t.id = f.tenant_id GROUP BY f.tenant_id, t.name ORDER BY t.name`;
      const found = await client.query({ text, query_timeout: 600_000 } as pg.QueryConfig);
      for (const r of found.rows) problems.push({ check: c.code, tenantId: r.tenant_id, tenant: r.name, count: r.n, example: r.example });
    }
    await client.query('INSERT INTO monitor_runs (took_ms, tenants, checks, problems) SELECT $1, COUNT(*), $2, $3 FROM tenants', [Date.now() - started, CHECKS.length, JSON.stringify(problems)]);
    await client.query(`DELETE FROM monitor_runs WHERE at < now() - interval '90 days'`);
    for (const p of problems) console.error(`MONITOR ${p.check}: ${p.tenantId} (${p.count}) ${p.example}`);
    return problems;
  }, { snapshot: true });
}

export async function latestRuns(pool: pg.Pool) {
  return withPlatform(pool, async client => ({
    checks: CHECKS.map(({ code, about }) => ({ code, about })),
    runs: (await client.query(`SELECT floor(extract(epoch FROM at) * 1000)::float8 AS at, took_ms AS "tookMs", tenants, checks, problems FROM monitor_runs ORDER BY id DESC LIMIT 48`)).rows,
  }));
}
