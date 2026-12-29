-- Restrict disclosure lookups before filtering individual editions in JSON.
-- With tenant RLS, PostgreSQL cannot push JSON predicates below the policy.
CREATE INDEX audit_publication_disclosures ON audit_events (tenant_id, event_type)
WHERE event_type IN ('application.publication_read', 'application.publication_exported');
