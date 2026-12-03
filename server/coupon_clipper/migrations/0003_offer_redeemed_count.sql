-- Target's redeemed_count (v2 design section 6.3, step 5).
--
-- How many of an offer's `redemption_limit` uses the account has spent, from Target's saved
-- offers list. NULL when the vendor does not say. An offer is used up when both are known and
-- redeemed_count >= redemption_limit: the save plan (server/coupon_clipper/save_plan.py) never
-- saves a used-up offer, and an extension-saved offer that disappears from the saved list
-- because it was used up is not taken for a person's removal (no do-not-resave mark).
ALTER TABLE offers ADD COLUMN redeemed_count INTEGER CHECK (redeemed_count >= 0);
