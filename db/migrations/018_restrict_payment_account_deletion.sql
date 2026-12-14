-- 018_restrict_payment_account_deletion.sql — port of upstream 243225c
-- (migration 2026_11_23_000001): orders.payment_account_id FK changes
-- from ON DELETE CASCADE to ON DELETE RESTRICT, so deleting a payment
-- account can never cascade-delete its orders. The app already refuses
-- to delete an account with orders (atomic NOT EXISTS delete in
-- app/api/accounts/[id]/route.ts); this is the database backstop for
-- any other writer.
--
-- Idempotent: looks the existing FK up in pg_constraint instead of
-- assuming the auto-generated name, and only rewrites it when its
-- delete rule is not already RESTRICT ('r'). Safe to re-run.
--
-- NOTE: migrations are applied manually (`npm run migrate`). This file
-- shipping in the repo does not change any live database until run.

DO $$
DECLARE
  fk_name text;
  fk_rule "char";
BEGIN
  SELECT con.conname, con.confdeltype
    INTO fk_name, fk_rule
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY (con.conkey)
   WHERE rel.relname = 'orders'
     AND att.attname = 'payment_account_id'
     AND con.contype = 'f'
   LIMIT 1;

  IF fk_name IS NULL THEN
    RAISE NOTICE 'orders.payment_account_id FK not found; nothing to do';
  ELSIF fk_rule = 'r' THEN
    RAISE NOTICE 'orders.payment_account_id FK already RESTRICT; nothing to do';
  ELSE
    EXECUTE format('ALTER TABLE orders DROP CONSTRAINT %I', fk_name);
    EXECUTE 'ALTER TABLE orders ADD CONSTRAINT orders_payment_account_id_fk '
          || 'FOREIGN KEY (payment_account_id) REFERENCES payment_accounts(id) '
          || 'ON DELETE RESTRICT';
  END IF;
END $$;
