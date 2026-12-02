-- Startup checks need filenames. Checksums and timestamps stay restricted.
CREATE VIEW public.applied_migration_versions AS
SELECT version FROM public.schema_migrations;
