CREATE TABLE browser_session_revocations (
    issuer text NOT NULL,
    subject text NOT NULL,
    revoked_at timestamptz NOT NULL,
    PRIMARY KEY (issuer, subject)
);
