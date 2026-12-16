-- API only. No Frappe schema change. Keep the chosen plan across the
-- interval between creating the Customer and assigning its site.
CREATE TABLE IF NOT EXISTS konektag.saas_trial_requests (
  site_key text NOT NULL,
  account_id uuid NOT NULL REFERENCES konektag.users(id),
  customer text NOT NULL,
  plan_name text NOT NULL,
  domain text NOT NULL UNIQUE,
  it_request text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (site_key, account_id),
  UNIQUE (site_key, customer)
);
