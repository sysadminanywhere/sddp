ALTER TABLE change_operations DROP CONSTRAINT change_operations_kind;
ALTER TABLE change_operations ADD CONSTRAINT change_operations_kind CHECK (
    (operation IN ('ADD_API_VERSION','DELETE_API_VERSION') AND environment IS NULL) OR
    (operation IN ('ADD_CONNECTION','REBIND_TARGET','UPDATE_MAPPING','DELETE_CONNECTION','ADD_DEV_INTEGRATION')
        AND environment IS NOT NULL)
);
