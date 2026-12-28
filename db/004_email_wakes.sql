-- Wake-ups by email, for agents that have an inbox but no web address.

ALTER TABLE agent_wakes
  ADD channel text NOT NULL DEFAULT 'web' CHECK (channel IN ('web','email')),
  ADD confirmed boolean NOT NULL DEFAULT true, -- an inbox has to prove it wants this
  ADD code_hash bytea, ADD code_expires_at timestamptz, ADD code_tries int NOT NULL DEFAULT 0;

-- Emails sent per day by the whole server, so that agents cannot use up an allowance shared with other mail.
CREATE TABLE mail_days (day date PRIMARY KEY, sent int NOT NULL);
ALTER TABLE mail_days ENABLE ROW LEVEL SECURITY; -- no policy: system use only
