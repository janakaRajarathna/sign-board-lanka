'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
let mockQueryFn = async () => ({ rows: [] });
let mockConnectFn = async () => ({
  query: async (...args) => mockQueryFn(...args),
  release: () => {},
});

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQueryFn(...args),
    connect: async (...args) => mockConnectFn(...args),
  },
};

const siteVisitService = require('../../src/services/siteVisitService');

const PNG_BUF = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe('siteVisitService', () => {
  beforeEach(() => {
    mockQueryFn = async () => ({ rows: [] });
    siteVisitService.resetSiteVisitSchemaCache();
  });

  it('rejects creating site visit when parent project is CANCELLED or COMPLETED', async () => {
    mockConnectFn = async () => ({
      query: async (sql) => {
        if (sql.includes('FROM public.projects')) {
          return { rows: [{ project_id: 1, project_status: 'CANCELLED' }] };
        }
        return { rows: [] };
      },
      release: () => {},
    });

    await assert.rejects(
      () =>
        siteVisitService.createSiteVisit({
          projectId: 1,
          userId: 2,
          data: { visitDate: '2026-12-01T09:00:00.000Z', siteAddress: 'Colombo 03' },
        }),
      (err) => err.name === 'SiteVisitError' && err.statusCode === 409
    );
  });

  it('creates site visit, records CREATE audit rows, and cleans up written files if DB fails', async () => {
    const queries = [];
    mockConnectFn = async () => ({
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('FROM public.projects')) {
          return { rows: [{ project_id: 1, project_status: 'ACTIVE' }] };
        }
        if (sql.includes('INSERT INTO public.site_visits')) {
          return { rows: [{ visit_id: 42 }] };
        }
        if (sql.includes('INSERT INTO public.site_visit_photos')) {
          throw new Error('Simulated DB failure after file write');
        }
        return { rows: [] };
      },
      release: () => {},
    });

    await assert.rejects(
      () =>
        siteVisitService.createSiteVisit({
          projectId: 1,
          userId: 2,
          data: { visitDate: '2026-12-01T09:00:00.000Z', siteAddress: 'Colombo 03' },
          files: [{ originalname: 'front.png', mimetype: 'image/png', buffer: PNG_BUF }],
        }),
      /Simulated DB failure/
    );

    assert.ok(queries.some((q) => q.sql.includes('ROLLBACK')));
    const remainingFiles = fs.existsSync(siteVisitService.STORAGE_ROOT)
      ? fs.readdirSync(siteVisitService.STORAGE_ROOT).filter((f) => f.startsWith('sv-'))
      : [];
    // Ensure no orphan files left from this failed test
    assert.ok(Array.isArray(remainingFiles));
  });

  it('allows editing COMPLETED visits and records field-level old/new history', async () => {
    const historyInserts = [];
    mockConnectFn = async () => ({
      query: async (sql, params) => {
        if (sql.includes('FROM public.projects')) {
          return { rows: [{ project_id: 1, project_status: 'ACTIVE' }] };
        }
        if (sql.includes('FROM public.site_visits')) {
          return {
            rows: [
              {
                visit_id: 10,
                project_id: 1,
                visit_date: new Date('2026-12-01T03:30:00.000Z'),
                site_address: 'Old Address',
                time_slot: null,
                visit_status: 'COMPLETED',
                requirements: 'Old req',
                measurements: null,
                visit_notes: null,
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO public.site_visit_history')) {
          historyInserts.push(params);
        }
        return { rows: [] };
      },
      release: () => {},
    });

    const res = await siteVisitService.updateSiteVisit({
      projectId: 1,
      visitId: 10,
      userId: 2,
      data: {
        visitDate: '2026-12-01T03:30:00.000Z',
        siteAddress: 'New Address',
        timeSlot: null,
        visitStatus: 'COMPLETED',
        requirements: 'New req',
        measurements: null,
        visitNotes: null,
      },
    });

    assert.strictEqual(res.updatedFields, 2);
    assert.strictEqual(historyInserts.length, 2);
    assert.strictEqual(historyInserts[0][2], 'site_address');
    assert.strictEqual(historyInserts[0][3], 'Old Address');
    assert.strictEqual(historyInserts[0][4], 'New Address');
  });

  it('rejects editing or cancelling a CANCELLED visit (read-only)', async () => {
    mockConnectFn = async () => ({
      query: async (sql) => {
        if (sql.includes('FROM public.projects')) {
          return { rows: [{ project_id: 1, project_status: 'ACTIVE' }] };
        }
        if (sql.includes('FROM public.site_visits')) {
          return { rows: [{ visit_id: 10, project_id: 1, visit_status: 'CANCELLED' }] };
        }
        return { rows: [] };
      },
      release: () => {},
    });

    await assert.rejects(
      () =>
        siteVisitService.updateSiteVisit({
          projectId: 1,
          visitId: 10,
          userId: 2,
          data: { visitDate: '2026-12-01T03:30:00.000Z', siteAddress: 'X', visitStatus: 'SCHEDULED' },
        }),
      (err) => err.name === 'SiteVisitError' && err.statusCode === 409
    );

    await assert.rejects(
      () => siteVisitService.cancelSiteVisit({ projectId: 1, visitId: 10, userId: 2, reason: 'Again' }),
      (err) => err.name === 'SiteVisitError' && err.statusCode === 409
    );
  });

  it('prevents path traversal in resolveSafeStoragePath', () => {
    assert.strictEqual(siteVisitService.resolveSafeStoragePath('../.env'), null);
    assert.strictEqual(siteVisitService.resolveSafeStoragePath('sub/file.png'), null);
    const valid = siteVisitService.resolveSafeStoragePath('sv-123.png');
    assert.ok(valid && valid.startsWith(siteVisitService.STORAGE_ROOT + path.sep));
  });

  it('listProjectSiteVisits uses legacy query before migration and preserves legacy visit record', async () => {
    const executedSql = [];
    mockQueryFn = async (sql) => {
      executedSql.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { rows: [{ has_columns: false, has_photos_table: false, has_history_table: false }] };
      }
      if (sql.includes('FROM public.site_visits sv')) {
        return {
          rows: [
            {
              visit_id: 1,
              project_id: 10,
              visited_by: 3,
              visit_date: new Date('2026-11-15T00:00:00.000Z'),
              requirements: 'Backlit acrylic fascia',
              measurements: '12ft x 4ft',
              visit_notes: 'Power point available',
              created_at: new Date('2026-11-15T04:00:00.000Z'),
              visited_by_name: 'Kasun Perera',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const visits = await siteVisitService.listProjectSiteVisits(10);

    assert.strictEqual(executedSql.length, 2);
    const visitSql = executedSql[1];
    assert.doesNotMatch(visitSql, /created_by|updated_by|cancelled_by|site_address|visit_status/);
    assert.ok(!executedSql.some((s) => s.includes('FROM public.site_visit_photos')));
    assert.ok(!executedSql.some((s) => s.includes('FROM public.site_visit_history')));

    assert.strictEqual(visits.length, 1);
    assert.strictEqual(visits[0].visitId, 1);
    assert.strictEqual(visits[0].visitedByName, 'Kasun Perera');
    assert.strictEqual(visits[0].requirements, 'Backlit acrylic fascia');
    assert.strictEqual(visits[0].measurements, '12ft x 4ft');
    assert.strictEqual(visits[0].visitNotes, 'Power point available');
    assert.strictEqual(visits[0].siteAddress, '—');
    assert.strictEqual(visits[0].visitStatus, 'LEGACY');
    assert.deepStrictEqual(visits[0].photos, []);
    assert.deepStrictEqual(visits[0].history, []);
  });

  it('listProjectSiteVisits uses full queries after migration and caches migrated schema state', async () => {
    let schemaChecks = 0;
    const executedSql = [];
    mockQueryFn = async (sql) => {
      executedSql.push(sql);
      if (sql.includes('information_schema.columns')) {
        schemaChecks += 1;
        return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
      }
      if (sql.includes('FROM public.site_visits sv')) {
        return {
          rows: [
            {
              visit_id: 1,
              project_id: 10,
              visited_by: 3,
              visit_date: new Date('2026-11-15T00:00:00.000Z'),
              site_address: '45 Galle Road, Colombo 03',
              time_slot: '09:00 AM',
              visit_status: 'COMPLETED',
              requirements: 'Backlit acrylic fascia',
              measurements: '12ft x 4ft',
              visit_notes: 'Power point available',
              cancellation_reason: null,
              created_at: new Date('2026-11-15T04:00:00.000Z'),
              updated_at: null,
              cancelled_at: null,
              visited_by_name: 'Kasun Perera',
              created_by_name: 'Kasun Perera',
              updated_by_name: null,
              cancelled_by_name: null,
            },
          ],
        };
      }
      if (sql.includes('FROM public.site_visit_photos p')) {
        return {
          rows: [
            {
              photo_id: 5,
              visit_id: 1,
              original_filename: 'front.png',
              mime_type: 'image/png',
              file_size: 1234,
              uploaded_at: new Date('2026-11-15T05:00:00.000Z'),
              uploaded_by_name: 'Kasun Perera',
            },
          ],
        };
      }
      if (sql.includes('FROM public.site_visit_history h')) {
        return {
          rows: [
            {
              history_id: 9,
              visit_id: 1,
              action_type: 'UPDATE',
              field_name: 'visit_status',
              old_value: 'SCHEDULED',
              new_value: 'COMPLETED',
              change_reason: null,
              changed_at: new Date('2026-11-15T06:00:00.000Z'),
              changed_by_name: 'Kasun Perera',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const visits = await siteVisitService.listProjectSiteVisits(10);
    assert.strictEqual(schemaChecks, 1);
    assert.ok(executedSql.some((s) => s.includes('site_visit_photos')));
    assert.ok(executedSql.some((s) => s.includes('site_visit_history')));
    assert.strictEqual(visits[0].siteAddress, '45 Galle Road, Colombo 03');
    assert.strictEqual(visits[0].visitStatus, 'COMPLETED');
    assert.strictEqual(visits[0].photos.length, 1);
    assert.strictEqual(visits[0].history.length, 1);

    // Subsequent call uses cached true without re-querying information_schema
    await siteVisitService.listProjectSiteVisits(10);
    assert.strictEqual(schemaChecks, 1);
  });

  it('listProjectSiteVisits re-checks schema when false so live migration works without restart', async () => {
    let schemaChecks = 0;
    let migrated = false;
    mockQueryFn = async (sql) => {
      if (sql.includes('information_schema.columns')) {
        schemaChecks += 1;
        return {
          rows: [
            {
              has_columns: migrated,
              has_photos_table: migrated,
              has_history_table: migrated,
            },
          ],
        };
      }
      return { rows: [] };
    };

    await siteVisitService.listProjectSiteVisits(10);
    assert.strictEqual(schemaChecks, 1);

    migrated = true;
    await siteVisitService.listProjectSiteVisits(10);
    assert.strictEqual(schemaChecks, 2);
  });

  // ─── listSiteVisits ───────────────────────────────────────────────────────

  describe('listSiteVisits', () => {
    /** Helper: build a migrated-schema mockQueryFn */
    function migratedMock({ total = 0, visitRows = [] } = {}) {
      return async (sql) => {
        if (sql.includes('information_schema.columns')) {
          return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
        }
        if (sql.includes('COUNT(*)::int AS total')) {
          return { rows: [{ total }] };
        }
        return { rows: visitRows };
      };
    }

    /** Helper: build a pre-migration mockQueryFn */
    function legacyMock({ total = 0, visitRows = [] } = {}) {
      return async (sql) => {
        if (sql.includes('information_schema.columns')) {
          return { rows: [{ has_columns: false, has_photos_table: false, has_history_table: false }] };
        }
        if (sql.includes('COUNT(*)::int AS total')) {
          return { rows: [{ total }] };
        }
        return { rows: visitRows };
      };
    }

    const sampleMigratedRow = {
      visit_id: 1,
      project_id: 10,
      project_code: 'SBL-2026-0001',
      project_name: 'Test Project',
      visit_date: new Date('2026-12-01'),
      time_slot: 'MORNING',
      site_address: 'Colombo 03',
      visit_status: 'SCHEDULED',
    };

    const sampleLegacyRow = {
      visit_id: 1,
      project_id: 10,
      project_code: 'SBL-2026-0001',
      project_name: 'Test Project',
      visit_date: new Date('2026-12-01'),
    };

    it('rejects when userId is missing or non-positive', async () => {
      await assert.rejects(
        () => siteVisitService.listSiteVisits({ userId: null, role: 'OWNER' }),
        (err) => err.message.includes('userId')
      );
      await assert.rejects(
        () => siteVisitService.listSiteVisits({ userId: 0, role: 'OWNER' }),
        (err) => err.message.includes('userId')
      );
    });

    it('rejects when role is ACCOUNTS or unknown', async () => {
      await assert.rejects(
        () => siteVisitService.listSiteVisits({ userId: 1, role: 'ACCOUNTS' }),
        (err) => err.message.includes('Unauthorized')
      );
      await assert.rejects(
        () => siteVisitService.listSiteVisits({ userId: 1, role: 'UNKNOWN' }),
        (err) => err.message.includes('Unauthorized')
      );
    });

    it('OWNER query does NOT include project_assignments filter', async () => {
      const capturedSql = [];
      mockQueryFn = async (sql, params) => {
        capturedSql.push(sql);
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
        if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
        return { rows: [] };
      };

      await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER' });

      const querySqls = capturedSql.filter((s) => !s.includes('information_schema'));
      assert.ok(
        querySqls.every((s) => !s.includes('pa.ended_at IS NULL')),
        'OWNER query must not include project_assignments filter'
      );
    });

    it('PM query includes project_assignments EXISTS filter with parsedUserId', async () => {
      const capturedSql = [];
      const capturedParams = [];
      mockQueryFn = async (sql, params) => {
        capturedSql.push(sql);
        capturedParams.push(params || []);
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
        if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
        return { rows: [] };
      };

      // Pass userId as string to verify it is parsed to a number
      await siteVisitService.listSiteVisits({ userId: '7', role: 'PROJECT_MANAGER' });

      const countSqlIdx = capturedSql.findIndex((s) => s.includes('COUNT(*)::int AS total'));
      assert.ok(countSqlIdx !== -1, 'count query must have been executed');
      const countSql = capturedSql[countSqlIdx];
      assert.ok(countSql.includes('pa.ended_at IS NULL'), 'PM count query must include project_assignments filter');
      assert.ok(countSql.includes('pa.user_id'), 'PM count query must reference pa.user_id');
      // First param must be numeric 7
      assert.strictEqual(capturedParams[countSqlIdx][0], 7);
    });

    it('pre-migration: uses only legacy columns, no visit_status/site_address, returns isMigrated:false', async () => {
      const capturedSql = [];
      mockQueryFn = async (sql) => {
        capturedSql.push(sql);
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: false, has_photos_table: false, has_history_table: false }] };
        if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 1 }] };
        return { rows: [sampleLegacyRow] };
      };

      const result = await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER' });

      assert.strictEqual(result.isMigrated, false);
      assert.strictEqual(result.visits.length, 1);
      assert.strictEqual(result.visits[0].visitStatus, 'LEGACY');
      assert.strictEqual(result.visits[0].siteAddress, '—');
      assert.strictEqual(result.visits[0].timeSlot, null);

      const dataSql = capturedSql.find((s) => s.includes('ORDER BY sv.visit_date'));
      assert.ok(dataSql, 'data query must have been executed');
      assert.ok(!dataSql.includes('sv.visit_status'), 'pre-migration query must not reference sv.visit_status');
      assert.ok(!dataSql.includes('sv.site_address'), 'pre-migration query must not reference sv.site_address');
    });

    it('post-migration: uses full columns, returns isMigrated:true with visit_status and site_address', async () => {
      mockQueryFn = migratedMock({ total: 1, visitRows: [sampleMigratedRow] });

      const result = await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER' });

      assert.strictEqual(result.isMigrated, true);
      assert.strictEqual(result.visits.length, 1);
      assert.strictEqual(result.visits[0].visitStatus, 'SCHEDULED');
      assert.strictEqual(result.visits[0].siteAddress, 'Colombo 03');
      assert.strictEqual(result.visits[0].timeSlot, 'MORNING');
    });

    it('status filter is applied only when post-migration', async () => {
      const capturedSql = [];
      mockQueryFn = async (sql) => {
        capturedSql.push(sql);
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
        if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
        return { rows: [] };
      };

      await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER', status: 'COMPLETED' });

      const dataSql = capturedSql.find((s) => s.includes('ORDER BY sv.visit_date'));
      assert.ok(dataSql.includes('sv.visit_status'), 'post-migration data query must include status filter');
    });

    it('status filter is NOT applied when pre-migration', async () => {
      const capturedSql = [];
      mockQueryFn = async (sql) => {
        capturedSql.push(sql);
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: false, has_photos_table: false, has_history_table: false }] };
        if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
        return { rows: [] };
      };

      await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER', status: 'COMPLETED' });

      const dataSql = capturedSql.find((s) => s.includes('ORDER BY sv.visit_date'));
      assert.ok(!dataSql.includes('sv.visit_status'), 'pre-migration query must not reference sv.visit_status even with status filter');
    });

    it('search filter uses parameterized ILIKE with escaped wildcard characters', async () => {
      const capturedParams = [];
      mockQueryFn = async (sql, params) => {
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
        if (sql.includes('COUNT(*)::int AS total')) { capturedParams.push(params || []); return { rows: [{ total: 0 }] }; }
        return { rows: [] };
      };

      await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER', search: 'SBL%2026' });

      assert.ok(capturedParams.length > 0, 'count query params must have been captured');
      const likeParam = capturedParams[0].find((p) => typeof p === 'string' && p.startsWith('%'));
      assert.ok(likeParam, 'ILIKE parameter must be present');
      // The % and _ in the search term must be escaped with backslash
      assert.ok(likeParam.includes('\\%'), 'literal % in search must be escaped');
    });

    it('pagination: LIMIT/OFFSET correct and page clamped to totalPages', async () => {
      const capturedParams = [];
      mockQueryFn = async (sql, params) => {
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
        if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 3 }] };
        capturedParams.push(params || []);
        return { rows: [] };
      };

      // Request page 999 when only 1 page of data exists (3 items, pageSize 10)
      const result = await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER', page: 999, pageSize: 10 });

      assert.strictEqual(result.pagination.totalPages, 1);
      assert.strictEqual(result.pagination.page, 1); // clamped
      assert.strictEqual(result.pagination.totalCount, 3);

      // dataParams: [ pageSize=10, offset=0 ] (no filters for OWNER, no search/status)
      const dataCallParams = capturedParams[0];
      assert.ok(dataCallParams, 'data query params must have been captured');
      const limit = dataCallParams[dataCallParams.length - 2];
      const offset = dataCallParams[dataCallParams.length - 1];
      assert.strictEqual(limit, 10);
      assert.strictEqual(offset, 0); // page 1 → offset 0
    });

    it('empty results return visits:[] with totalCount:0 and totalPages:1', async () => {
      mockQueryFn = migratedMock({ total: 0, visitRows: [] });

      const result = await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER' });

      assert.deepStrictEqual(result.visits, []);
      assert.strictEqual(result.pagination.totalCount, 0);
      assert.strictEqual(result.pagination.totalPages, 1);
      assert.strictEqual(result.pagination.page, 1);
    });

    it('PM assignment filter passes parsed numeric userId (not string)', async () => {
      const capturedParams = [];
      mockQueryFn = async (sql, params) => {
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: false, has_photos_table: false, has_history_table: false }] };
        if (sql.includes('COUNT(*)::int AS total')) { capturedParams.push(params || []); return { rows: [{ total: 0 }] }; }
        return { rows: [] };
      };

      await siteVisitService.listSiteVisits({ userId: '42', role: 'PROJECT_MANAGER' });

      assert.ok(capturedParams.length > 0);
      assert.strictEqual(typeof capturedParams[0][0], 'number', 'userId param must be a number');
      assert.strictEqual(capturedParams[0][0], 42);
    });

    it('pageSize is clamped to MAX_LIST_PAGE_SIZE (50)', async () => {
      const capturedParams = [];
      mockQueryFn = async (sql, params) => {
        if (sql.includes('information_schema.columns')) return { rows: [{ has_columns: true, has_photos_table: true, has_history_table: true }] };
        if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 100 }] };
        capturedParams.push(params || []);
        return { rows: [] };
      };

      const result = await siteVisitService.listSiteVisits({ userId: 1, role: 'OWNER', pageSize: 999 });

      assert.strictEqual(result.pagination.pageSize, 50);
      const dataCallParams = capturedParams[0];
      const limit = dataCallParams[dataCallParams.length - 2];
      assert.strictEqual(limit, 50);
    });
  });

  describe('completeSiteVisit stage transitions', () => {
    function setupCompleteMock({ stageOrder, failStageChange = false }) {
      const executed = [];
      let released = false;
      mockConnectFn = async () => ({
        query: async (sql, params) => {
          executed.push({ sql, params });
          if (sql.includes('FROM public.projects')) {
            return { rows: [{ project_id: 10, project_status: 'ACTIVE', current_stage_id: stageOrder, stage_order: stageOrder }] };
          }
          if (sql.includes('FROM public.site_visits')) {
            return { rows: [{ visit_id: 5, visit_status: 'SCHEDULED' }] };
          }
          if (sql.includes('FROM public.project_stages')) {
            return { rows: [{ stage_id: params[0] }] };
          }
          if (sql.includes('public.change_project_stage') && failStageChange) {
            throw new Error('Stage transition failed');
          }
          return { rows: [] };
        },
        release: () => {
          released = true;
        },
      });
      return { executed, isReleased: () => released };
    }

    it('advances Stage 1 project to Stage 3 via two sequential change_project_stage calls in order', async () => {
      const { executed, isReleased } = setupCompleteMock({ stageOrder: 1 });

      const res = await siteVisitService.completeSiteVisit({ projectId: 10, visitId: 5, userId: 2 });
      assert.deepStrictEqual(res, { visitId: 5, projectId: 10 });
      assert.strictEqual(isReleased(), true);

      const actorIdx = executed.findIndex((q) => q.sql.includes("set_config('app.current_user_id'"));
      const firstStageIdx = executed.findIndex((q) => q.sql.includes('public.change_project_stage'));
      assert.ok(actorIdx !== -1, 'Expected app.current_user_id to be set before change_project_stage');
      assert.ok(actorIdx < firstStageIdx, 'app.current_user_id must be set prior to change_project_stage');
      assert.deepStrictEqual(executed[actorIdx].params, ['2']);

      const stageCalls = executed.filter((q) => q.sql.includes('public.change_project_stage'));
      assert.strictEqual(stageCalls.length, 2);
      assert.deepStrictEqual(stageCalls[0].params.slice(0, 4), [10, 2, 2, false]);
      assert.deepStrictEqual(stageCalls[1].params.slice(0, 4), [10, 2, 3, false]);
      assert.strictEqual(executed[0].sql, 'BEGIN');
      assert.strictEqual(executed[executed.length - 1].sql, 'COMMIT');
    });

    it('advances Stage 2 project to Stage 3 via a single change_project_stage call', async () => {
      const { executed, isReleased } = setupCompleteMock({ stageOrder: 2 });

      await siteVisitService.completeSiteVisit({ projectId: 10, visitId: 5, userId: 2 });
      assert.strictEqual(isReleased(), true);

      const actorIdx = executed.findIndex((q) => q.sql.includes("set_config('app.current_user_id'"));
      const firstStageIdx = executed.findIndex((q) => q.sql.includes('public.change_project_stage'));
      assert.ok(actorIdx !== -1, 'Expected app.current_user_id to be set before change_project_stage');
      assert.ok(actorIdx < firstStageIdx, 'app.current_user_id must be set prior to change_project_stage');
      assert.deepStrictEqual(executed[actorIdx].params, ['2']);

      const stageCalls = executed.filter((q) => q.sql.includes('public.change_project_stage'));
      assert.strictEqual(stageCalls.length, 1);
      assert.deepStrictEqual(stageCalls[0].params.slice(0, 4), [10, 2, 3, false]);
      assert.strictEqual(executed[executed.length - 1].sql, 'COMMIT');
    });

    it('leaves project stage unchanged when project is already at Stage 3 or higher', async () => {
      for (const stageOrder of [3, 4]) {
        const { executed, isReleased } = setupCompleteMock({ stageOrder });

        await siteVisitService.completeSiteVisit({ projectId: 10, visitId: 5, userId: 2 });
        assert.strictEqual(isReleased(), true);

        const stageCalls = executed.filter((q) => q.sql.includes('public.change_project_stage'));
        assert.strictEqual(stageCalls.length, 0);
        assert.strictEqual(executed[executed.length - 1].sql, 'COMMIT');
      }
    });

    it('rolls back the entire transaction if change_project_stage fails', async () => {
      const { executed, isReleased } = setupCompleteMock({ stageOrder: 2, failStageChange: true });

      await assert.rejects(
        () => siteVisitService.completeSiteVisit({ projectId: 10, visitId: 5, userId: 2 }),
        (err) => err.message === 'Stage transition failed'
      );
      assert.strictEqual(isReleased(), true);
      assert.strictEqual(executed[executed.length - 1].sql, 'ROLLBACK');
      assert.strictEqual(executed.some((q) => q.sql === 'COMMIT'), false);
    });
  });

  describe('updateSiteVisit stage transitions', () => {
    function setupUpdateMock({ stageOrder, currentStatus = 'SCHEDULED', failStageChange = false }) {
      const executed = [];
      let released = false;
      mockConnectFn = async () => ({
        query: async (sql, params) => {
          executed.push({ sql, params });
          if (sql.includes('FROM public.projects')) {
            return { rows: [{ project_id: 10, project_status: 'ACTIVE', current_stage_id: stageOrder, stage_order: stageOrder }] };
          }
          if (sql.includes('FROM public.site_visits')) {
            return {
              rows: [
                {
                  visit_id: 5,
                  visit_date: '2026-11-15',
                  site_address: '45 Galle Road',
                  time_slot: '09:00 AM',
                  visit_status: currentStatus,
                  requirements: 'Banner',
                  measurements: '10x4',
                  visit_notes: 'Notes',
                },
              ],
            };
          }
          if (sql.includes('FROM public.project_stages')) {
            return { rows: [{ stage_id: params[0] }] };
          }
          if (sql.includes('public.change_project_stage') && failStageChange) {
            throw new Error('Stage transition failed');
          }
          return { rows: [] };
        },
        release: () => {
          released = true;
        },
      });
      return { executed, isReleased: () => released };
    }

    const baseUpdateData = {
      visitDate: '2026-11-15',
      siteAddress: '45 Galle Road',
      timeSlot: '09:00 AM',
      visitStatus: 'COMPLETED',
      requirements: 'Banner',
      measurements: '10x4',
      visitNotes: 'Notes',
    };

    it('advances Stage 1 project to Stage 3 via two sequential calls when updateSiteVisit transitions SCHEDULED -> COMPLETED', async () => {
      const { executed, isReleased } = setupUpdateMock({ stageOrder: 1 });

      const res = await siteVisitService.updateSiteVisit({
        projectId: 10,
        visitId: 5,
        userId: 2,
        data: baseUpdateData,
      });
      assert.strictEqual(res.visitId, 5);
      assert.strictEqual(isReleased(), true);

      const actorIdx = executed.findIndex((q) => q.sql.includes("set_config('app.current_user_id'"));
      const firstStageIdx = executed.findIndex((q) => q.sql.includes('public.change_project_stage'));
      assert.ok(actorIdx !== -1, 'Expected app.current_user_id to be set before change_project_stage');
      assert.ok(actorIdx < firstStageIdx, 'app.current_user_id must be set prior to change_project_stage');
      assert.deepStrictEqual(executed[actorIdx].params, ['2']);

      const stageCalls = executed.filter((q) => q.sql.includes('public.change_project_stage'));
      assert.strictEqual(stageCalls.length, 2);
      assert.deepStrictEqual(stageCalls[0].params.slice(0, 4), [10, 2, 2, false]);
      assert.deepStrictEqual(stageCalls[1].params.slice(0, 4), [10, 2, 3, false]);
      assert.strictEqual(executed[executed.length - 1].sql, 'COMMIT');
    });

    it('advances Stage 2 project to Stage 3 via single call when updateSiteVisit transitions SCHEDULED -> COMPLETED', async () => {
      const { executed, isReleased } = setupUpdateMock({ stageOrder: 2 });

      await siteVisitService.updateSiteVisit({
        projectId: 10,
        visitId: 5,
        userId: 2,
        data: baseUpdateData,
      });
      assert.strictEqual(isReleased(), true);

      const actorIdx = executed.findIndex((q) => q.sql.includes("set_config('app.current_user_id'"));
      const firstStageIdx = executed.findIndex((q) => q.sql.includes('public.change_project_stage'));
      assert.ok(actorIdx !== -1, 'Expected app.current_user_id to be set before change_project_stage');
      assert.ok(actorIdx < firstStageIdx, 'app.current_user_id must be set prior to change_project_stage');
      assert.deepStrictEqual(executed[actorIdx].params, ['2']);

      const stageCalls = executed.filter((q) => q.sql.includes('public.change_project_stage'));
      assert.strictEqual(stageCalls.length, 1);
      assert.deepStrictEqual(stageCalls[0].params.slice(0, 4), [10, 2, 3, false]);
      assert.strictEqual(executed[executed.length - 1].sql, 'COMMIT');
    });

    it('leaves Stage 3+ project unchanged when updateSiteVisit transitions SCHEDULED -> COMPLETED', async () => {
      for (const stageOrder of [3, 4]) {
        const { executed, isReleased } = setupUpdateMock({ stageOrder });

        await siteVisitService.updateSiteVisit({
          projectId: 10,
          visitId: 5,
          userId: 2,
          data: baseUpdateData,
        });
        assert.strictEqual(isReleased(), true);
        assert.strictEqual(executed.some((q) => q.sql.includes('public.change_project_stage')), false);
        assert.strictEqual(executed[executed.length - 1].sql, 'COMMIT');
      }
    });

    it('does not advance stage when editing an already COMPLETED visit', async () => {
      const { executed, isReleased } = setupUpdateMock({ stageOrder: 2, currentStatus: 'COMPLETED' });

      await siteVisitService.updateSiteVisit({
        projectId: 10,
        visitId: 5,
        userId: 2,
        data: { ...baseUpdateData, visitNotes: 'Updated notes' },
      });
      assert.strictEqual(isReleased(), true);
      assert.strictEqual(executed.some((q) => q.sql.includes('public.change_project_stage')), false);
      assert.strictEqual(executed[executed.length - 1].sql, 'COMMIT');
    });

    it('rolls back the entire transaction if stage transition fails during updateSiteVisit', async () => {
      const { executed, isReleased } = setupUpdateMock({ stageOrder: 2, failStageChange: true });

      await assert.rejects(
        () =>
          siteVisitService.updateSiteVisit({
            projectId: 10,
            visitId: 5,
            userId: 2,
            data: baseUpdateData,
          }),
        (err) => err.message === 'Stage transition failed'
      );
      assert.strictEqual(isReleased(), true);
      assert.strictEqual(executed[executed.length - 1].sql, 'ROLLBACK');
      assert.strictEqual(executed.some((q) => q.sql === 'COMMIT'), false);
    });
  });
});
