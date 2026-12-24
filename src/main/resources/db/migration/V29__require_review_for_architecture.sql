ALTER TABLE projects ADD COLUMN require_rfc boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION sddp_lock_architecture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    object_row record;
    owner_id uuid;
    enforced boolean;
BEGIN
    IF TG_OP = 'DELETE' THEN object_row := OLD; ELSE object_row := NEW; END IF;
    IF TG_TABLE_NAME = 'service_apis' THEN
        SELECT project_id INTO owner_id FROM services WHERE id = object_row.service_id;
    ELSE
        owner_id := object_row.project_id;
    END IF;
    SELECT require_rfc INTO enforced FROM projects WHERE id=owner_id FOR UPDATE NOWAIT;
    IF enforced AND current_setting('sddp.approved_project', true) IS DISTINCT FROM owner_id::text THEN
        IF NOT (TG_TABLE_NAME = 'services' AND TG_OP = 'UPDATE'
            AND (to_jsonb(OLD) - ARRAY['position_x','position_y']) = (to_jsonb(NEW) - ARRAY['position_x','position_y'])) THEN
            RAISE EXCEPTION 'Apply an approved RFC to change this project architecture' USING ERRCODE = 'P0RFC';
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION sddp_guard_project_removal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.require_rfc THEN
        RAISE EXCEPTION 'Disable mandatory RFC policy before deleting the project' USING ERRCODE = 'P0RFC';
    END IF;
    RETURN OLD;
END;
$$;

CREATE TRIGGER require_rfc_before_project_removal BEFORE DELETE ON projects
    FOR EACH ROW EXECUTE FUNCTION sddp_guard_project_removal();
