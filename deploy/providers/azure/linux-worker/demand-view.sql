-- Install with the Duroxide PostgreSQL schema owner, before enabling the scaler.
-- The adapter supports the default ps_duroxide schema of duroxide-pg 0.1.38.
BEGIN;

CREATE SCHEMA IF NOT EXISTS pilotswarm_scaling;
REVOKE ALL ON SCHEMA pilotswarm_scaling FROM PUBLIC;

CREATE OR REPLACE VIEW pilotswarm_scaling.linux_worker_demand AS
WITH sample AS (
    SELECT CURRENT_TIMESTAMP AS observed_at,
           floor(extract(epoch FROM CURRENT_TIMESTAMP) * 1000)::bigint AS now_ms
),
eligible AS (
    SELECT q.visible_at, sample.observed_at,
           (q.lock_token IS NOT NULL AND q.locked_until > sample.now_ms) AS occupied,
           (q.lock_token IS NULL OR q.locked_until <= sample.now_ms)
               AND (s.session_id IS NULL) AS claimable
    FROM ps_duroxide.worker_queue AS q
    CROSS JOIN sample
    LEFT JOIN ps_duroxide.sessions AS s
        ON s.session_id = q.session_id AND s.locked_until > sample.now_ms
    WHERE q.visible_at <= sample.observed_at
      AND (q.tag IS NULL OR q.tag IN (
          'pilotswarm.agent-handoff.v2',
          'pilotswarm.workspaces.v1',
          'pilotswarm.turn-control.v1',
          'pilotswarm.workflow-request.v1',
          'pilotswarm.tool-composition.v1'
      ))
)
SELECT count(*) FILTER (WHERE claimable) AS ready,
       count(*) FILTER (WHERE occupied) AS occupied,
       coalesce(max(extract(epoch FROM observed_at - visible_at)) FILTER (WHERE claimable), 0)::double precision
           AS oldest_ready_seconds
FROM eligible;

REVOKE ALL ON pilotswarm_scaling.linux_worker_demand FROM PUBLIC;
COMMIT;
