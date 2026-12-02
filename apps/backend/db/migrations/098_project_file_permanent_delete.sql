ALTER TABLE project_file_versions
  DROP CONSTRAINT project_file_versions_tenant_id_project_id_file_id_fkey,
  ADD CONSTRAINT project_file_versions_file_fk
    FOREIGN KEY (tenant_id, project_id, file_id)
    REFERENCES project_files (tenant_id, project_id, file_id) ON DELETE CASCADE;

CREATE POLICY project_files_delete_from_trash ON project_files
  AS RESTRICTIVE FOR DELETE USING (trashed_at IS NOT NULL AND kind IN ('published', 'draft'));
