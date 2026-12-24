-- A code for everything people look up by hand: every order, booking and reservation, and every hotel room.
BEGIN;
-- 12 letters and digits that do not look alike, 5 random bits each. Byte 6 of a random uuid is not all random.
CREATE FUNCTION new_code() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (get_byte(u.b, i) & 31) + 1, 1), '')
  FROM (SELECT uuid_send(gen_random_uuid()) AS b) u, unnest(ARRAY[0,1,2,3,4,5,7,8,9,10,11,12]) i
$$;

-- Whoever holds one of these codes may see that one order, booking or reservation without signing in.
ALTER TABLE orders ADD COLUMN code text NOT NULL DEFAULT new_code();
ALTER TABLE bookings ADD COLUMN code text NOT NULL DEFAULT new_code();
ALTER TABLE reservations ADD COLUMN code text NOT NULL DEFAULT new_code();
CREATE UNIQUE INDEX orders_code ON orders (code);
CREATE UNIQUE INDEX bookings_code ON bookings (code);
CREATE UNIQUE INDEX reservations_code ON reservations (code);

-- ---------- Codes in hotel rooms ----------
ALTER TABLE outlets
  ADD COLUMN room_codes boolean NOT NULL DEFAULT false,
  ADD COLUMN room_service_outlet_id uuid REFERENCES outlets(id); -- whose kitchen cooks for the rooms; none = requests only
ALTER TABLE qr_codes
  ADD COLUMN room_id uuid REFERENCES rooms(id),
  DROP CONSTRAINT qr_codes_outlet_id_table_id_key,
  ADD CONSTRAINT qr_codes_one_place CHECK (table_id IS NULL OR room_id IS NULL);
CREATE UNIQUE INDEX qr_codes_place ON qr_codes (outlet_id, table_id) NULLS NOT DISTINCT WHERE room_id IS NULL;
CREATE UNIQUE INDEX qr_codes_room ON qr_codes (room_id) WHERE room_id IS NOT NULL;
ALTER TABLE qr_orders ADD COLUMN booking_id uuid REFERENCES bookings(id); -- the guest staying in the room when it was sent

-- What a guest in a room has asked housekeeping or reception for.
CREATE TABLE room_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  room_id uuid NOT NULL REFERENCES rooms(id),
  booking_id uuid NOT NULL REFERENCES bookings(id),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 60),
  kind text NOT NULL CHECK (kind IN ('clean','towels','toiletries','water','luggage','other')),
  note text CHECK (length(note) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','done','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz,
  done_by uuid REFERENCES users(id),
  UNIQUE (room_id, idempotency_key),
  CHECK (kind <> 'other' OR note IS NOT NULL)
);
CREATE INDEX room_requests_waiting ON room_requests (tenant_id, created_at) WHERE status = 'waiting';
CREATE INDEX room_requests_room ON room_requests (room_id) WHERE status = 'waiting';
ALTER TABLE room_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON room_requests USING (
  CASE current_setting('app.tenant_id', true)
    WHEN 'platform' THEN true
    ELSE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  END
);
COMMIT;
