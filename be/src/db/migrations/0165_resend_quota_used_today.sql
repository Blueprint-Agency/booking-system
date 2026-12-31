-- Resend counts an email received the same as one sent. A studio's ClassPass
-- emails are forwarded to an address Resend receives for, so each one uses a
-- slot of the same 100 a day, and the count behind the send gate's warning
-- (0057) left them out.
--
-- Same function, same signature, a wider answer: the build still serving calls
-- it for the same warning, so it keeps the name. Still one number, never a row.
-- CREATE OR REPLACE keeps its grants, and 0057 says why it is SECURITY DEFINER
-- with a pinned search_path.
CREATE OR REPLACE FUNCTION public.email_log_sent_today()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT (
    (SELECT count(*) FROM email_log
      WHERE sent_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
    +
    (SELECT count(*) FROM classpass_inbound_emails
      WHERE received_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
  )::int
$$;
