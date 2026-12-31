import { AsyncDuckDB, AsyncDuckDBConnection, DuckDBBundle, VoidLogger } from '../src/';

// Served by karma/http-fixture.cjs
const COMPRESSED_ON_THE_FLY_CSV = '/http-fixture/compressed-on-the-fly.csv';

// https://github.com/duckdb/duckdb-wasm/issues/2341
export function testHTTPRangeProbe(resolveBundle: () => DuckDBBundle): void {
    describe('HTTP range probe', () => {
        let db: AsyncDuckDB | null = null;
        let conn: AsyncDuckDBConnection | null = null;

        afterEach(async () => {
            await conn?.close().catch(() => {});
            await db?.terminate().catch(() => {});
            conn = null;
            db = null;
        });

        for (const reliableHeadRequests of [true, false]) {
            it(`does not truncate the full read that follows it (reliableHeadRequests: ${reliableHeadRequests})`, async () => {
                const bundle = resolveBundle();
                db = new AsyncDuckDB(new VoidLogger(), new Worker(bundle.mainWorker!));
                await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
                await db.open({
                    filesystem: { forceFullHTTPReads: false, allowFullHTTPReads: true, reliableHeadRequests },
                });
                conn = await db.connect();
                // A separate URL per test, for a separate HTTP cache entry
                const url = `${location.origin}${COMPRESSED_ON_THE_FLY_CSV}?reliable=${reliableHeadRequests}`;
                const result = await conn.query(`SELECT content FROM read_text('${url}')`);
                expect(result.getChildAt(0)?.get(0)).toEqual('id,name\n1,duck\n2,goose\n3,swan\n');
            });
        }
    });
}
