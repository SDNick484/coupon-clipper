-- More than one store (v2 design section 6.1): Target and Lunardi's.
--
-- The conventions in 0001_initial.sql still hold. Two tables are rebuilt because SQLite cannot
-- change a CHECK constraint or drop NOT NULL in place: `products` (new product keys, `tcin`
-- and `dpci`) and `line_items` (`upc` becomes nullable, plus `tcin` and `dpci`). Each rebuild
-- copies every row with its `id`, so every reference to a product or line item stays valid.
-- The migration runner turns foreign key enforcement off while it runs (so dropping the old
-- table does not cascade) and runs `PRAGMA foreign_key_check` before committing.

-- Vendors --------------------------------------------------------------------------------------

INSERT INTO vendors (vendor, name) VALUES ('target', 'Target'), ('lunardis', 'Lunardi''s');

-- Products -------------------------------------------------------------------------------------

CREATE TABLE products_new (
    id             INTEGER PRIMARY KEY,
    vendor         TEXT NOT NULL REFERENCES vendors (vendor),
    -- The first of these the receipt line gives (server/coupon_clipper/csv_import.py):
    --   'bpn:<bpn>'   Safeway's BPN
    --   'upc:<upc>'   a UPC
    --   'tcin:<tcin>' Target's TCIN
    --   'name:<name>' the line's name, lowercased with runs of spaces made one, for a store
    --                 whose receipts carry no product ID (possibly Lunardi's)
    product_key    TEXT NOT NULL CHECK (
                       product_key GLOB 'bpn:?*'
                       OR product_key GLOB 'upc:?*'
                       OR product_key GLOB 'tcin:?*'
                       OR product_key GLOB 'name:?*'
                   ),
    bpn            TEXT,
    upc            TEXT,
    -- Target's product ID and its department-class-item number ("086-03-9018" form).
    tcin           TEXT,
    dpci           TEXT,
    name           TEXT NOT NULL,
    department     TEXT,
    brand          TEXT,
    is_non_product INTEGER NOT NULL DEFAULT 0 CHECK (is_non_product IN (0, 1)),
    first_seen     TEXT NOT NULL,
    UNIQUE (vendor, product_key),
    UNIQUE (vendor, id)
);

INSERT INTO products_new (id, vendor, product_key, bpn, upc, name, department, brand,
                          is_non_product, first_seen)
SELECT id, vendor, product_key, bpn, upc, name, department, brand, is_non_product, first_seen
FROM products;

DROP TABLE products;

ALTER TABLE products_new RENAME TO products;

CREATE INDEX products_by_upc ON products (vendor, upc);

CREATE INDEX products_by_tcin ON products (vendor, tcin);

-- Line items -----------------------------------------------------------------------------------

CREATE TABLE line_items_new (
    id                   INTEGER PRIMARY KEY,
    vendor               TEXT NOT NULL,
    receipt_id           INTEGER NOT NULL,
    line_no              INTEGER NOT NULL CHECK (line_no >= 1),
    product_id           INTEGER NOT NULL,
    -- NULL when the store's receipt gives no UPC (Target, possibly Lunardi's).
    upc                  TEXT,
    bpn                  TEXT,
    tcin                 TEXT,
    dpci                 TEXT,
    name                 TEXT NOT NULL,
    department           TEXT,
    quantity             REAL NOT NULL,
    weight_item          INTEGER NOT NULL CHECK (weight_item IN (0, 1)),
    regular_price_cents  INTEGER,
    discount_cents       INTEGER,
    reduced_price_cents  INTEGER,
    regular_total_cents  INTEGER,
    discount_total_cents INTEGER,
    reduced_total_cents  INTEGER,
    UNIQUE (receipt_id, line_no),
    UNIQUE (vendor, id),
    FOREIGN KEY (vendor, receipt_id) REFERENCES receipts (vendor, id) ON DELETE CASCADE,
    FOREIGN KEY (vendor, product_id) REFERENCES products (vendor, id)
);

INSERT INTO line_items_new (id, vendor, receipt_id, line_no, product_id, upc, bpn, name,
                            department, quantity, weight_item, regular_price_cents,
                            discount_cents, reduced_price_cents, regular_total_cents,
                            discount_total_cents, reduced_total_cents)
SELECT id, vendor, receipt_id, line_no, product_id, upc, bpn, name, department, quantity,
       weight_item, regular_price_cents, discount_cents, reduced_price_cents,
       regular_total_cents, discount_total_cents, reduced_total_cents
FROM line_items;

DROP TABLE line_items;

ALTER TABLE line_items_new RENAME TO line_items;

CREATE INDEX line_items_by_product ON line_items (product_id);

-- Offers ---------------------------------------------------------------------------------------
--
-- Target mapping: program is 'circle_coupon' ("Coupon:" offers) or 'circle_bonus' ("Bonus:"
-- offers), value_text is `value`, min_purchase_cents comes from "when you spend $50", and
-- status is 'clipped' when the offer is saved (`added`). AppCard (Lunardi's) mapping: program
-- is 'appcard', program_type is `offerType`, value_text is `title`, and `upcList` fills
-- offer_products.

-- Who saved the offer that is saved now: 'extension' when an ok clip event (action 'clip')
-- saved it, 'person' when a snapshot shows it saved and the extension had not saved it, and
-- NULL when it is not saved. A successful unclip, or a snapshot showing it unsaved, sets NULL.
-- The Target save plan (#42) never unsaves an offer whose saved_by is 'person'.
ALTER TABLE offers ADD COLUMN saved_by TEXT CHECK (saved_by IN ('extension', 'person'));

-- Target's `is_storewide`, `redemption_limit` (uses per offer), and `auto_applied` (applies
-- at checkout with no save, so it is never clip eligible). NULL when the vendor does not say.
ALTER TABLE offers ADD COLUMN is_storewide INTEGER CHECK (is_storewide IN (0, 1));

ALTER TABLE offers ADD COLUMN redemption_limit INTEGER CHECK (redemption_limit >= 0);

ALTER TABLE offers ADD COLUMN auto_applied INTEGER CHECK (auto_applied IN (0, 1));

-- Do not save again (v2 design section 6.3, step 5). Written only by the Target save plan
-- (#42): when the extension saved an offer and a later snapshot shows it unsaved while it is
-- neither expired nor used up, a person removed it, and this records when that was seen (UTC
-- ISO 8601 ending in Z). While it is set, the save plan never puts the offer in `save`. It is
-- never cleared: the mark lasts until the offer ends, when the offer is expired anyway. NULL
-- means no mark. Ingest neither reads nor writes it.
ALTER TABLE offers ADD COLUMN no_resave_since TEXT;

-- Offers already clipped before this migration: clipped by the extension when an ok clip event
-- names them, otherwise by a person.
UPDATE offers
SET saved_by = CASE
    WHEN EXISTS (
        SELECT 1 FROM clip_events e
        WHERE e.vendor = offers.vendor
          AND e.vendor_offer_id = offers.vendor_offer_id
          AND e.result = 'ok'
    ) THEN 'extension'
    ELSE 'person'
END
WHERE status = 'clipped';

-- Clip events ----------------------------------------------------------------------------------

-- 'unclip' is Target's unsave, made only on offers the extension saved.
ALTER TABLE clip_events ADD COLUMN action TEXT NOT NULL DEFAULT 'clip'
    CHECK (action IN ('clip', 'unclip'));

-- Runs -----------------------------------------------------------------------------------------

-- The owner's own short label for the account the store ran under, for example
-- "Target (Circle account)". Never a name or phone number; at most 60 characters.
ALTER TABLE runs ADD COLUMN account_label TEXT
    CHECK (account_label IS NULL OR length(account_label) <= 60);

-- Target's saved-offer capacity at the time of the run: total slots and slots in use.
ALTER TABLE runs ADD COLUMN capacity_slots INTEGER CHECK (capacity_slots >= 0);

ALTER TABLE runs ADD COLUMN capacity_filled INTEGER CHECK (capacity_filled >= 0);

-- Account fingerprints (v2 design section 5.2) ---------------------------------------------------
--
-- One row per vendor, created by the first GET /api/v1/fingerprint-salt for it. The extension
-- sends X-Account-Fingerprint: the HMAC-SHA-256 of the account's own ID keyed with the salt's
-- bytes, as 64 lowercase hex digits. The first digest seen is pinned; a different one is
-- refused with 409 account_mismatch. `coupon-clipper repin --vendor V` clears the pin (the
-- salt stays) so the next request pins again. No API route clears or sets a pin.
CREATE TABLE account_fingerprints (
    vendor        TEXT PRIMARY KEY REFERENCES vendors (vendor),
    -- 32 random bytes as 64 lowercase hex digits.
    salt          TEXT NOT NULL CHECK (length(salt) = 64 AND salt NOT GLOB '*[^0-9a-f]*'),
    salt_created  TEXT NOT NULL,
    pinned_digest TEXT CHECK (
                      pinned_digest IS NULL
                      OR (length(pinned_digest) = 64 AND pinned_digest NOT GLOB '*[^0-9a-f]*')
                  ),
    pinned_at     TEXT,
    CHECK ((pinned_digest IS NULL) = (pinned_at IS NULL))
);
