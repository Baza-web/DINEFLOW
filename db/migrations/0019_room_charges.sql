BEGIN;
SELECT set_config('app.tenant_id', 'platform', true);

-- What is added to room prices and extras: {serviceBp, taxes: [{name, bp, onTop}], taxIncluded}, as on
-- outlets for food. A booking keeps the rates it was made with.
ALTER TABLE outlets ADD COLUMN stay_rates jsonb NOT NULL DEFAULT '{"serviceBp":0,"taxes":[],"taxIncluded":false}';
ALTER TABLE bookings ADD COLUMN stay_rates jsonb NOT NULL DEFAULT '{"serviceBp":0,"taxes":[],"taxIncluded":false}';

-- rate_minor is the price as set, total_minor what the guest pays for the night, net_minor the income
-- in it, without tax and service charge.
ALTER TABLE booking_nights ADD COLUMN total_minor bigint, ADD COLUMN net_minor bigint;
UPDATE booking_nights SET total_minor = rate_minor, net_minor = rate_minor;
ALTER TABLE booking_nights ALTER COLUMN total_minor SET NOT NULL, ALTER COLUMN net_minor SET NOT NULL,
  ADD CONSTRAINT booking_nights_add_up CHECK (net_minor >= 0 AND rate_minor <= total_minor AND net_minor <= rate_minor);

-- The service charge and taxes inside amount_minor, with the same sign. taxes is [{name, bp, onTop, minor}].
-- night is the night a room charge is for, which is also its day in the books.
ALTER TABLE folio_entries
  ADD COLUMN night date,
  ADD COLUMN service_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN tax_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN taxes jsonb NOT NULL DEFAULT '[]';
ALTER TABLE folio_entries DISABLE TRIGGER folio_entries_no_change;
UPDATE folio_entries SET night = right(description, 10)::date WHERE kind = 'night';
ALTER TABLE folio_entries ENABLE TRIGGER folio_entries_no_change;
ALTER TABLE folio_entries
  ADD CONSTRAINT folio_entries_night CHECK ((kind = 'night') = (night IS NOT NULL)),
  ADD CONSTRAINT folio_entries_parts_fit CHECK (abs(service_minor) + abs(tax_minor) <= abs(amount_minor) AND service_minor * sign(amount_minor) >= 0 AND tax_minor * sign(amount_minor) >= 0),
  ADD CONSTRAINT folio_entries_parts_kind CHECK (kind IN ('night','extra','adjustment') OR (service_minor = 0 AND tax_minor = 0));
COMMIT;
