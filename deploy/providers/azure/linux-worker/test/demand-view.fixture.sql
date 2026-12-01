CREATE SCHEMA ps_duroxide;
CREATE TABLE ps_duroxide.worker_queue (
    visible_at timestamptz NOT NULL,
    session_id text,
    tag text,
    lock_token text,
    locked_until bigint
);
CREATE TABLE ps_duroxide.sessions (
    session_id text PRIMARY KEY,
    locked_until bigint NOT NULL
);
