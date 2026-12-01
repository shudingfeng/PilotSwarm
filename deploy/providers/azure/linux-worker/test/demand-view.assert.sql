BEGIN;

INSERT INTO ps_duroxide.sessions VALUES
    ('affine', floor(extract(epoch FROM CURRENT_TIMESTAMP + interval '1 minute') * 1000)::bigint),
    ('expired', floor(extract(epoch FROM CURRENT_TIMESTAMP - interval '1 minute') * 1000)::bigint);

INSERT INTO ps_duroxide.worker_queue VALUES
    (CURRENT_TIMESTAMP - interval '15 seconds', NULL, NULL, NULL, NULL),
    (CURRENT_TIMESTAMP - interval '5 seconds', 'expired', 'pilotswarm.workspaces.v1', NULL, NULL),
    (CURRENT_TIMESTAMP - interval '10 seconds', NULL, NULL, 'expired-lock', 1),
    (CURRENT_TIMESTAMP - interval '1 hour', 'affine', NULL, NULL, NULL),
    (CURRENT_TIMESTAMP + interval '1 minute', NULL, NULL, NULL, NULL),
    (CURRENT_TIMESTAMP - interval '1 hour', NULL, 'owner:example', NULL, NULL),
    (CURRENT_TIMESTAMP - interval '1 hour', 'affine', 'pilotswarm.tool-composition.v1', 'leased',
        floor(extract(epoch FROM CURRENT_TIMESTAMP + interval '1 minute') * 1000)::bigint);

CREATE ROLE scaler_fixture;
GRANT USAGE ON SCHEMA pilotswarm_scaling TO scaler_fixture;
GRANT SELECT ON pilotswarm_scaling.linux_worker_demand TO scaler_fixture;
SET LOCAL ROLE scaler_fixture;

DO $$
DECLARE
    metrics record;
BEGIN
    SELECT * INTO STRICT metrics FROM pilotswarm_scaling.linux_worker_demand;
    IF metrics.ready <> 3 OR metrics.occupied <> 1 OR metrics.oldest_ready_seconds <> 15 THEN
        RAISE EXCEPTION 'Unexpected activity demand: %', metrics;
    END IF;
    IF has_schema_privilege('ps_duroxide', 'USAGE') THEN
        RAISE EXCEPTION 'Scaler can read the raw worker queue';
    END IF;
END $$;

RESET ROLE;
DELETE FROM ps_duroxide.worker_queue;
DO $$
BEGIN
    IF NOT (SELECT ready = 0 AND occupied = 0 AND oldest_ready_seconds = 0
        FROM pilotswarm_scaling.linux_worker_demand) THEN
        RAISE EXCEPTION 'An empty queue did not return zero demand';
    END IF;
END $$;

ROLLBACK;
