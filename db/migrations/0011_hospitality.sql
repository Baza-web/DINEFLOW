-- Hotel rooms, bookings and guest bills; dining tables and reservations; plan prices; monitor results.
BEGIN;

-- Forced RLS applies to the migrating role too, so the data changes below need this.
SELECT set_config('app.tenant_id', 'platform', true);

-- Lets a constraint combine "same room" with "overlapping dates".
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE guests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  phone text CHECK (length(phone) <= 40),
  email text CHECK (length(email) <= 254),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX guests_tenant_name ON guests (tenant_id, lower(name));

-- ---------- Hotel ----------
CREATE TABLE room_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  sleeps int NOT NULL CHECK (sleeps BETWEEN 1 AND 20),
  rate_minor bigint NOT NULL CHECK (rate_minor >= 0),
  weekend_rate_minor bigint CHECK (weekend_rate_minor >= 0),
  -- What one cleaning uses from stock: [{ingredientId, qty}], the same shape as a recipe.
  supplies jsonb NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX room_types_name ON room_types (outlet_id, lower(name));

-- A price for certain dates (high season, a festival) that replaces the normal one.
CREATE TABLE room_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  room_type_id uuid NOT NULL REFERENCES room_types(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  first_night date NOT NULL,
  last_night date NOT NULL CHECK (last_night >= first_night),
  rate_minor bigint NOT NULL CHECK (rate_minor >= 0),
  CONSTRAINT room_rates_no_overlap EXCLUDE USING gist (room_type_id WITH =, daterange(first_night, last_night, '[]') WITH &&)
);

CREATE TABLE rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  room_type_id uuid NOT NULL REFERENCES room_types(id),
  number text NOT NULL CHECK (length(number) BETWEEN 1 AND 10),
  housekeeping text NOT NULL DEFAULT 'clean' CHECK (housekeeping IN ('clean','dirty')),
  in_service boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX rooms_number ON rooms (outlet_id, lower(number));

CREATE TABLE booking_number_seq (tenant_id uuid PRIMARY KEY REFERENCES tenants(id), next_number bigint NOT NULL);

CREATE TABLE bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  number bigint NOT NULL,
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  room_id uuid NOT NULL REFERENCES rooms(id),
  guest_id uuid NOT NULL REFERENCES guests(id),
  guests_count int NOT NULL CHECK (guests_count BETWEEN 1 AND 20),
  arrival date NOT NULL,
  departure date NOT NULL CHECK (departure > arrival AND departure - arrival <= 365),
  status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','in_house','checked_out','cancelled','no_show')),
  source text NOT NULL DEFAULT 'direct' CHECK (length(source) <= 40),
  note text CHECK (length(note) <= 500),
  closed_reason text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  checked_in_by uuid REFERENCES users(id),
  checked_in_at timestamptz,
  checked_out_at timestamptz,
  idempotency_key text NOT NULL,
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, idempotency_key),
  -- Two live bookings can never hold the same room on the same night. The departure day is free
  -- for the next guest to arrive.
  CONSTRAINT bookings_no_double EXCLUDE USING gist (room_id WITH =, daterange(arrival, departure) WITH &&) WHERE (status IN ('booked','in_house'))
);
CREATE INDEX bookings_tenant_status ON bookings (tenant_id, status, arrival);
CREATE INDEX bookings_guest ON bookings (guest_id);

-- The agreed price of each night, fixed when it is booked.
CREATE TABLE booking_nights (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  booking_id uuid NOT NULL REFERENCES bookings(id),
  night date NOT NULL,
  rate_minor bigint NOT NULL CHECK (rate_minor >= 0),
  charged boolean NOT NULL DEFAULT false,
  PRIMARY KEY (booking_id, night)
);
CREATE INDEX booking_nights_due ON booking_nights (tenant_id, night) WHERE NOT charged;

-- The guest's bill. Positive = the guest owes it; negative = money received or taken off.
CREATE TABLE folio_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  booking_id uuid NOT NULL REFERENCES bookings(id),
  kind text NOT NULL CHECK (kind IN ('night','order','extra','adjustment','payment','refund','cancellation')),
  description text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  method text CHECK (method IN ('cash','card','bank')),
  order_id uuid REFERENCES orders(id),
  by uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now(),
  idempotency_key text,
  UNIQUE (tenant_id, idempotency_key),
  CHECK ((kind IN ('payment','refund')) = (method IS NOT NULL)),
  CHECK (kind NOT IN ('payment','adjustment') OR amount_minor < 0),
  CHECK (kind NOT IN ('night','extra','refund','cancellation') OR amount_minor > 0)
);
CREATE INDEX folio_entries_booking ON folio_entries (booking_id, at);
CREATE TRIGGER folio_entries_no_change BEFORE UPDATE OR DELETE ON folio_entries FOR EACH ROW EXECUTE FUNCTION money_record_immutable();

-- A restaurant bill signed to a room.
ALTER TABLE payments ADD COLUMN booking_id uuid REFERENCES bookings(id), ADD CONSTRAINT payments_booking_is_room CHECK (booking_id IS NULL OR method = 'room');

-- Cash taken from and given back to hotel guests goes through the same drawer.
ALTER TABLE cash_movements DROP CONSTRAINT cash_movements_kind_check, DROP CONSTRAINT cash_movements_check;
ALTER TABLE cash_movements
  ADD CONSTRAINT cash_movements_kind_check CHECK (kind IN ('bank','expense','to_safe','from_safe','supplier','stock','guest_payment','guest_refund')),
  ADD CONSTRAINT cash_movements_sign_check CHECK (amount_minor <> 0 AND (amount_minor > 0) = (kind IN ('from_safe','guest_payment')));

-- ---------- Dining ----------
CREATE TABLE dining_tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 20),
  area text NOT NULL DEFAULT 'Main' CHECK (length(area) BETWEEN 1 AND 40),
  seats int NOT NULL CHECK (seats BETWEEN 1 AND 100),
  active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX dining_tables_label ON dining_tables (outlet_id, lower(label));

CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  table_id uuid NOT NULL REFERENCES dining_tables(id),
  guest_id uuid NOT NULL REFERENCES guests(id),
  party int NOT NULL CHECK (party BETWEEN 1 AND 500),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
  status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','seated','done','cancelled','no_show')),
  note text CHECK (length(note) <= 300),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key text NOT NULL,
  UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT reservations_no_double EXCLUDE USING gist (table_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (status IN ('booked','seated'))
);
CREATE INDEX reservations_outlet_start ON reservations (outlet_id, starts_at);
ALTER TABLE orders ADD COLUMN reservation_id uuid REFERENCES reservations(id);
CREATE INDEX orders_reservation ON orders (reservation_id) WHERE reservation_id IS NOT NULL;

-- ---------- Isolation ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['guests','room_types','room_rates','rooms','booking_number_seq','bookings','booking_nights','folio_entries','dining_tables','reservations']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $pol$CREATE POLICY tenant_isolation ON %I USING (
        CASE current_setting('app.tenant_id', true)
          WHEN 'platform' THEN true
          ELSE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        END
      )$pol$, t);
  END LOOP;
END $$;

-- ---------- Plans ----------
-- What the plan costs a month, in US cents. NULL = not for sale.
ALTER TABLE plans ADD COLUMN price_usd_cents int CHECK (price_usd_cents >= 0);

-- ---------- Monitor ----------
-- Platform-only: no tenant can read it.
CREATE TABLE monitor_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  took_ms int NOT NULL,
  tenants int NOT NULL,
  checks int NOT NULL,
  problems jsonb NOT NULL
);
ALTER TABLE monitor_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON monitor_runs USING (current_setting('app.tenant_id', true) = 'platform');

-- ---------- Chart of accounts ----------
UPDATE accounts a SET code = a.code || '-1' FROM (VALUES
  ('1150','Guest accounts','asset'), ('2300','Guest deposits','liability'), ('4300','Room sales','revenue'),
  ('4400','Other guest charges','revenue'), ('4500','Cancellation charges','revenue'), ('5150','Room supplies used','expense')
) AS s(code, name, type)
WHERE a.code = s.code AND (a.name, a.type) IS DISTINCT FROM (s.name, s.type);

-- ---------- Permissions ----------
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, p FROM roles r CROSS JOIN unnest(ARRAY[
  'hotel.booking.view', 'hotel.booking.manage', 'hotel.rate.override', 'hotel.room.manage', 'hotel.housekeeping.update',
  'hotel.folio.charge', 'hotel.folio.payment', 'hotel.folio.adjust',
  'dining.reservation.view', 'dining.reservation.manage', 'dining.table.manage'
]) AS p
WHERE r.tenant_id IS NOT NULL AND r.name = 'Restaurant Group Owner'
ON CONFLICT DO NOTHING;

COMMIT;
