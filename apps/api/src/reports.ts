import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';
import { dashboard, taxReport } from './reports-pg.ts';
import { dateRange } from './validate.ts';

const PERIODS = new Set([7, 30, 90]);

export async function reportRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const { pool, authorize, send } = d;
  if (`${req.method} ${url.pathname}` === 'GET /reports/tax') {
    const c = await authorize(req, 'pos', 'report.sales.view');
    if ('error' in c) { send(res, c.status, { error: c.error }); return true; }
    const range = dateRange(url);
    if (!range) { send(res, 400, { error: 'invalid_period' }); return true; }
    send(res, 200, await taxReport(pool, c.tenantId, range.from, range.to));
    return true;
  }
  if (`${req.method} ${url.pathname}` !== 'GET /reports/dashboard') return false;
  const c = await authorize(req, 'pos', 'report.sales.view');
  if ('error' in c) { send(res, c.status, { error: c.error }); return true; }
  const days = Number(url.searchParams.get('days') ?? 7);
  if (!PERIODS.has(days)) { send(res, 400, { error: 'invalid_period' }); return true; }
  const [permissions, modules] = await Promise.all([F.permissionsForUser(pool, c.user), F.tenantModules(pool, c.tenantId)]);
  const may = (module: string, permission: string) => modules.includes(module) && permissions.has(permission);
  send(res, 200, await dashboard(pool, c.tenantId, days, url.searchParams.get('outletId'), {
    inventory: may('inventory', 'inv.stock.view'), purchasing: may('procurement', 'proc.po.view'),
    invoices: may('procurement', 'proc.invoice.view'), cash: may('pos', 'pos.shift.view'),
  }));
  return true;
}
