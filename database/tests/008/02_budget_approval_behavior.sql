-- 02_budget_approval_behavior.sql
-- Disposable database only. All data changes are rolled back.

BEGIN;

SELECT set_config('app.current_user_id', '3', true);

-- Test 1: Real DRAFT budget must be rejected.
DO $$
DECLARE
    v_rejected BOOLEAN := FALSE;
BEGIN
    BEGIN
        INSERT INTO public.quotations (
            project_id,
            budget_id,
            version_number,
            quotation_number,
            prepared_by
        )
        VALUES (
            9,
            3,
            1,
            'SBL-QUO-008992',
            3
        );

    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM =
            'Cannot create quotation: Budget must be APPROVED first.' THEN
            v_rejected := TRUE;
        ELSE
            RAISE;
        END IF;
    END;

    IF NOT v_rejected THEN
        RAISE EXCEPTION 'FAIL: DRAFT budget quotation was accepted';
    END IF;

    RAISE NOTICE 'PASS: DRAFT budget rejected';
END;
$$;

-- Create temporary spoof table.
CREATE TEMP TABLE budgets (
    budget_id BIGINT,
    project_id BIGINT,
    approval_status VARCHAR(20)
);

-- Spoof the real DRAFT budget as APPROVED.
-- Spoof the real APPROVED budget as DRAFT.
INSERT INTO pg_temp.budgets (
    budget_id,
    project_id,
    approval_status
)
VALUES
    (3, 9, 'APPROVED'),
    (1, 2, 'DRAFT');

-- Deliberately put pg_temp first in the caller's search_path.
SET LOCAL search_path = pg_temp, public;

-- Test 2: Temporary-table spoof must not bypass DRAFT budget gate.
DO $$
DECLARE
    v_rejected BOOLEAN := FALSE;
BEGIN
    BEGIN
        INSERT INTO public.quotations (
            project_id,
            budget_id,
            version_number,
            quotation_number,
            prepared_by
        )
        VALUES (
            9,
            3,
            1,
            'SBL-QUO-008993',
            3
        );

    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM =
            'Cannot create quotation: Budget must be APPROVED first.' THEN
            v_rejected := TRUE;
        ELSE
            RAISE;
        END IF;
    END;

    IF NOT v_rejected THEN
        RAISE EXCEPTION 'FAIL: Temporary-table spoof bypassed budget approval gate';
    END IF;

    RAISE NOTICE 'PASS: Temporary-table spoof rejected';
END;
$$;

-- Test 3: Real APPROVED budget must succeed even though
-- temporary table falsely reports that budget as DRAFT.
DO $$
BEGIN
    INSERT INTO public.quotations (
        project_id,
        budget_id,
        version_number,
        quotation_number,
        prepared_by
    )
    VALUES (
        2,
        1,
        2,
        'SBL-QUO-008991',
        3
    );

    RAISE NOTICE 'PASS: Real APPROVED budget accepted';
END;
$$;

ROLLBACK;
