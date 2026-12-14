BEGIN;

-- Central, nominative KYC grants. This migration intentionally grants nobody:
-- production assignments remain an explicit, audited operator action.
CREATE TABLE IF NOT EXISTS konektag.backoffice_nominative_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES konektag.users(id),
  permission VARCHAR(50) NOT NULL CHECK (permission IN ('kyc:read', 'kyc:write')),
  scope VARCHAR(30) NOT NULL DEFAULT 'all_networks' CHECK (scope = 'all_networks'),
  granted_by UUID REFERENCES konektag.users(id),
  reason TEXT,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  revoked_by UUID REFERENCES konektag.users(id),
  CONSTRAINT backoffice_nominative_permissions_revocation_check CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL) OR revoked_at IS NOT NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_backoffice_nominative_permissions_active
  ON konektag.backoffice_nominative_permissions(user_id, permission, scope)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_backoffice_nominative_permissions_audit
  ON konektag.backoffice_nominative_permissions(user_id, granted_at DESC);

COMMIT;
