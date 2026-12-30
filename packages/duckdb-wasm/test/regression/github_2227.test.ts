import * as duckdb from '../../src';
import { globToRegExp } from '../../src/bindings/opfs_scratch';

// https://github.com/duckdb/duckdb-wasm/issues/2227
function describeBrowser(description: string, specDefinitions: () => void): void {
    if (typeof window !== 'undefined') {
        describe(description, specDefinitions);
    }
}

const encoder = new TextEncoder();

export function test2227(db: () => duckdb.AsyncDuckDB): void {
    describe('GitHub issues', () => {
        it('2227: globToRegExp matches exact names, wildcards, and metacharacters', () => {
            expect(globToRegExp('foo').test('foo')).toBeTrue();
            expect(globToRegExp('foo').test('foo2')).toBeFalse();
            expect(globToRegExp('foo').test('foo.csv')).toBeFalse();
            expect(globToRegExp('foo').test('foo/bar')).toBeFalse();
            expect(globToRegExp('').test('foo')).toBeFalse();
            expect(globToRegExp('').test('')).toBeTrue();

            expect(globToRegExp('foo*').test('foo')).toBeTrue();
            expect(globToRegExp('foo*').test('foo2')).toBeTrue();
            expect(globToRegExp('foo*').test('foo.csv')).toBeTrue();
            expect(globToRegExp('foo*').test('foo/bar')).toBeFalse();
            expect(globToRegExp('foo/*.csv').test('foo/bar.csv')).toBeTrue();
            expect(globToRegExp('foo/*.csv').test('foo/sub/baz.csv')).toBeFalse();

            expect(globToRegExp('foo?').test('foo2')).toBeTrue();
            expect(globToRegExp('foo?').test('foo')).toBeFalse();
            expect(globToRegExp('foo?').test('foo23')).toBeFalse();
            expect(globToRegExp('foo?').test('foo/')).toBeFalse();

            expect(globToRegExp('foo/**/*.csv').test('foo/bar.csv')).toBeTrue();
            expect(globToRegExp('foo/**/*.csv').test('foo/sub/baz.csv')).toBeTrue();
            expect(globToRegExp('foo/**/*.csv').test('foo/a/b/c.csv')).toBeTrue();
            expect(globToRegExp('**/foo.csv').test('foo.csv')).toBeTrue();
            expect(globToRegExp('**/foo.csv').test('a/b/foo.csv')).toBeTrue();
            expect(globToRegExp('foo**/bar').test('foo/bar')).toBeTrue();
            expect(globToRegExp('foo**/bar').test('foo1/bar')).toBeTrue();
            expect(globToRegExp('foo**/bar').test('foobar')).toBeFalse();
            expect(globToRegExp('a/**/**/b').test('a/b')).toBeTrue();
            expect(globToRegExp('a/**/**/b').test('a/x/b')).toBeTrue();
            expect(globToRegExp('a/**/**/b').test('a/x/y/b')).toBeTrue();
            expect(globToRegExp('foo/**').test('foo/a/b')).toBeTrue();

            expect(globToRegExp('foo.csv').test('foo.csv')).toBeTrue();
            expect(globToRegExp('foo.csv').test('fooXcsv')).toBeFalse();
            expect(globToRegExp('foo.csv').test('foo.csv.bak')).toBeFalse();
            expect(globToRegExp('data(1)+v2.csv').test('data(1)+v2.csv')).toBeTrue();
            expect(globToRegExp('data(1)+v2.csv').test('data(1)+v2.csv2')).toBeFalse();
            expect(globToRegExp('report[1].csv').test('report[1].csv')).toBeTrue();
            expect(globToRegExp('report[1].csv').test('report1.csv')).toBeFalse();
            expect(globToRegExp('a$b^c{1}|d\\e').test('a$b^c{1}|d\\e')).toBeTrue();
        });
    });

    describeBrowser('GitHub issues', () => {
        let conn: duckdb.AsyncDuckDBConnection;
        beforeEach(async () => {
            await db().flushFiles();
            conn = await db().connect();
        });
        afterEach(async () => {
            await conn.close();
            await db().flushFiles();
            await db().dropFiles();
        });

        it('2227: exact registered parquet handle does not match prefix siblings', async () => {
            await conn.query(`COPY (SELECT 1 AS id, 'from-foo' AS msg) TO '/tmp/gh2227_foo.parquet' (FORMAT PARQUET)`);
            await conn.query(
                `COPY (SELECT 2 AS id, 'from-foo2' AS msg) TO '/tmp/gh2227_foo2.parquet' (FORMAT PARQUET)`,
            );
            const bytesFoo = await db().copyFileToBuffer('/tmp/gh2227_foo.parquet');
            const bytesFoo2 = await db().copyFileToBuffer('/tmp/gh2227_foo2.parquet');
            const fileFoo = new File([bytesFoo], 'foo.parquet', { type: 'application/octet-stream' });
            const fileFoo2 = new File([bytesFoo2], 'foo2.parquet', { type: 'application/octet-stream' });

            await db().registerFileHandle('foo', fileFoo, duckdb.DuckDBDataProtocol.BROWSER_FILEREADER, true);
            await db().registerFileHandle('foo2', fileFoo2, duckdb.DuckDBDataProtocol.BROWSER_FILEREADER, true);

            const readRes = await conn.query(`SELECT id::INTEGER AS id, msg, filename FROM read_parquet('foo') ORDER BY id`);
            expect(readRes.toArray().map(r => r.toJSON())).toEqual([{ id: 1, msg: 'from-foo', filename: 'foo' }]);

            const globRes = await conn.query(`SELECT file FROM glob('foo') ORDER BY file`);
            expect(globRes.toArray().map(r => r.file)).toEqual(['foo']);

            const globFilesRes = await db().globFiles('foo');
            expect(globFilesRes.map(f => f.fileName).sort()).toEqual(['foo']);

            // Explicit wildcards still match sibling handles
            const starRes = await conn.query(`SELECT id::INTEGER AS id, msg, filename FROM read_parquet('foo*') ORDER BY id`);
            expect(starRes.toArray().map(r => r.toJSON())).toEqual([
                { id: 1, msg: 'from-foo', filename: 'foo' },
                { id: 2, msg: 'from-foo2', filename: 'foo2' },
            ]);
        });

        it('2227: exact CSV handles (directIO true/false), wildcards, metacharacters, and empty pattern', async () => {
            const files: Array<[string, string, boolean]> = [
                ['foo', 'id\n1\n', true],
                ['foo2', 'id\n2\n', false],
                ['foo.csv', 'id\n3\n', false],
                ['foo.csv.bak', 'id\n4\n', true],
                ['fooXcsv', 'id\n5\n', false],
                ['foo/bar.csv', 'id\n6\n', false],
                ['foo/sub/baz.csv', 'id\n7\n', false],
                ['data(1)+v2.csv', 'id\n8\n', false],
                ['data(1)+v2.csv2', 'id\n9\n', false],
                ['report[1].csv', 'id\n10\n', false],
                ['report1.csv', 'id\n11\n', false],
            ];
            for (const [name, content, directIO] of files) {
                await db().registerFileHandle(
                    name,
                    new File([encoder.encode(content)], name, { type: 'text/plain' }),
                    duckdb.DuckDBDataProtocol.BROWSER_FILEREADER,
                    directIO,
                );
            }

            const globPaths = async (pattern: string): Promise<string[]> => {
                const res = await conn.query(`SELECT file FROM glob('${pattern}') ORDER BY file`);
                return res.toArray().map(r => String(r.file));
            };

            const csvFoo = await conn.query(`SELECT id::INTEGER AS id, filename FROM read_csv('foo') ORDER BY id`);
            expect(csvFoo.toArray().map(r => r.toJSON())).toEqual([{ id: 1, filename: 'foo' }]);

            const csvFooDot = await conn.query(`SELECT id::INTEGER AS id, filename FROM read_csv('foo.csv') ORDER BY id`);
            expect(csvFooDot.toArray().map(r => r.toJSON())).toEqual([{ id: 3, filename: 'foo.csv' }]);

            expect(await globPaths('foo')).toEqual(['foo']);
            expect(await globPaths('foo.csv')).toEqual(['foo.csv']);
            expect(await globPaths('data(1)+v2.csv')).toEqual(['data(1)+v2.csv']);
            expect(await globPaths('report[1].csv')).toEqual(['report[1].csv']);
            expect(await globPaths('')).toEqual([]);

            expect(await globPaths('foo?')).toEqual(['foo2']);
            expect(await globPaths('foo*')).toEqual([
                'foo',
                'foo.csv',
                'foo.csv.bak',
                'foo/bar.csv',
                'foo/sub/baz.csv',
                'foo2',
                'fooXcsv',
            ]);
            expect(await globPaths('foo/**/*.csv')).toEqual(['foo/bar.csv', 'foo/sub/baz.csv']);
        });
    });
}
