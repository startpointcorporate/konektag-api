-- Réviseur KYC. Role assignment and nominative grants are separate operator actions.
BEGIN;
ALTER TABLE konektag.users DROP CONSTRAINT users_role_check;
ALTER TABLE konektag.users ADD CONSTRAINT users_role_check CHECK (role IN (
  'user', 'admin', 'support', 'operations', 'compliance', 'finance_local',
  'finance_groupe', 'approver', 'admin_technique', 'kyc_reviewer'
));
COMMIT;
