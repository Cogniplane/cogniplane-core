-- The membership keys enforce tenant scope. Direct user keys also let
-- tenant offboarding discover each reference through the PostgreSQL catalog.
ALTER TABLE applications
  ADD FOREIGN KEY (builder_user_id) REFERENCES users(user_id),
  ADD FOREIGN KEY (offered_by) REFERENCES users(user_id),
  ADD FOREIGN KEY (offered_to) REFERENCES users(user_id);
