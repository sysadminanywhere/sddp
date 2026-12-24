ALTER TABLE rfc_delivery_actions ADD COLUMN merge_request_attempted boolean NOT NULL DEFAULT true;
ALTER TABLE rfc_delivery_actions ALTER COLUMN merge_request_attempted SET DEFAULT false;
