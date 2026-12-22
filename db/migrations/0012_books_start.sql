BEGIN;
-- When a plan change turned the books on. What was sold before then is not in them; an opening entry
-- carries over what the business had that day. NULL = the books have run since the first entry.
ALTER TABLE subscriptions ADD COLUMN books_since timestamptz;

-- An adjustment can now be positive: at checkout, the part of an earlier reduction that turned out to be
-- more than the stay cost goes back on the bill.
ALTER TABLE folio_entries DROP CONSTRAINT folio_entries_check1;
ALTER TABLE folio_entries ADD CONSTRAINT folio_entries_payment_sign CHECK (kind <> 'payment' OR amount_minor < 0);

COMMIT;
