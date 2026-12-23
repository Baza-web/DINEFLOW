BEGIN;
-- A question asked when an item is ordered ("Size", "Extras"). One group can serve many items.
CREATE TABLE option_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  min_choices int NOT NULL CHECK (min_choices >= 0),
  max_choices int NOT NULL CHECK (max_choices >= 1),
  CHECK (min_choices <= max_choices)
);
CREATE TABLE option_choices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid NOT NULL REFERENCES option_groups(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  available boolean NOT NULL DEFAULT true,
  -- What it adds to the recipe: [{ingredientId, qty}]. A negative quantity leaves some out.
  uses jsonb NOT NULL DEFAULT '[]',
  position int NOT NULL
);
CREATE INDEX option_choices_group ON option_choices (group_id);
CREATE TABLE menu_item_options (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  item_id uuid NOT NULL REFERENCES menu_items(id),
  group_id uuid NOT NULL REFERENCES option_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, group_id)
);
CREATE INDEX menu_item_options_group ON menu_item_options (group_id);

-- A menu item with parts is a combo: one item is picked for each part.
CREATE TABLE combo_parts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  combo_id uuid NOT NULL REFERENCES menu_items(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  position int NOT NULL
);
CREATE INDEX combo_parts_combo ON combo_parts (combo_id);
CREATE TABLE combo_part_items (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  part_id uuid NOT NULL REFERENCES combo_parts(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES menu_items(id),
  extra_minor bigint NOT NULL DEFAULT 0 CHECK (extra_minor >= 0),
  position int NOT NULL,
  PRIMARY KEY (part_id, item_id)
);
CREATE INDEX combo_part_items_item ON combo_part_items (item_id);

-- `choices` is a copy, like the price, so changing the menu never changes a past order. The line of a
-- combo carries its price and no ticket; each part is a line of its own that points back to it.
ALTER TABLE order_lines
  ADD COLUMN part_of bigint REFERENCES order_lines(id),
  ADD COLUMN choices jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN note text CHECK (length(note) <= 100);
CREATE INDEX order_lines_part_of ON order_lines (part_of) WHERE part_of IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['option_groups','option_choices','menu_item_options','combo_parts','combo_part_items']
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

COMMIT;
