ALTER TABLE change_operations RENAME COLUMN connection_id TO object_id;
ALTER TABLE change_operations DROP CONSTRAINT change_operations_operation_check;
ALTER TABLE change_operations ALTER COLUMN environment DROP NOT NULL;
ALTER TABLE change_operations ADD CONSTRAINT change_operations_kind CHECK (
    (operation='ADD_API_VERSION' AND environment IS NULL) OR
    (operation IN ('ADD_CONNECTION','REBIND_TARGET','UPDATE_MAPPING') AND environment IS NOT NULL)
);
CREATE UNIQUE INDEX change_set_api_version ON change_operations
    (project_id, change_set_id, (proposed->>'serviceId'), (proposed->>'name'), (proposed->>'version'))
    WHERE operation='ADD_API_VERSION';
