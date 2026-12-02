-- Initial schema (design section 6.2).
--
-- Conventions:
--   * Every table carries `vendor`. Child tables reference their parent through a composite
--     (vendor, id) foreign key, so a row can never point at another vendor's parent.
--   * `id` is the internal key. A vendor's own identifier is `vendor_<thing>_id`.
--   * Money is integer cents in columns ending `_cents`. Quantities are REAL.
--   * Purchase dates and times are the store's local time: `purchase_date` is YYYY-MM-DD and
--     `purchase_time` is 24-hour HH:MM. Every other timestamp is UTC ISO 8601 ending in Z.
--   * Flags are INTEGER 0 or 1.

CREATE TABLE vendors (
    vendor TEXT PRIMARY KEY,
    name   TEXT NOT NULL
);

INSERT INTO vendors (vendor, name) VALUES ('safeway', 'Safeway');

CREATE TABLE stores (
    id              INTEGER PRIMARY KEY,
    vendor          TEXT NOT NULL REFERENCES vendors (vendor),
    vendor_store_id TEXT NOT NULL,
    -- Address text is instance data. It never appears in fixtures.
    address         TEXT,
    city            TEXT,
    preferred       INTEGER NOT NULL DEFAULT 0 CHECK (preferred IN (0, 1)),
    first_seen      TEXT NOT NULL,
    UNIQUE (vendor, vendor_store_id),
    UNIQUE (vendor, id)
);

-- At most one preferred store per vendor.
CREATE UNIQUE INDEX stores_one_preferred ON stores (vendor) WHERE preferred = 1;

CREATE TABLE receipts (
    id                    INTEGER PRIMARY KEY,
    vendor                TEXT NOT NULL REFERENCES vendors (vendor),
    vendor_receipt_id     TEXT NOT NULL,
    purchase_date         TEXT NOT NULL,
    purchase_time         TEXT,
    store_id              INTEGER,
    item_count            INTEGER,
    regular_total_cents   INTEGER,
    discount_total_cents  INTEGER,
    final_total_cents     INTEGER,
    tax_cents             INTEGER,
    -- Whole-basket discounts, for example the CSV's `Calculated:<amount>`.
    basket_discount_cents INTEGER,
    source                TEXT NOT NULL CHECK (source IN ('csv', 'extension')),
    imported_at           TEXT NOT NULL,
    UNIQUE (vendor, vendor_receipt_id),
    UNIQUE (vendor, id),
    FOREIGN KEY (vendor, store_id) REFERENCES stores (vendor, id)
);

CREATE INDEX receipts_by_date ON receipts (vendor, purchase_date);

CREATE TABLE products (
    id             INTEGER PRIMARY KEY,
    vendor         TEXT NOT NULL REFERENCES vendors (vendor),
    -- 'bpn:<bpn>' when the vendor gives a BPN, otherwise 'upc:<upc>' (design section 6.2).
    product_key    TEXT NOT NULL CHECK (product_key GLOB 'bpn:?*' OR product_key GLOB 'upc:?*'),
    bpn            TEXT,
    upc            TEXT,
    name           TEXT NOT NULL,
    department     TEXT,
    -- Derived from the name (design section 6.4). NULL until derived.
    brand          TEXT,
    -- Bag charges, deposits, donations, and similar (design section 6.3).
    is_non_product INTEGER NOT NULL DEFAULT 0 CHECK (is_non_product IN (0, 1)),
    first_seen     TEXT NOT NULL,
    UNIQUE (vendor, product_key),
    UNIQUE (vendor, id)
);

CREATE INDEX products_by_upc ON products (vendor, upc);

CREATE TABLE line_items (
    id                   INTEGER PRIMARY KEY,
    vendor               TEXT NOT NULL,
    receipt_id           INTEGER NOT NULL,
    -- 1-based position on the receipt. The same product can appear on several lines with
    -- different discounts: those are separate units, not duplicates.
    line_no              INTEGER NOT NULL CHECK (line_no >= 1),
    product_id           INTEGER NOT NULL,
    upc                  TEXT NOT NULL,
    bpn                  TEXT,
    name                 TEXT NOT NULL,
    department           TEXT,
    -- For weight items this is the weight, for example 1.45 (pounds).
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

CREATE INDEX line_items_by_product ON line_items (product_id);

CREATE TABLE line_item_discounts (
    id            INTEGER PRIMARY KEY,
    vendor        TEXT NOT NULL,
    line_item_id  INTEGER NOT NULL,
    -- 1-based position in the discount string. Types repeat, so position keeps them apart.
    seq           INTEGER NOT NULL CHECK (seq >= 1),
    discount_type TEXT NOT NULL,
    amount_cents  INTEGER NOT NULL,
    UNIQUE (line_item_id, seq),
    FOREIGN KEY (vendor, line_item_id) REFERENCES line_items (vendor, id) ON DELETE CASCADE
);

CREATE TABLE offers (
    id                  INTEGER PRIMARY KEY,
    vendor              TEXT NOT NULL REFERENCES vendors (vendor),
    vendor_offer_id     TEXT NOT NULL,
    -- Safeway mapping: program = offerPgm (SC, MF, PD), program_type = offerProgramType
    -- (ITEM_DISCOUNT, WOD_OR_POD, CONTINUITY, ...), promo_type = programType (BASE, ...),
    -- promo_subtype = programSubType (WOD, ...). See docs/safeway-api.md.
    program             TEXT NOT NULL,
    program_type        TEXT,
    promo_type          TEXT,
    promo_subtype       TEXT,
    name                TEXT,
    brand               TEXT,
    description         TEXT,
    category            TEXT,
    -- Free text as the vendor shows it, for example '$1.00 OFF' or 'Buy 1, get 1 FREE'.
    value_text          TEXT,
    -- Regular price carried by some price-type offers.
    regular_price_cents INTEGER,
    min_purchase_cents  INTEGER,
    usage_type          TEXT,
    -- Spend-over-time progress, for continuity offers.
    continuity_progress REAL,
    continuity_target   REAL,
    continuity_units    TEXT,
    starts_at           TEXT,
    ends_at             TEXT,
    first_seen          TEXT NOT NULL,
    last_seen           TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('unclipped', 'clipped', 'expired')),
    -- 1 when the program is on the clip allowlist (design section 5.4).
    clip_eligible       INTEGER NOT NULL CHECK (clip_eligible IN (0, 1)),
    UNIQUE (vendor, vendor_offer_id),
    UNIQUE (vendor, id)
);

CREATE INDEX offers_by_end ON offers (vendor, ends_at);

-- Qualifying products, when the vendor provides them. Safeway does not today.
CREATE TABLE offer_products (
    vendor     TEXT NOT NULL,
    offer_id   INTEGER NOT NULL,
    product_id INTEGER NOT NULL,
    PRIMARY KEY (offer_id, product_id),
    FOREIGN KEY (vendor, offer_id) REFERENCES offers (vendor, id) ON DELETE CASCADE,
    FOREIGN KEY (vendor, product_id) REFERENCES products (vendor, id) ON DELETE CASCADE
);

CREATE TABLE runs (
    id                INTEGER PRIMARY KEY,
    vendor            TEXT NOT NULL REFERENCES vendors (vendor),
    machine           TEXT NOT NULL,
    extension_version TEXT,
    started_at        TEXT NOT NULL,
    ended_at          TEXT,
    status            TEXT NOT NULL
                      CHECK (status IN ('ok', 'signed_out', 'clip_errors', 'failed')),
    receipts_new      INTEGER NOT NULL DEFAULT 0,
    offers_seen       INTEGER NOT NULL DEFAULT 0,
    offers_clipped    INTEGER NOT NULL DEFAULT 0,
    clip_failures     INTEGER NOT NULL DEFAULT 0,
    prices_observed   INTEGER NOT NULL DEFAULT 0,
    -- JSON array of error objects.
    errors            TEXT CHECK (errors IS NULL OR json_valid(errors)),
    received_at       TEXT NOT NULL,
    -- A queued run record sent twice is stored once.
    UNIQUE (vendor, machine, started_at),
    UNIQUE (vendor, id)
);

CREATE INDEX runs_by_start ON runs (vendor, started_at);

-- One machine runs at a time (design section 5.4).
CREATE TABLE run_leases (
    vendor      TEXT PRIMARY KEY REFERENCES vendors (vendor),
    machine     TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at  TEXT NOT NULL
);

CREATE TABLE clip_events (
    id              INTEGER PRIMARY KEY,
    vendor          TEXT NOT NULL REFERENCES vendors (vendor),
    -- Events queued while the server was unreachable can name an offer the server has not
    -- seen yet, so the vendor's offer ID is kept and the internal link may be NULL.
    vendor_offer_id TEXT NOT NULL,
    offer_id        INTEGER,
    run_id          INTEGER,
    clipped_at      TEXT NOT NULL,
    result          TEXT NOT NULL CHECK (result IN ('ok', 'error')),
    http_status     INTEGER,
    error           TEXT,
    machine         TEXT NOT NULL,
    -- A queued event sent twice is stored once.
    UNIQUE (vendor, vendor_offer_id, machine, clipped_at),
    FOREIGN KEY (vendor, offer_id) REFERENCES offers (vendor, id),
    FOREIGN KEY (vendor, run_id) REFERENCES runs (vendor, id)
);

CREATE INDEX clip_events_by_time ON clip_events (vendor, clipped_at);

CREATE TABLE prices (
    id                  INTEGER PRIMARY KEY,
    vendor              TEXT NOT NULL REFERENCES vendors (vendor),
    product_id          INTEGER NOT NULL,
    store_id            INTEGER,
    observed_at         TEXT NOT NULL,
    regular_price_cents INTEGER,
    sale_price_cents    INTEGER,
    promo_text          TEXT,
    -- 'lookup' for a store price lookup, 'offer' for a price-type offer.
    source              TEXT NOT NULL CHECK (source IN ('lookup', 'offer')),
    offer_id            INTEGER,
    FOREIGN KEY (vendor, product_id) REFERENCES products (vendor, id),
    FOREIGN KEY (vendor, store_id) REFERENCES stores (vendor, id),
    FOREIGN KEY (vendor, offer_id) REFERENCES offers (vendor, id)
);

CREATE INDEX prices_by_product ON prices (product_id, observed_at);
