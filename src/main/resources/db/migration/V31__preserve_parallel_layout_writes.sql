CREATE OR REPLACE FUNCTION sddp_lock_architecture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    object_row record;
    owner_id uuid;
    enforced boolean;
BEGIN
    -- Coordinates are excluded from sddp_architecture and may be saved in parallel.
    IF TG_TABLE_NAME = 'services' AND TG_OP = 'UPDATE' THEN
        IF (to_jsonb(OLD) - ARRAY['position_x','position_y'])
            = (to_jsonb(NEW) - ARRAY['position_x','position_y']) THEN
            RETURN NEW;
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN object_row := OLD; ELSE object_row := NEW; END IF;
    IF TG_TABLE_NAME = 'service_apis' THEN
        SELECT project_id INTO owner_id FROM services WHERE id = object_row.service_id;
    ELSE
        owner_id := object_row.project_id;
    END IF;
    SELECT require_rfc INTO enforced FROM projects WHERE id=owner_id FOR UPDATE NOWAIT;
    IF enforced AND current_setting('sddp.approved_project', true) IS DISTINCT FROM owner_id::text THEN
        RAISE EXCEPTION 'Apply an approved RFC to change this project architecture' USING ERRCODE = 'P0RFC';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;
