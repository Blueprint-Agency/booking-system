-- What was sold stays sold: the rows that existed before 0163 added the columns
-- for it. Changes no schema, so its snapshot is the previous one (README rule 3).
-- It only adds: a column is filled where it was null, a sale is recorded where
-- staff had recorded one on the plan alone. A second run changes nothing.
--
-- 1. Each Unlimited Plan's Cross-Location Add-On, replayed from what is on
--    record: what was sold with the plan, the Add-Ons bought on their own, and
--    staff's own adjustments, in the order they happened.
--    - An Add-On sold with the plan and since taken off keeps its price in
--      `sold_add_on_sgd`. The plan's Purchase says what it was: its metadata, or
--      its total less the plan's own price.
--    - An amount staff corrected on an Add-On's own sale is kept on that sale.
--    - The Add-On staff attached and that is still on the plan becomes a sale of
--      its own, on the day the adjustment was recorded. How it was paid was never
--      asked, so it is left blank. `source_sale_id` (the adjustment) keeps the
--      Receipts backfill from issuing one for it.
--    - One staff removed and put back at the same amount within the hour was
--      removed by mistake: the same sale, still on its first day.
--    One staff attached and then removed is left out, as it is today: nothing
--    says whether it was money or a mistake. So is an amount on a plan with no
--    adjustment to date it by, which goes on reading as it does today.
DO $$
DECLARE
  plan record;
  ev record;
  bundled numeric(10, 2);
  -- What the plan's Add-On is at this point: none, sold with the plan, its own sale, or staff's.
  now_is text;
  amount numeric(10, 2);
  own_id uuid;
  staff_from timestamptz;
  staff_adjustment uuid;
  frozen numeric(10, 2);
  -- What staff last took off, when, and what `frozen` was before: `off_at` is null once nothing can be put back.
  off_was text;
  off_amount numeric(10, 2);
  off_at timestamptz;
  off_frozen numeric(10, 2);
  sale_id uuid;
BEGIN
  FOR plan IN
    SELECT p.tenant_id, p.id, p.client_id, p.purchased_at, p.cross_location_paid_sgd AS on_plan, p.amount_paid_sgd,
           s.total_sgd, s.kind AS sale_kind, s.source_sale_id, s.metadata->>'cross_location_sgd' AS with_plan
    FROM client_packages p
    LEFT JOIN purchases s ON s.tenant_id = p.tenant_id AND s.id = p.purchase_id
    WHERE p.kind = 'unlimited'
  LOOP
    bundled := CASE
      WHEN plan.with_plan ~ '^[0-9]+(\.[0-9]+)?$' THEN plan.with_plan::numeric
      WHEN plan.sale_kind = 'class_package' AND plan.source_sale_id IS NULL AND plan.total_sgd > plan.amount_paid_sgd
        THEN plan.total_sgd - plan.amount_paid_sgd
    END;
    now_is := CASE WHEN bundled IS NULL THEN 'none' ELSE 'bundled' END;
    amount := bundled;
    own_id := NULL;
    staff_from := NULL;
    staff_adjustment := NULL;
    frozen := NULL;
    off_at := NULL;

    FOR ev IN
      SELECT * FROM (
        SELECT coalesce(s.settled_at, s.created_at) AS at, 1 AS turn, 'sold' AS what, s.id, s.total_sgd AS sgd
        FROM purchases s
        WHERE s.tenant_id = plan.tenant_id AND s.kind = 'cross_location_add_on' AND s.status IN ('paid', 'refunded')
          AND s.id IN (SELECT y.purchase_id FROM stripe_payments y WHERE y.tenant_id = plan.tenant_id AND y.client_package_id = plan.id)
        UNION ALL
        SELECT max(y.refunded_at), 2, 'refunded', s.id, NULL
        FROM purchases s
        JOIN stripe_payments y ON y.tenant_id = s.tenant_id AND y.purchase_id = s.id
        WHERE s.tenant_id = plan.tenant_id AND s.kind = 'cross_location_add_on' AND s.status = 'refunded' AND y.client_package_id = plan.id
        GROUP BY s.id
        HAVING max(y.refunded_at) IS NOT NULL
        UNION ALL
        SELECT a.created_at, 3, 'attached', a.id, substring(a.reason from '^Cross-Location Add-On added at \$([0-9]+\.[0-9]{2}): ')::numeric
        FROM manual_adjustments a
        WHERE a.tenant_id = plan.tenant_id AND a.client_package_id = plan.id
          AND a.reason ~ '^Cross-Location Add-On added at \$[0-9]+\.[0-9]{2}: '
        UNION ALL
        SELECT a.created_at, 4, 'removed', a.id, NULL
        FROM manual_adjustments a
        WHERE a.tenant_id = plan.tenant_id AND a.client_package_id = plan.id
          AND a.reason LIKE 'Cross-Location Add-On removed: %'
      ) happened
      ORDER BY at, turn, id
    LOOP
      IF ev.what = 'sold' THEN
        -- One landing on a plan that already carries an Add-On bought nothing.
        IF now_is = 'none' OR amount = 0 THEN
          IF now_is = 'bundled' THEN frozen := amount; END IF;
          now_is := 'own'; own_id := ev.id; amount := ev.sgd; off_at := NULL;
        END IF;
      ELSIF ev.what = 'refunded' THEN
        IF now_is = 'own' AND own_id = ev.id THEN
          now_is := 'none'; amount := NULL;
        ELSIF off_was = 'own' AND own_id = ev.id THEN
          -- Its money went back after it came off: putting one back is a new sale.
          off_at := NULL;
        END IF;
      ELSIF ev.what = 'removed' THEN
        IF now_is <> 'none' THEN
          off_was := now_is; off_amount := amount; off_at := ev.at; off_frozen := frozen;
        END IF;
        IF now_is = 'bundled' THEN frozen := amount; END IF;
        now_is := 'none'; amount := NULL;
      ELSIF now_is = 'none' AND ev.sgd = off_amount AND ev.at <= off_at + interval '1 hour' THEN
        now_is := off_was; amount := off_amount; frozen := off_frozen; off_at := NULL;
      ELSIF now_is = 'none' OR amount = 0 THEN
        -- Nothing had been paid for it, so this is money taken that day.
        IF now_is = 'bundled' THEN frozen := amount; END IF;
        now_is := 'staff'; amount := ev.sgd; staff_from := ev.at; staff_adjustment := ev.id; off_at := NULL;
      ELSE
        amount := ev.sgd;
        IF now_is = 'own' THEN
          UPDATE purchases SET corrected_sgd = ev.sgd
          WHERE tenant_id = plan.tenant_id AND id = own_id AND coalesce(corrected_sgd, total_sgd) <> ev.sgd;
        END IF;
      END IF;
    END LOOP;

    IF now_is = 'bundled' AND plan.on_plan IS NULL THEN frozen := amount; END IF;
    IF frozen IS NOT NULL THEN
      UPDATE client_packages SET sold_add_on_sgd = frozen
      WHERE tenant_id = plan.tenant_id AND id = plan.id AND sold_add_on_sgd IS NULL;
    END IF;

    IF now_is = 'staff' AND plan.on_plan > 0 THEN
      sale_id := gen_random_uuid();
      INSERT INTO purchases (tenant_id, id, client_id, kind, total_sgd, amount_paid_sgd, status, settled_at, created_at, source_sale_id, metadata)
      VALUES (plan.tenant_id, sale_id, plan.client_id, 'cross_location_add_on', plan.on_plan, plan.on_plan, 'paid',
              staff_from, staff_from, staff_adjustment::text,
              jsonb_strip_nulls(jsonb_build_object(
                'kind', 'cross_location_add_on', 'client_package_id', plan.id, 'client_id', plan.client_id,
                'item_name', 'Cross-Location Add-On', 'sold_by', 'staff', 'amount_sgd', plan.on_plan::text)));
      INSERT INTO stripe_payments (tenant_id, payment_intent_id, purchase_id, amount_sgd, kind, client_id, client_package_id, status, provider, created_at)
      VALUES (plan.tenant_id, 'manual_' || sale_id, sale_id, plan.on_plan, 'class_package', plan.client_id, plan.id, 'succeeded', 'manual', staff_from);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
-- 2. Where a plan was sold, for one whose Home Location has moved since: the
--    Location its first move names. The adjustment holds the name alone, so a
--    Location renamed since, or a name that fits more than one, is left as it is.
UPDATE client_packages p
SET sold_location_id = moved.location_id
FROM (
  SELECT a.tenant_id, a.client_package_id, (array_agg(l.id))[1] AS location_id
  FROM (
    SELECT DISTINCT ON (tenant_id, client_package_id) tenant_id, client_package_id, reason
    FROM manual_adjustments
    WHERE reason LIKE 'Home Location changed from %'
    ORDER BY tenant_id, client_package_id, created_at, id
  ) a
  JOIN locations l ON l.tenant_id = a.tenant_id AND starts_with(a.reason, 'Home Location changed from ' || l.name || ' to ')
  GROUP BY a.tenant_id, a.client_package_id
  HAVING count(*) = 1
) moved
WHERE p.tenant_id = moved.tenant_id AND p.id = moved.client_package_id AND p.sold_location_id IS NULL;--> statement-breakpoint
-- The same for an Add-On's own sale: the first move after it was sold.
UPDATE purchases s
SET sold_location_id = moved.location_id
FROM (
  SELECT a.tenant_id, a.purchase_id, (array_agg(l.id))[1] AS location_id
  FROM (
    SELECT DISTINCT ON (o.tenant_id, o.id) o.tenant_id, o.id AS purchase_id, m.reason
    FROM purchases o
    JOIN stripe_payments y ON y.tenant_id = o.tenant_id AND y.purchase_id = o.id
    JOIN manual_adjustments m ON m.tenant_id = o.tenant_id AND m.client_package_id = y.client_package_id
      AND m.created_at > coalesce(o.settled_at, o.created_at) AND m.reason LIKE 'Home Location changed from %'
    WHERE o.kind = 'cross_location_add_on'
    ORDER BY o.tenant_id, o.id, m.created_at, m.id
  ) a
  JOIN locations l ON l.tenant_id = a.tenant_id AND starts_with(a.reason, 'Home Location changed from ' || l.name || ' to ')
  GROUP BY a.tenant_id, a.purchase_id
  HAVING count(*) = 1
) moved
WHERE s.tenant_id = moved.tenant_id AND s.id = moved.purchase_id AND s.sold_location_id IS NULL;--> statement-breakpoint
-- 3. Which corporate package each corporate sale was for: its Corporate Request's,
--    else the one its metadata names.
UPDATE purchases s
SET corporate_package_id = r.corporate_package_id
FROM corporate_requests r
WHERE s.kind = 'corporate_package' AND s.corporate_package_id IS NULL
  AND r.tenant_id = s.tenant_id AND r.purchase_id = s.id;--> statement-breakpoint
UPDATE purchases s
SET corporate_package_id = c.id
FROM corporate_packages c
WHERE s.kind = 'corporate_package' AND s.corporate_package_id IS NULL
  AND c.tenant_id = s.tenant_id AND c.id::text = s.metadata->>'package_id';--> statement-breakpoint
-- A permanently deleted member's has neither left. Its line still names the
-- package, which is enough where one package alone has that name.
UPDATE purchases s
SET corporate_package_id = named.id
FROM (
  SELECT tenant_id, name, (array_agg(id))[1] AS id
  FROM corporate_packages
  GROUP BY tenant_id, name
  HAVING count(*) = 1
) named
WHERE s.kind = 'corporate_package' AND s.corporate_package_id IS NULL AND s.client_id IS NULL
  AND named.tenant_id = s.tenant_id AND named.name = s.lines->0->>'description';
