ALTER TABLE change_operations DROP CONSTRAINT change_operations_kind;
ALTER TABLE change_operations ADD CONSTRAINT change_operations_kind CHECK (
    (operation IN ('ADD_API_VERSION','DELETE_API_VERSION') AND environment IS NULL) OR
    (operation IN ('ADD_CONNECTION','REBIND_TARGET','UPDATE_MAPPING','DELETE_CONNECTION') AND environment IS NOT NULL) OR
    (operation = 'ADD_DEV_INTEGRATION' AND environment IS NOT NULL AND environment = 'DEV')
);

CREATE UNIQUE INDEX change_set_dev_integration ON change_operations(project_id,change_set_id)
    WHERE operation = 'ADD_DEV_INTEGRATION';
