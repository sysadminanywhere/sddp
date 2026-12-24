CREATE FUNCTION sddp_lock_architecture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    object_row record;
    owner_id uuid;
BEGIN
    IF TG_OP = 'DELETE' THEN object_row := OLD; ELSE object_row := NEW; END IF;
    IF TG_TABLE_NAME = 'service_apis' THEN
        SELECT project_id INTO owner_id FROM services WHERE id = object_row.service_id;
    ELSE
        owner_id := object_row.project_id;
    END IF;
    -- Row triggers can run after taking a child lock. Fail quickly if another
    -- transaction holds the project lock to avoid reversing the lock order.
    PERFORM id FROM projects WHERE id = owner_id FOR UPDATE NOWAIT;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER lock_service_architecture BEFORE INSERT OR UPDATE OR DELETE ON services
    FOR EACH ROW EXECUTE FUNCTION sddp_lock_architecture();
CREATE TRIGGER lock_api_architecture BEFORE INSERT OR UPDATE OR DELETE ON service_apis
    FOR EACH ROW EXECUTE FUNCTION sddp_lock_architecture();
CREATE TRIGGER lock_environment_architecture BEFORE INSERT OR UPDATE OR DELETE ON project_environments
    FOR EACH ROW EXECUTE FUNCTION sddp_lock_architecture();
CREATE TRIGGER lock_connection_architecture BEFORE INSERT OR UPDATE OR DELETE ON topology_connections
    FOR EACH ROW EXECUTE FUNCTION sddp_lock_architecture();

ALTER TABLE change_sets ADD COLUMN trial_result jsonb;
