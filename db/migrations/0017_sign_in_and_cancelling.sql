BEGIN;
SELECT set_config('app.tenant_id', 'platform', true);

-- People sign in with the name of their business, so two cannot share one.
UPDATE tenants t SET name = name || ' ' || left(id::text, 4)
WHERE EXISTS (SELECT 1 FROM tenants o WHERE lower(o.name) = lower(t.name) AND (o.created_at, o.id) < (t.created_at, t.id));
CREATE UNIQUE INDEX tenants_name ON tenants (lower(name));
-- A phone writes the first letter of an address as a capital.
CREATE UNIQUE INDEX users_email ON users (tenant_id, lower(email)) NULLS NOT DISTINCT;

-- Cancelling an order that the kitchen has started is a step above cancelling a new one.
ALTER TABLE orders ADD COLUMN cancel_reason text CHECK (length(cancel_reason) BETWEEN 1 AND 200);
INSERT INTO role_permissions (role_id, permission)
SELECT DISTINCT role_id, 'pos.order.void' FROM role_permissions WHERE permission = 'pos.order.discount'
ON CONFLICT DO NOTHING;

COMMIT;
