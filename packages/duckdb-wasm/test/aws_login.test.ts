import { AsyncDuckDB, AsyncDuckDBConnection, AWSLoginCredentials, AWSLoginGuard, createAWSLoginGuard } from '../src';

const CREDENTIALS: AWSLoginCredentials = {
    accessKeyId: 'ASIATESTKEY',
    secretAccessKey: 'test-secret-access-key',
    sessionToken: 'test-session-token',
    region: 'us-east-1',
};
const REGIONAL_ENDPOINT = 's3.eu-west-1.amazonaws.com';

export function testAWSLogin(db: () => AsyncDuckDB): void {
    describe('AWS sign-in guard', () => {
        let conn: AsyncDuckDBConnection;
        let guard: AWSLoginGuard;
        let httpfs = false;

        const needsHTTPFS = () => {
            if (!httpfs) pending('httpfs is not in the test extension repository');
        };
        const setting = async (name: string) =>
            (await conn.query(`SELECT current_setting('${name}')`)).getChildAt(0)!.get(0);
        const secrets = async () =>
            (
                await conn.query(
                    "SELECT name, persistent, secret_string FROM duckdb_secrets() WHERE name IN ('aws', 'aws_sdk') ORDER BY name",
                )
            )
                .toArray()
                .map(row => ({ name: row.name, persistent: row.persistent, text: row.secret_string as string }));
        const failure = async (action: () => Promise<unknown>): Promise<any> => {
            try {
                await action();
            } catch (e) {
                return e;
            }
            return null;
        };

        beforeAll(async () => {
            const probe = await db().connect();
            // Both the settings and the s3 secret type come from httpfs
            httpfs = await probe.query("SELECT current_setting('s3_use_ssl')").then(
                () => true,
                () => false,
            );
            await probe.close();
        });

        beforeEach(async () => {
            conn = await db().connect();
            guard = createAWSLoginGuard(conn);
        });

        afterEach(async () => {
            if (httpfs) await conn.query('DROP SECRET IF EXISTS aws; DROP SECRET IF EXISTS aws_sdk;');
            await conn.close();
        });

        it('locks the settings from installation until removal', async () => {
            needsHTTPFS();
            await guard.query(`SET s3_endpoint='${REGIONAL_ENDPOINT}';`);
            await guard.check();
            const status = await guard.install(CREDENTIALS);
            expect(status.sdkSecret).toBeTrue();

            const installed = await secrets();
            expect(installed.map(secret => secret.name)).toEqual(['aws', 'aws_sdk']);
            expect(installed.some(secret => secret.persistent)).toBeFalse();
            expect(installed[0].text).toContain(`endpoint=${REGIONAL_ENDPOINT};`);
            expect(installed[0].text).toContain('use_ssl=true');

            for (const sql of [
                "SET s3_endpoint='example.com';",
                "SET GLOBAL s3_endpoint='example.com';",
                'RESET s3_use_ssl;',
                'PRAGMA s3_use_ssl=false;',
                'SELECT 1; SET "S3_ENDPOINT" TO \'example.com\';',
                "/* c */ SET/**/SESSION s3_endpoint = 'example.com';",
                "EXPLAIN ANALYZE SET s3_endpoint='example.com';",
            ]) {
                await expectAsync(guard.query(sql))
                    .withContext(sql)
                    .toBeRejectedWithError(/locked/);
            }
            await expectAsync(guard.send('SET s3_use_ssl=false;')).toBeRejectedWithError(/locked/);
            await expectAsync(guard.prepare("SET s3_endpoint='example.com';")).toBeRejectedWithError(/prepared/);
            expect(await setting('s3_endpoint')).toEqual(REGIONAL_ENDPOINT);
            expect(await setting('s3_use_ssl')).toBeTrue();

            await guard.query("SET threads=1; SET VARIABLE s3_endpoint = 'v'; SELECT 's3_endpoint';");
            expect((await guard.query('SELECT 42;')).getChildAt(0)!.get(0)).toEqual(42);

            await guard.remove();
            expect(await secrets()).toEqual([]);
            await guard.query("SET s3_endpoint='example.com';");
            expect(await setting('s3_endpoint')).toEqual('example.com');
        });

        it('refuses sign-in on an unapproved endpoint or disabled TLS', async () => {
            needsHTTPFS();
            for (const [sql, message] of [
                ["SET s3_endpoint='example.com';", /approved s3_endpoint/],
                [`SET s3_endpoint='${REGIONAL_ENDPOINT}.evil.example';`, /approved s3_endpoint/],
                [`SET s3_endpoint='https://${REGIONAL_ENDPOINT}';`, /approved s3_endpoint/],
                [`SET s3_endpoint='${REGIONAL_ENDPOINT}'; SET s3_use_ssl=false;`, /s3_use_ssl/],
            ] as [string, RegExp][]) {
                await guard.query(sql);
                await expectAsync(guard.check()).withContext(sql).toBeRejectedWithError(message);
                const refused = await failure(() => guard.install(CREDENTIALS));
                expect(refused?.message).withContext(sql).toMatch(message);
                expect(refused?.message).not.toContain(CREDENTIALS.secretAccessKey);
                expect(await secrets())
                    .withContext(sql)
                    .toEqual([]);
            }
            // A refused sign-in leaves the settings editable
            await guard.query("SET s3_endpoint=''; SET s3_use_ssl=true;");
            await guard.check();
        });

        it('keeps user secrets and holds the lock across a rolled-back drop', async () => {
            needsHTTPFS();
            await guard.query("CREATE SECRET aws (TYPE s3, KEY_ID 'user-key');");
            await expectAsync(guard.install(CREDENTIALS)).toBeRejectedWithError(/already exists/);
            expect((await secrets())[0].text).toContain('key_id=user-key');
            await guard.query('DROP SECRET aws;');

            await guard.install(CREDENTIALS);
            await guard.query('BEGIN; DROP SECRET aws; DROP SECRET aws_sdk;');
            await expectAsync(guard.query('SET s3_use_ssl=false;')).toBeRejectedWithError(/locked/);
            expect((await failure(() => guard.remove()))?.busy).toEqual('transaction');
            await guard.query('ROLLBACK;');
            await expectAsync(guard.query('SET s3_use_ssl=false;')).toBeRejectedWithError(/locked/);

            await guard.query("CREATE OR REPLACE SECRET aws (TYPE s3, KEY_ID 'user-key');");
            await expectAsync(guard.query('SET s3_use_ssl=false;')).toBeRejectedWithError(/locked/);
            const rotated = { ...CREDENTIALS, accessKeyId: 'ASIAROTATED' };
            await expectAsync(guard.install(rotated, true)).toBeRejectedWithError(/already exists/);
            await guard.remove();
            const left = await secrets();
            expect(left.map(secret => secret.name)).toEqual(['aws']);
            expect(left[0].text).toContain('key_id=user-key');
            await guard.query('SET s3_use_ssl=false;');
            expect(await setting('s3_use_ssl')).toBeFalse();
            await expectAsync(guard.install(CREDENTIALS, true)).toBeRejectedWithError(/removed/);
        });

        it('keeps credentials out of the query log', async () => {
            needsHTTPFS();
            const log = spyOn(db().logger, 'log').and.callThrough();
            await guard.install(CREDENTIALS);
            await guard.query('SELECT 42;');
            await guard.remove();
            const logged = log.calls.allArgs().map(args => JSON.stringify(args));
            expect(logged.some(entry => entry.includes('SELECT 42;'))).toBeTrue();
            for (const value of [CREDENTIALS.secretAccessKey, CREDENTIALS.sessionToken]) {
                expect(logged.some(entry => entry.includes(value))).toBeFalse();
            }
        });

        it('rejects incomplete credentials', async () => {
            for (const credentials of [
                undefined,
                { ...CREDENTIALS, sessionToken: '' },
                { ...CREDENTIALS, accessKeyId: 'ASIA;TEST' },
            ]) {
                await expectAsync(guard.install(credentials as any)).toBeRejectedWithError(
                    'Invalid AWS sign-in credentials',
                );
            }
            expect((await conn.query('SELECT 42;')).getChildAt(0)!.get(0)).toEqual(42);
        });

        // The guard does not inspect EXECUTE. If this fails after a DuckDB upgrade, it has to.
        it('relies on the engine refusing to prepare a setting change in SQL', async () => {
            for (const sql of [
                "PREPARE p AS SET s3_endpoint='example.com';",
                'PREPARE p AS RESET s3_use_ssl;',
                'PREPARE p AS PRAGMA s3_use_ssl=false;',
            ]) {
                await expectAsync(conn.query(sql))
                    .withContext(sql)
                    .toBeRejectedWithError(/not a preparable statement/);
            }
        });
    });
}
