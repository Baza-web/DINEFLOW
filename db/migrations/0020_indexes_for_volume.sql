-- Indexes for lookups that would otherwise read a restaurant's whole history.
BEGIN;
CREATE INDEX orders_open ON orders (tenant_id, outlet_id) WHERE status NOT IN ('completed','cancelled');
CREATE INDEX booking_nights_tenant_night ON booking_nights (tenant_id, night);
CREATE INDEX cash_shifts_outlet_closed ON cash_shifts (outlet_id, closed_at);
CREATE INDEX movements_revalued ON movements (tenant_id) WHERE type = 'revaluation';
CREATE INDEX payments_pending ON payments (tenant_id) WHERE status = 'pending';
COMMIT;
