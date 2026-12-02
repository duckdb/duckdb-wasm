import { AsyncDuckDB, DuckDBBundle, VoidLogger } from '../src/';

export function testOPFSConcurrent(bundle: () => DuckDBBundle): void {
    describe('concurrent OPFS scratch mounts', () => {
        it('opens and queries multiple databases on one origin', async () => {
            const { mainWorker, mainModule, pthreadWorker } = bundle();
            const instances = Array.from(
                { length: 8 },
                () => new AsyncDuckDB(new VoidLogger(), new Worker(mainWorker!)),
            );
            try {
                await Promise.all(instances.map(db => db.instantiate(mainModule, pthreadWorker)));
                const results = await Promise.allSettled(
                    instances.map(async db => {
                        await db.open({});
                        const connection = await db.connect();
                        try {
                            const rows = await connection.query('SELECT 42::INTEGER AS answer');
                            return rows.getChildAt(0)?.get(0);
                        } finally {
                            await connection.close();
                        }
                    }),
                );
                expect(results).toEqual(Array.from({ length: 8 }, () => ({ status: 'fulfilled', value: 42 })));
            } finally {
                await Promise.all(instances.map(db => db.terminate()));
            }
        });
    });
}
