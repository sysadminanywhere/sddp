ALTER TABLE rfc_delivery_actions DROP CONSTRAINT rfc_delivery_actions_kind_check;
ALTER TABLE rfc_delivery_actions ADD CONSTRAINT rfc_delivery_actions_kind_check
    CHECK (kind IN ('GITLAB','YOUTRACK','GITHUB','JIRA'));
