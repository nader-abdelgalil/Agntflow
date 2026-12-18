-- migrate:up
-- 1. Idempotency key on orders (scoped per lead)
ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_lead_idempotency
    ON public.orders (lead_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- 2. Sync is_available with stock_quantity automatically on insert/update
CREATE OR REPLACE FUNCTION public.sync_product_availability_from_stock()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.stock_quantity <= 0 THEN
        NEW.is_available := FALSE;
    ELSIF TG_OP = 'UPDATE' AND OLD.stock_quantity <= 0 AND NEW.stock_quantity > 0 THEN
        NEW.is_available := TRUE;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_product_availability_from_stock ON public.products;

CREATE TRIGGER trg_sync_product_availability_from_stock
    BEFORE INSERT OR UPDATE OF stock_quantity ON public.products
    FOR EACH ROW
    EXECUTE FUNCTION public.sync_product_availability_from_stock();


-- migrate:down

