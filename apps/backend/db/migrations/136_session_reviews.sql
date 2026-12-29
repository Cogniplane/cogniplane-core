CREATE TABLE session_reviews (
 tenant_id text NOT NULL REFERENCES tenants ON DELETE CASCADE,
 review_id text NOT NULL,
 session_id text NOT NULL,
 user_id text NOT NULL,
 security_version integer NOT NULL,
 purpose text NOT NULL CHECK (purpose IN ('incident','recovery','compliance')),
 state text NOT NULL CHECK (state IN ('pending','approved','declined','closed')),
 requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '15 minutes',
 PRIMARY KEY (tenant_id,review_id),
 FOREIGN KEY (tenant_id,user_id) REFERENCES tenant_memberships ON DELETE CASCADE,
 FOREIGN KEY (tenant_id,session_id) REFERENCES sessions(tenant_id,session_id) ON DELETE CASCADE,
 CHECK (expires_at<=requested_at+interval '16 minutes')
);
CREATE INDEX session_review_access ON session_reviews(tenant_id,user_id,session_id,expires_at);
ALTER TABLE session_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON session_reviews
 USING (tenant_id=current_setting('app.current_tenant_id',true))
 WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
