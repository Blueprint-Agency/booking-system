/**
 * Fill a bench database with one large studio and a few small ones, then ANALYZE.
 *
 *   npx tsx tools/bench/seed.ts        (BENCH_DB names the database)
 *
 * Every id is `md5(tenant:table:n)`, so two databases seeded on the same day
 * hold the same rows and an A/B run asks both for the same ids. Dates hang off
 * today, because the pages being measured read "this week" and "this month".
 *
 * All of it is invented. Rows are written straight into the tables as the owner:
 * what matters here is their number, spread and shape, not how they came about.
 */
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import * as schema from '../../src/db/schema'
import { seedPolicy } from '../../src/db/seed/policy'
import { BENCH_ROLE, BENCH_ROLE_PASSWORD, benchDatabaseUrl, PLATFORM_ADMIN, STUDIOS, type Studio } from './config'

const client = postgres(benchDatabaseUrl('owner'), { max: 1, onnotice: () => {} })

/** The statements for one studio, in foreign-key order. `:t` is its id, `:x` its seed prefix. */
function statements(s: Studio): string[] {
  const days = 365
  const ahead = 60
  const classes = (days + ahead) * s.classesPerDay
  const id = (kind: string, n: string) => `md5(':x:${kind}:' || (${n}))::uuid`
  const pick = (kind: string, count: number, seed: string) =>
    id(kind, `(('x' || substr(md5('${kind}' || (${seed})), 1, 7))::bit(28)::int % ${count})`)
  /** A stable pseudo-random integer in [0, n). */
  const rnd = (seed: string, n: number) => `(('x' || substr(md5(${seed}), 1, 7))::bit(28)::int % ${n})`
  const line = (name: string, list: string, paid: string) => `jsonb_build_array(jsonb_build_object(
    'description', ${name}, 'quantity', 1, 'listPriceSgd', ${list}::text, 'discountSgd', '0.00',
    'discounts', '[]'::jsonb, 'amountSgd', ${paid}::text))`

  return [
    `insert into tenants (id, slug, name, timezone) values (':t', '${s.slug}', 'Bench ${s.slug}', 'Asia/Singapore')`,
    `insert into tenant_settings (tenant_id, display_name, business_name) values (':t', 'Bench ${s.slug}', 'Bench ${s.slug}')`,

    // -- people ---------------------------------------------------------------
    `insert into staff_auth_users (id, name, email, email_verified, tenant_id)
     select ':x-staff-' || g, 'Staff ' || g, 'staff' || g || '@${s.slug}.test', true, ':t' from generate_series(0, ${s.staff - 1}) g`,
    `insert into staff_users (id, tenant_id, auth_user_id, email, name, role, status, accepted_at, languages, bio)
     select ${id('staff', 'g')}, ':t', ':x-staff-' || g, 'staff' || g || '@${s.slug}.test', 'Staff ' || g,
       (case when g < 3 then 'admin' else 'instructor' end)::staff_role, 'active', now() - interval '400 days', '{English}', repeat('Teaches with care. ', 10)
     from generate_series(0, ${s.staff - 1}) g`,
    `insert into instructors (staff_user_id, tenant_id) select ${id('staff', 'g')}, ':t' from generate_series(0, ${s.staff - 1}) g`,
    // One long-lived session per staff member; the token is what the load generator signs.
    `insert into staff_auth_sessions (id, expires_at, token, user_id, claimed_tenant_id, tenant_id)
     select ':x-staff-session-' || g, now() + interval '7 days', ':x-staff-token-' || g, ':x-staff-' || g, ':t', ':t' from generate_series(0, ${s.staff - 1}) g`,
    `insert into client_auth_users (id, name, email, email_verified, tenant_id)
     select ':x-client-' || g, 'Member ' || g, 'member' || g || '@${s.slug}.test', true, ':t' from generate_series(0, ${s.members - 1}) g`,
    `insert into clients (id, tenant_id, auth_user_id, email, name, phone, gender, dob, joined_at, created_at, deleted_at, referred_by_client_id)
     select ${id('client', 'g')}, ':t', ':x-client-' || g, 'member' || g || '@${s.slug}.test',
       (array['Aisha','Ben','Chloe','Daniel','Elena','Farid','Grace','Hugo','Iris','Jun'])[1 + g % 10] || ' ' ||
       (array['Tan','Lim','Ng','Kaur','Rahman','Silva','Meyer','Okafor','Rossi','Sato','Wong'])[1 + g % 11] || ' ' || g,
       '+6580' || lpad(g::text, 6, '0'), 'female', date '1990-01-01' + g % 5000,
       now() - (${rnd("'j' || g", 730)} || ' days')::interval, now() - interval '1 year',
       case when g % 40 = 39 then now() - interval '30 days' end,
       case when g > 100 and g % 12 = 0 then ${id('client', 'g / 13')} end
     from generate_series(0, ${s.members - 1}) g order by g`,
    // Three sessions per member: phone, laptop, one gone stale.
    `insert into client_auth_sessions (id, expires_at, token, user_id, claimed_tenant_id, tenant_id)
     select ':x-client-session-' || g || '-' || k, now() + case when k = 2 then interval '-1 day' else interval '7 days' end,
       ':x-client-token-' || g || case when k = 0 then '' else '-' || k end, ':x-client-' || g, ':t', ':t'
     from generate_series(0, ${s.members - 1}) g, generate_series(0, 2) k`,

    // -- catalogue ------------------------------------------------------------
    `insert into locations (id, tenant_id, name, address) select ${id('location', 'g')}, ':t', 'Location ' || g, g || ' Example Road' from generate_series(0, 3) g`,
    `insert into rooms (id, tenant_id, location_id, name, capacity) select ${id('room', 'g')}, ':t', ${id('location', 'g % 4')}, 'Room ' || g, 25 from generate_series(0, 11) g`,
    `insert into entities (id, tenant_id, name, slug, position) select ${id('entity', 'g')}, ':t', 'Entity ' || g, 'entity-' || g, g from generate_series(0, 2) g`,
    `insert into class_types (id, tenant_id, name, description, entity_id) select ${id('type', 'g')}, ':t', 'Class type ' || g, repeat('A steady practice. ', 12), ${id('entity', 'g % 3')} from generate_series(0, 29) g`,
    `insert into instructor_class_types (instructor_id, class_type_id, tenant_id) select ${id('staff', 'i')}, ${id('type', 'g')}, ':t' from generate_series(3, ${s.staff - 1}) i, generate_series(0, 29) g where (g + i) % 3 = 0`,
    `insert into class_packages (id, tenant_id, entity_id, name, kind, is_trial, credits, validity_days, duration_months, price_sgd)
     select ${id('cpkg', 'g')}, ':t', ${id('entity', 'g % 3')}, 'Class package ' || g, (case when g % 4 = 3 then 'unlimited' else 'credit_bundle' end)::class_package_kind, g % 4 = 0,
       case when g % 4 = 3 then null else 10 + g end, case when g % 4 = 3 then null else 90 end, case when g % 4 = 3 then 3 end, 100 + g * 10 from generate_series(0, 15) g`,
    `insert into pt_packages (id, tenant_id, entity_id, name, session_type, num_sessions, validity_days, price_sgd)
     select ${id('ppkg', 'g')}, ':t', ${id('entity', 'g % 3')}, 'PT package ' || g, '1on1', 5, 120, 500 + g from generate_series(0, 5) g`,
    `insert into corporate_packages (id, tenant_id, entity_id, name, price_sgd, created_by_staff_id)
     select ${id('corp', 'g')}, ':t', ${id('entity', 'g % 3')}, 'Corporate ' || g, 800, ${id('staff', '0')} from generate_series(0, 3) g`,
    `insert into merch (id, tenant_id, title, price_sgd) select ${id('merch', 'g')}, ':t', 'Mat ' || g, 60 from generate_series(0, 9) g`,
    `insert into promotions (tenant_id, parent_type, parent_id, label, kind, percent_off, starts_at, ends_at, created_by_staff_id)
     select ':t', 'class_package', ${id('cpkg', 'g')}, 'Promo ' || g, 'percent', 10, now() - interval '10 days', now() + interval '10 days', ${id('staff', '0')} from generate_series(0, 5) g`,

    // -- the timetable ----------------------------------------------------------
    `insert into classes (id, tenant_id, class_type_id, main_instructor_id, location_id, room_id, starts_at, ends_at,
       capacity_online, capacity_waitlist, capacity_buffer, credit_cost, lifecycle, cancelled_at, instructor_pay_sgd, package_rule_mode, created_by_staff_id, checkin_nag_sent_at)
     select ${id('class', 'g')}, ':t', ${pick('type', 30, 'g')}, ${id('staff', `3 + ${rnd("'i' || g", s.staff - 3)}`)}, ${id('location', 'g % 4')}, ${id('room', 'g % 12')},
       d.at, d.at + interval '1 hour', 18, 5, 2, 1, (case when g % 50 = 49 then 'cancelled' else 'active' end)::lifecycle, case when g % 50 = 49 then d.at - interval '1 day' end,
       case when g % 6 = 0 then null else 60 end, (case when g % 5 = 0 then 'only' else 'all' end)::package_rule_mode, ${id('staff', '0')}, case when d.at < now() then d.at + interval '1 day' end
     from generate_series(0, ${classes - 1}) g,
       lateral (select date_trunc('day', now()) - interval '${days} days' + (g / ${s.classesPerDay}) * interval '1 day' + (g % ${s.classesPerDay}) * interval '${Math.floor((14 * 60) / s.classesPerDay)} minutes' as at) d
     order by g`,
    `insert into class_supporting_instructors (class_id, instructor_id, pay_sgd, tenant_id)
     select id, ${id('staff', '3')}, 40, ':t' from classes where tenant_id = ':t' and main_instructor_id <> ${id('staff', '3')} and ${rnd("'s' || id", 6)} = 0`,
    `insert into class_rule_packages (tenant_id, class_id, class_package_id)
     select ':t', c.id, ${id('cpkg', 'p')} from classes c, generate_series(1, 3) p where c.tenant_id = ':t' and package_rule_mode = 'only'`,

    // -- sales: one purchase, payment, receipt and package each ----------------
    `insert into purchases (id, tenant_id, client_id, kind, total_sgd, amount_paid_sgd, status, lines, metadata, settled_at, created_at)
     select ${id('sale', 'g')}, ':t', ${pick('client', s.members, 'g')}, (case when g % 10 = 9 then 'pt_package' else 'class_package' end)::purchase_kind, 150, 150,
       (case when g % 60 = 59 then 'refunded' else 'paid' end)::purchase_status, ${line("'Class package'", "'150.00'", "'150.00'")}, '{"item_name":"Class package"}', a.at, a.at
     from generate_series(0, ${s.sales - 1}) g, lateral (select now() - (${rnd("'a' || g", 380 * 24 * 60)} || ' minutes')::interval as at) a`,
    `insert into client_packages (id, tenant_id, client_id, kind, is_trial, source_class_package_id, source_pt_package_id, credits_or_sessions_remaining,
       expires_at, active, purchased_at, amount_paid_sgd, list_price_sgd, location_id, duration_months, validity_days, purchase_id)
     select ${id('held', 'n')}, ':t', p.client_id, k.kind::client_package_kind, k.kind = 'credit_bundle' and n % 6 = 0,
       case when k.kind = 'pt' then null when k.kind = 'unlimited' then ${id('cpkg', '3')} when n % 6 = 0 then ${id('cpkg', '4')} else ${id('cpkg', '1')} end,
       case when k.kind = 'pt' then ${id('ppkg', 'n % 6')} end, case when k.kind = 'unlimited' then null else n % 9 end,
       p.created_at + interval '90 days', p.created_at + interval '90 days' > now(), p.created_at, 150, 150,
       case when k.kind = 'unlimited' then ${id('location', 'n % 4')} end, case when k.kind = 'unlimited' then 3 end, case when k.kind <> 'unlimited' then 90 end, p.id
     from (select *, (row_number() over (order by id))::int as n from purchases where tenant_id = ':t') p,
       lateral (select case when p.kind = 'pt_package' then 'pt' when n % 8 = 0 then 'unlimited' else 'credit_bundle' end as kind) k`,
    `insert into stripe_payments (tenant_id, payment_intent_id, purchase_id, amount_sgd, kind, client_id, client_package_id, status, method, card_brand, card_last4, refunded_at, created_at)
     select ':t', 'pi_:x_' || p.id, p.id, 150, p.kind::text::stripe_payment_kind, p.client_id, cp.id, (case when p.status = 'refunded' then 'refunded' else 'succeeded' end)::stripe_payment_status,
       'card', 'visa', '4242', case when p.status = 'refunded' then p.created_at + interval '3 days' end, p.created_at
     from purchases p join client_packages cp on cp.purchase_id = p.id where p.tenant_id = ':t'`,
    `insert into receipts (tenant_id, purchase_id, client_id, number, display_number, issued_at, seller_name, buyer_name, buyer_email, kind, lines, subtotal_sgd, discount_sgd, total_sgd, payments)
     select ':t', p.id, p.client_id, n, 'R-' || lpad(n::text, 6, '0'), p.created_at, 'Bench', c.name, c.email, p.kind, p.lines, 150, 0, 150,
       jsonb_build_array(jsonb_build_object('method', 'card', 'cardBrand', 'visa', 'cardLast4', '4242', 'wallet', null, 'amountSgd', '150.00', 'paidAt', p.created_at))
     from (select *, row_number() over (order by created_at) as n from purchases where tenant_id = ':t') p join clients c on c.id = p.client_id`,
    `insert into receipt_counters (tenant_id, next_number) values (':t', ${s.sales + 1})`,

    // -- bookings and what they leave behind ------------------------------------
    `insert into bookings (id, tenant_id, client_id, kind, class_id, client_package_id, state, credits_or_sessions_used, refund_outcome, check_in_state, qr_token, code, booked_at, cancelled_at)
     select ${id('booking', 'g')}, ':t', m.client_id, 'class', c.id, m.package_id,
       (case when g % 9 = 8 then 'cancelled' when g % 40 = 5 and c.starts_at < now() then 'no_show' else 'confirmed' end)::booking_state, 1,
       (case when g % 9 = 8 then 'credit_returned' else 'n_a' end)::refund_outcome,
       (case when g % 9 = 8 then 'n_a' when c.starts_at > now() then 'pending' when g % 40 = 5 then 'no_show' when g % 200 = 1 then 'pending' else 'attended' end)::checkin_state,
       ':x-qr-' || g, ':x-' || g, c.starts_at - interval '3 days', case when g % 9 = 8 then c.starts_at - interval '2 days' end
     from generate_series(0, ${s.bookings - 1}) g
     join lateral (select id, starts_at from classes where id = ${pick('class', classes, 'g')}) c on true
     join lateral (select client_id, id as package_id from client_packages where id = ${id('held', `1 + ${rnd("'m' || g", s.sales)}`)}) m on true`,
    `insert into check_ins (tenant_id, booking_id, checked_in_by_staff_id, method, checked_in_at)
     select ':t', id, ${id('staff', '3')}, 'manual', booked_at + interval '3 days' from bookings where tenant_id = ':t' and check_in_state = 'attended'`,
    `insert into cancellations (tenant_id, booking_id, client_id, kind, source, was_within_window, was_within_cap, refund_fired, cancelled_at)
     select ':t', id, client_id, 'class', 'client', true, true, true, cancelled_at from bookings where tenant_id = ':t' and state = 'cancelled'`,
    `insert into credit_movements (tenant_id, client_id, client_package_id, booking_id, cause, delta, balance_after, actor, created_at)
     select ':t'::uuid, client_id, client_package_id, id, 'booked'::credit_movement_cause, -1, 5, 'member'::credit_movement_actor, booked_at from bookings where tenant_id = ':t'
     union all select ':t'::uuid, client_id, client_package_id, id, 'returned', 1, 6, 'member', cancelled_at from bookings where tenant_id = ':t' and state = 'cancelled'`,
    `insert into waitlist_entries (tenant_id, client_id, class_id, status, joined_at, resolved_at)
     select ':t', ${pick('client', s.members, "'w' || c.id || k")}, c.id, (case when c.starts_at > now() then 'waiting' else 'expired' end)::waitlist_status, c.starts_at - interval '1 day' - k * interval '1 minute', case when c.starts_at < now() then c.starts_at end
     from classes c, generate_series(0, 1) k where c.tenant_id = ':t' and ${rnd("'q' || c.id", 5)} = 0 on conflict do nothing`,

    // -- private sessions and workshops -----------------------------------------
    `insert into pt_sessions (id, tenant_id, instructor_id, location_id, room_id, starts_at, ends_at, session_type, capacity_online, scheduled_at, scheduled_by_staff_id, instructor_pay_sgd, checkin_nag_sent_at)
     select ${id('pt', 'g')}, ':t', ${id('staff', `3 + g % ${s.staff - 3}`)}, ${id('location', 'g % 4')}, ${id('room', 'g % 12')}, a.at, a.at + interval '1 hour', '1on1', 1, a.at - interval '5 days', ${id('staff', '0')}, 90, a.at + interval '1 day'
     from generate_series(0, ${s.ptSessions - 1}) g, lateral (select date_trunc('hour', now()) - interval '360 days' + g * (interval '390 days' / ${s.ptSessions}) as at) a`,
    `insert into pt_requests (id, tenant_id, client_id, class_type_id, location_id, session_type, status, scheduled_pt_session_id, expires_at, resolved_at, created_at)
     select ${id('ptreq', 'g')}, ':t', ${pick('client', s.members, "'p' || g")}, ${id('type', 'g % 30')}, ${id('location', 'g % 4')}, '1on1', (case when s.starts_at < now() then 'attended' else 'scheduled' end)::pt_request_status, s.id, s.starts_at, s.starts_at - interval '4 days', s.starts_at - interval '6 days'
     from generate_series(0, ${s.ptSessions - 1}) g join pt_sessions s on s.id = ${id('pt', 'g')}`,
    `update pt_sessions s set pt_request_id = r.id from pt_requests r where r.scheduled_pt_session_id = s.id and s.tenant_id = ':t'`,
    `insert into pt_requests (id, tenant_id, client_id, class_type_id, location_id, session_type, status, expires_at, created_at)
     select ${id('ptreq', "'open' || g")}, ':t', ${pick('client', s.members, "'o' || g")}, ${id('type', 'g % 30')}, ${id('location', 'g % 4')}, '1on1', 'pending', now() + interval '20 days', now() - g * interval '1 hour' from generate_series(0, 19) g`,
    `insert into pt_request_slots (tenant_id, pt_request_id, proposed_date, start_time, end_time)
     select ':t', id, (created_at + interval '6 days')::date, time '09:00' + k * interval '1 hour', time '10:00' + k * interval '1 hour' from pt_requests, generate_series(0, 1) k where tenant_id = ':t'`,
    `insert into pt_session_clients (tenant_id, pt_session_id, client_id) select ':t', scheduled_pt_session_id, client_id from pt_requests where tenant_id = ':t' and scheduled_pt_session_id is not null`,
    `insert into bookings (tenant_id, client_id, kind, pt_session_id, state, credits_or_sessions_used, check_in_state, qr_token, code, booked_at)
     select ':t', client_id, 'pt', scheduled_pt_session_id, 'confirmed', 1, (case when status = 'attended' then 'attended' else 'pending' end)::checkin_state, ':x-ptqr-' || id, ':x-pt-' || id, created_at from pt_requests where tenant_id = ':t' and scheduled_pt_session_id is not null`,
    `insert into workshops (id, tenant_id, name, description_html, location_id, created_by_staff_id)
     select ${id('workshop', 'g')}, ':t', 'Workshop ' || g, '<p>' || repeat('Two days of practice. ', 60) || '</p>', ${id('location', 'g % 4')}, ${id('staff', '0')} from generate_series(0, ${s.workshops - 1}) g`,
    `insert into workshop_days (id, tenant_id, workshop_id, ord, room_id, starts_at, ends_at, base_price_sgd, capacity_online)
     select ${id('wday', "g || '-' || k")}, ':t', ${id('workshop', 'g')}, k, ${id('room', 'g % 12')}, a.at, a.at + interval '3 hours', 120, 20
     from generate_series(0, ${s.workshops - 1}) g, generate_series(1, 2) k, lateral (select date_trunc('hour', now()) + (60 - g * 9 + k) * interval '1 day' as at) a`,
    `insert into workshop_instructors (tenant_id, workshop_id, instructor_id, role, pay_sgd) select ':t', ${id('workshop', 'g')}, ${id('staff', `3 + g % ${s.staff - 3}`)}, 'main', 200 from generate_series(0, ${s.workshops - 1}) g`,
    `insert into workshop_tiers (id, tenant_id, workshop_id, name, regular_price_sgd, ord) select ${id('tier', "g || '-' || k")}, ':t', ${id('workshop', 'g')}, 'Tier ' || k, 120 * k, k from generate_series(0, ${s.workshops - 1}) g, generate_series(1, 2) k`,
    `insert into workshop_tier_days (tenant_id, workshop_tier_id, workshop_day_id) select ':t', ${id('tier', "g || '-' || k")}, ${id('wday', "g || '-' || d")} from generate_series(0, ${s.workshops - 1}) g, generate_series(1, 2) k, generate_series(1, 2) d where d <= k`,
    `insert into bookings (tenant_id, client_id, kind, workshop_id, workshop_tier_id, state, check_in_state, qr_token, code, booked_at, list_price_sgd, amount_paid_sgd)
     select ':t', ${pick('client', s.members, "'v' || g || k")}, 'workshop', ${id('workshop', 'g')}, ${id('tier', "g || '-' || (1 + k % 2)")}, 'confirmed', 'pending', ':x-wqr-' || g || '-' || k, ':x-w-' || g || '-' || k, now() - (g * 8) * interval '1 day', 120, 120
     from generate_series(0, ${s.workshops - 1}) g, generate_series(0, 14) k`,
    `insert into corporate_sessions (id, tenant_id, corporate_package_id, client_name, main_instructor_id, location_id, starts_at, ends_at, created_by_staff_id)
     select ${id('csess', 'g')}, ':t', ${id('corp', 'g % 4')}, 'Company ' || g, ${id('staff', '4')}, ${id('location', 'g % 4')}, a.at, a.at + interval '1 hour', ${id('staff', '0')} from generate_series(0, 39) g, lateral (select date_trunc('hour', now()) + (20 - g * 7) * interval '1 day' as at) a`,

    // -- the logs that only grow --------------------------------------------------
    `insert into email_log (tenant_id, template_slug, recipient_email, recipient_user_id, recipient_user_kind, subject_rendered, body_rendered, status, queued_at, sent_at, outcome_at)
     select ':t', 'booking_confirmed', 'member' || m || '@${s.slug}.test', ${id('client', 'm')}, 'client', 'Your booking', repeat('<p>See you in class.</p>', 40),
       (case when g % 300 = 7 then 'bounced' else 'delivered' end)::email_log_status, a.at, a.at, a.at
     from generate_series(0, ${s.bookings - 1}) g, lateral (select ${rnd("'e' || g", s.members)} as m, now() - (g % 365) * interval '1 day' - g * interval '1 second' as at) a`,
    `insert into audit_log (tenant_id, actor_staff_id, actor_type, action, target_table, target_id, payload, created_at)
     select ':t', ${id('staff', 'g % 3')}, 'staff', (array['PATCH /classes','POST /bookings','check_in','class.cancel'])[1 + g % 4], 'classes', ${pick('class', classes, "'l' || g")}, '{"status":200,"ip":"203.0.113.9"}', now() - (g % 365) * interval '1 day' from generate_series(0, ${s.bookings - 1}) g`,
    `insert into auth_events (tenant_id, pool, kind, actor_user_id, subject_user_id, created_at)
     select ':t', 'client', 'sign_in', ':x-client-' || (g % ${s.members}), ':x-client-' || (g % ${s.members}), now() - (g % 365) * interval '1 day' from generate_series(0, ${s.members * 4 - 1}) g`,
    `insert into staff_updates (tenant_id, recipient_staff_id, kind, payload, created_at)
     select ':t', ${id('staff', `g % ${s.staff}`)}, 'staff_joined', '{"name":"Staff 4","role":"instructor"}', now() - (g % 80) * interval '1 day' from generate_series(0, 299) g`,
    `insert into leave_requests (tenant_id, staff_user_id, type, start_date, end_date, days, leave_year, status, reason)
     select ':t', ${id('staff', `3 + g % ${s.staff - 3}`)}, 'annual', current_date + g * 3 - 60, current_date + g * 3 - 59, 2, extract(year from current_date)::int, (case when g % 5 = 0 then 'pending' else 'approved' end)::leave_status, 'Rest' from generate_series(0, 39) g`,
    `insert into manual_payroll_entries (tenant_id, instructor_id, amount_sgd, label, entry_date, created_by_staff_id)
     select ':t', ${id('staff', `3 + g % ${s.staff - 3}`)}, 50, 'Extra', now() - g * interval '4 days', ${id('staff', '0')} from generate_series(0, 59) g`,
  ]
}

async function main() {
  const [{ n }] = (await client`select count(*)::int as n from tenants`) as unknown as [{ n: number }]
  if (n > 0) throw new Error('this database already holds studios: seed an empty, migrated one')

  const [role] = await client`select 1 from pg_roles where rolname = ${BENCH_ROLE}`
  if (!role) {
    await client.unsafe(
      `create role ${BENCH_ROLE} login nosuperuser nobypassrls inherit password '${BENCH_ROLE_PASSWORD}' in role booking_app`,
    )
  }

  for (const studio of STUDIOS) {
    const started = performance.now()
    const prefix = studio.slug
    for (const [i, text] of statements(studio).entries()) {
      try {
        await client.unsafe(text.replaceAll(/(?<!:):t\b/g, studio.id).replaceAll(/(?<!:):x/g, prefix))
      } catch (err) {
        throw new Error(`${studio.slug}, statement ${i}: ${text.slice(0, 120)}`, { cause: err })
      }
    }
    await seedPolicy(drizzle(client, { schema }), studio)
    console.log(`${studio.slug}: ${Math.round(performance.now() - started)} ms`)
  }
  await client`insert into platform_auth_users (id, name, email, email_verified) values ('bench-platform', 'Operator', ${PLATFORM_ADMIN}, true)`
  await client`insert into platform_auth_sessions (id, expires_at, token, user_id) values ('bench-platform-session', now() + interval '7 days', 'bench-platform-token', 'bench-platform')`

  await client.unsafe('vacuum analyze')
}

main()
  .catch(err => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => client.end())
