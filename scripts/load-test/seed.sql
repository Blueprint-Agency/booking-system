-- Fills the load-test studio to a production size: 3,500 members, ~88,000 past
-- bookings, 12 classes a day for the next four weeks. All of it is generated.
\set ON_ERROR_STOP on
begin;
create temp table t as select id as tenant_id from tenants where slug like 'e2e-%' order by created_at desc limit 1;
create temp table ref as
select t.tenant_id,
  (select id from locations l where l.tenant_id=t.tenant_id limit 1) loc,
  (select id from rooms r where r.tenant_id=t.tenant_id limit 1) room,
  (select staff_user_id from instructors i where i.tenant_id=t.tenant_id limit 1) teacher,
  (select id from staff_users s where s.tenant_id=t.tenant_id and role='admin' limit 1) admin,
  (select id from class_types c where c.tenant_id=t.tenant_id and name='E2E buy class' limit 1) ctype,
  (select id from class_packages p where p.tenant_id=t.tenant_id and name='E2E five pack' limit 1) pkg,
  (select a.password from client_auth_accounts a join client_auth_users u on u.id=a.user_id
     where u.tenant_id=t.tenant_id and u.email like '%-buyer@%' limit 1) pw
from t;

-- Members. The first 600 can sign in (with the fixture's password) and buy.
create temp table m as select g as n, gen_random_uuid() cid, 'bench-'||g||'@example.test' email from generate_series(1,3500) g;
insert into client_auth_users (id, tenant_id, email, name, email_verified)
  select 'bench-user-'||n, r.tenant_id, email, 'Bench Member '||n, true from m, ref r;
insert into client_auth_accounts (id, tenant_id, user_id, account_id, provider_id, password)
  select 'bench-acct-'||n, r.tenant_id, 'bench-user-'||n, 'bench-user-'||n, 'credential', r.pw from m, ref r where n<=600;
insert into clients (id, tenant_id, auth_user_id, email, name, phone, status)
  select cid, r.tenant_id, 'bench-user-'||n, email, 'Bench Member '||n, '+658'||lpad(n::text,7,'0'), 'active' from m, ref r;
insert into client_billing_details (tenant_id, client_id, name, line1, city, postcode, country, is_default)
  select r.tenant_id, cid, 'Bench', '1 Test Street', 'Singapore', '000001', 'SG', true from m, ref r where n<=600;

-- Three years of past classes (9 a day), and 27 days ahead (12 a day).
create temp table past as select gen_random_uuid() id, row_number() over () k, date_trunc('hour',now()) - (d||' days')::interval - (h||' hours')::interval as ts
  from generate_series(1,1100) d, generate_series(1,9) h;
insert into classes (id, tenant_id, class_type_id, main_instructor_id, location_id, room_id, starts_at, ends_at, capacity_online, credit_cost, created_by_staff_id)
  select p.id, r.tenant_id, ctype, teacher, loc, room, ts, ts+interval '1 hour', 20, 1, admin from past p, ref r;
insert into classes (tenant_id, class_type_id, main_instructor_id, location_id, room_id, starts_at, ends_at, capacity_online, credit_cost, created_by_staff_id)
  select r.tenant_id, ctype, teacher, loc, room, date_trunc('day',now())+(d||' days')::interval+(h||' hours')::interval,
         date_trunc('day',now())+(d||' days')::interval+(h||' hours')::interval+interval '55 minutes', 5000, 1, admin
  from generate_series(2,28) d, generate_series(0,11) h, ref r;

-- A live package for each member who can sign in, an expired one for the rest.
create temp table cp as select n, cid, gen_random_uuid() id from m;
insert into client_packages (id, tenant_id, client_id, kind, source_class_package_id, credits_or_sessions_remaining, expires_at, purchased_at, amount_paid_sgd, list_price_sgd, validity_days, active)
  select id, r.tenant_id, cid, 'credit_bundle', pkg, case when n<=600 then 500 else 0 end,
         case when n<=600 then now()+interval '300 days' else now()-interval '30 days' end, now()-interval '40 days', 10, 10, 330, n<=600 from cp, ref r;

-- 25 past bookings each.
insert into bookings (tenant_id, client_id, kind, class_id, client_package_id, state, credits_or_sessions_used, check_in_state, qr_token, code, booked_at)
  select r.tenant_id, cp.cid, 'class', p.id, cp.id, 'confirmed', 1, 'attended', gen_random_uuid()::text, 'B'||cp.n||'-'||g, p.ts
  from cp cross join generate_series(1,25) g join past p on p.k = 1+((cp.n*37 + g*397) % 9900), ref r;

-- A signed-in session for each member who can sign in.
insert into client_auth_sessions (id, tenant_id, claimed_tenant_id, user_id, token, expires_at)
  select 'bench-sess-'||n, r.tenant_id, r.tenant_id, 'bench-user-'||n, 'benchtoken'||lpad(n::text,22,'0'), now()+interval '7 days' from m, ref r where n<=600;
commit;
analyze;
select (select count(*) from clients) clients, (select count(*) from bookings) bookings, (select count(*) from classes) classes, pg_size_pretty(pg_database_size('bench')) size;
