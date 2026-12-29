-- Suspension must also end continuing report eligibility. A fresh reviewed
-- membership can use the account's new audience epoch.
ALTER TABLE team_assignments ADD COLUMN report_epoch integer NOT NULL DEFAULT 0;
UPDATE team_assignments ta SET report_epoch=a.audience_epoch
FROM accounts a WHERE a.tenant_id=ta.tenant_id AND a.user_id=ta.user_id AND a.status='active';
