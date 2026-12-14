-- 019_create_saas.sql — SaaS edition delta (mynkdev-21/UPI-Gateway-saas
-- migrations 2026_11_21..2026_12_03) ported to Postgres.
--
-- ADDITIVE ONLY: new tables plus nullable/defaulted columns on users and
-- orders. Nothing existing is altered, renamed or dropped, so gamma (which
-- shares this database) is unaffected: existing merchants get
-- approval_status='approved' and no subscription row, which the SaaS code
-- treats as legacy-grandfathered (full access, as today).
--
-- NOTE: migrations are applied manually (`npm run migrate`). This file
-- shipping in the repo does not change any live database until run.
-- The SaaS UI/API degrade honestly (503 with a named reason on mutations,
-- fail-open entitlement reads) until this migration is applied.

-- Merchant approval + subscription expiry mirror (2026_11_21).
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_ends_at TIMESTAMPTZ NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS approval_status VARCHAR(16) NOT NULL DEFAULT 'approved';
ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL;
CREATE INDEX IF NOT EXISTS users_approval_status_idx ON users (approval_status);

-- Plans / prices / entitlements (2026_11_22).
CREATE TABLE IF NOT EXISTS plans (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(255) NOT NULL UNIQUE,
  description TEXT NULL,
  trial_eligible BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS plan_prices (
  id BIGSERIAL PRIMARY KEY,
  plan_id BIGINT NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
  interval VARCHAR(8) NOT NULL,
  amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (amount_minor >= 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS plan_prices_plan_interval_current_idx ON plan_prices (plan_id, interval, is_current);
CREATE TABLE IF NOT EXISTS plan_entitlements (
  id BIGSERIAL PRIMARY KEY,
  plan_id BIGINT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  feature_key VARCHAR(255) NOT NULL,
  value JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plan_entitlements_plan_feature_unique UNIQUE (plan_id, feature_key)
);

-- Subscriptions + audit events + usage metering (2026_11_22).
CREATE TABLE IF NOT EXISTS subscriptions (
  id BIGSERIAL PRIMARY KEY,
  merchant_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  plan_id BIGINT NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
  plan_price_id BIGINT NULL REFERENCES plan_prices(id) ON DELETE RESTRICT,
  status VARCHAR(32) NOT NULL,
  billing_interval VARCHAR(8) NULL,
  starts_at TIMESTAMPTZ NULL,
  ends_at TIMESTAMPTZ NULL,
  trial_starts_at TIMESTAMPTZ NULL,
  trial_ends_at TIMESTAMPTZ NULL,
  grace_ends_at TIMESTAMPTZ NULL,
  cancelled_at TIMESTAMPTZ NULL,
  version BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS subscriptions_merchant_status_idx ON subscriptions (merchant_user_id, status);
CREATE TABLE IF NOT EXISTS subscription_events (
  id BIGSERIAL PRIMARY KEY,
  subscription_id BIGINT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  merchant_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  actor_user_id BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  event_type VARCHAR(255) NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NOT NULL,
  reason TEXT NOT NULL,
  metadata JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS usage_counters (
  id BIGSERIAL PRIMARY KEY,
  merchant_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  feature_key VARCHAR(255) NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  used BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT usage_period_unique UNIQUE (merchant_user_id, feature_key, period_start)
);
CREATE TABLE IF NOT EXISTS usage_events (
  id BIGSERIAL PRIMARY KEY,
  merchant_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  usage_counter_id BIGINT NOT NULL REFERENCES usage_counters(id) ON DELETE RESTRICT,
  feature_key VARCHAR(255) NOT NULL,
  source_type VARCHAR(255) NOT NULL,
  source_id VARCHAR(255) NOT NULL,
  quantity BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT usage_source_unique UNIQUE (merchant_user_id, feature_key, source_type, source_id)
);

-- Manual billing (2026_11_23 + 2026_11_24 hardening + 2026_12_03 links).
CREATE TABLE IF NOT EXISTS billing_settings (
  id BIGSERIAL PRIMARY KEY,
  payment_instructions TEXT NULL,
  legal_name VARCHAR(255) NULL,
  legal_address TEXT NULL,
  gstin VARCHAR(15) NULL,
  tax_mode VARCHAR(16) NOT NULL DEFAULT 'none',
  cgst_bps INTEGER NOT NULL DEFAULT 0,
  sgst_bps INTEGER NOT NULL DEFAULT 0,
  igst_bps INTEGER NOT NULL DEFAULT 0,
  contact_email VARCHAR(255) NULL,
  contact_phone VARCHAR(40) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO billing_settings (id, tax_mode) VALUES (1, 'none') ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS invoices (
  id BIGSERIAL PRIMARY KEY,
  number VARCHAR(255) NULL UNIQUE,
  merchant_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  plan_id BIGINT NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
  plan_price_id BIGINT NOT NULL REFERENCES plan_prices(id) ON DELETE RESTRICT,
  billing_interval VARCHAR(8) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  subtotal_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  total_minor BIGINT NOT NULL,
  tax_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
  seller_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  buyer_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  issued_at TIMESTAMPTZ NULL,
  due_at TIMESTAMPTZ NULL,
  paid_at TIMESTAMPTZ NULL,
  manual_upi_account_id BIGINT NULL REFERENCES payment_accounts(id) ON DELETE RESTRICT,
  manual_upi_payee JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS invoices_merchant_status_idx ON invoices (merchant_user_id, status);
CREATE INDEX IF NOT EXISTS invoices_status_due_idx ON invoices (status, due_at);
CREATE TABLE IF NOT EXISTS invoice_items (
  id BIGSERIAL PRIMARY KEY,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  description VARCHAR(255) NOT NULL,
  quantity INTEGER NOT NULL,
  unit_amount_minor BIGINT NOT NULL,
  subtotal_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  total_minor BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS billing_payments (
  id BIGSERIAL PRIMARY KEY,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  merchant_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status VARCHAR(32) NOT NULL DEFAULT 'pending_verification',
  reference VARCHAR(80) NOT NULL,
  reference_normalized VARCHAR(80) NOT NULL,
  active_reference VARCHAR(80) NULL UNIQUE,
  verified_reference VARCHAR(80) NULL UNIQUE,
  reported_paid_at TIMESTAMPTZ NOT NULL,
  verified_paid_at TIMESTAMPTZ NULL,
  verified_amount_minor BIGINT NULL,
  receipt_path VARCHAR(255) NULL,
  rejection_reason TEXT NULL,
  verified_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  gateway_order_id BIGINT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS billing_payments_status_created_idx ON billing_payments (status, created_at);
CREATE INDEX IF NOT EXISTS billing_payments_reference_idx ON billing_payments (reference_normalized);
CREATE TABLE IF NOT EXISTS billing_payment_attempts (
  id BIGSERIAL PRIMARY KEY,
  billing_payment_id BIGINT NOT NULL REFERENCES billing_payments(id) ON DELETE RESTRICT,
  action VARCHAR(32) NOT NULL,
  note TEXT NULL,
  actor_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS billing_payment_verifications (
  id BIGSERIAL PRIMARY KEY,
  billing_payment_id BIGINT NOT NULL REFERENCES billing_payments(id) ON DELETE RESTRICT,
  admin_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  decision VARCHAR(16) NOT NULL,
  bank_evidence_reference TEXT NULL,
  reason TEXT NULL,
  verified_amount_minor BIGINT NULL,
  verified_paid_at TIMESTAMPTZ NULL,
  evidence_source VARCHAR(40) NULL,
  bank_record_locator VARCHAR(255) NULL,
  receiving_account VARCHAR(120) NULL,
  checklist JSONB NULL,
  verified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS billing_reconciliation_records (
  id BIGSERIAL PRIMARY KEY,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  billing_payment_id BIGINT NULL REFERENCES billing_payments(id) ON DELETE RESTRICT,
  admin_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  result VARCHAR(32) NOT NULL,
  note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS credit_notes (
  id BIGSERIAL PRIMARY KEY,
  number VARCHAR(255) NULL UNIQUE,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  merchant_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  admin_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount_minor BIGINT NOT NULL,
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  external_refund_reference VARCHAR(255) NULL UNIQUE,
  reason TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  refund_status VARCHAR(24) NOT NULL DEFAULT 'unverified',
  refund_record_date TIMESTAMPTZ NULL,
  refund_evidence_source VARCHAR(40) NULL,
  refund_record_locator VARCHAR(255) NULL,
  refund_verification_reason TEXT NULL,
  refund_verified_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
  refund_verified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS credit_notes_refund_status_idx ON credit_notes (refund_status);

-- Subscription checkout link on orders (2026_12_03_000001), additive nullable.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS subscription_invoice_id BIGINT NULL REFERENCES invoices(id) ON DELETE RESTRICT;

-- Renewal reminders + contact messages (2026_12_03_000003/4).
CREATE TABLE IF NOT EXISTS subscription_reminder_deliveries (
  id BIGSERIAL PRIMARY KEY,
  merchant_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deadline TIMESTAMPTZ NOT NULL,
  days_before SMALLINT NOT NULL,
  sent_at TIMESTAMPTZ NULL,
  CONSTRAINT merchant_renewal_window UNIQUE (merchant_user_id, deadline, days_before)
);
CREATE TABLE IF NOT EXISTS contact_messages (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(254) NOT NULL,
  subject VARCHAR(160) NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed the default Full access plan exactly as upstream (free, unlimited),
-- so existing behaviour is preserved until the admin creates paid plans.
INSERT INTO plans (name, slug, description, trial_eligible, is_active, sort_order)
VALUES ('Full access', 'full', 'All gateway features', TRUE, TRUE, 0)
ON CONFLICT (slug) DO NOTHING;
INSERT INTO plan_prices (plan_id, interval, amount_minor, currency, is_current)
SELECT p.id, v.interval, 0, 'INR', TRUE FROM plans p
CROSS JOIN (VALUES ('monthly'), ('yearly')) AS v(interval)
WHERE p.slug = 'full'
  AND NOT EXISTS (SELECT 1 FROM plan_prices pp WHERE pp.plan_id = p.id AND pp.interval = v.interval AND pp.is_current);
INSERT INTO plan_entitlements (plan_id, feature_key, value)
SELECT p.id, v.feature_key, v.value::jsonb FROM plans p
CROSS JOIN (VALUES
  ('monthly_orders', 'null'), ('active_accounts', 'null'),
  ('api_requests_per_minute', '1000'), ('webhook_history_days', '90'),
  ('analytics', 'true'), ('sandbox', 'true'), ('team_members', '1')
) AS v(feature_key, value)
WHERE p.slug = 'full'
ON CONFLICT (plan_id, feature_key) DO NOTHING;
