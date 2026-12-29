import * as arrow from 'apache-arrow';
import * as duckdb from '../src/';

function column(table: arrow.Table, index: number): any[] {
    const vector = table.getChildAt(index)!;
    return Array.from({ length: vector.length }, (_, row) => vector.get(row));
}

function typeNames(table: { schema: arrow.Schema }): string[] {
    return table.schema.fields.map(field => field.type.toString());
}

function columnNames(table: arrow.Table): string[] {
    return table.schema.fields.map(field => field.name);
}

export function testQueryResults(db: () => duckdb.DuckDBBindings): void {
    let conn: duckdb.DuckDBConnection;
    beforeEach(() => {
        conn = db().connect();
    });

    afterEach(() => {
        conn.close();
        db().flushFiles();
        db().dropFiles();
    });

    const reopen = (query: duckdb.DuckDBQueryConfig) => {
        conn.close();
        db().open({ query });
        conn = db().connect();
    };

    describe('Statements of a query', () => {
        it('returns the last SELECT', () => {
            const result = conn.query('SELECT 1 AS a; SELECT 2 AS b');
            expect(columnNames(result)).toEqual(['b']);
            expect(column(result, 0)).toEqual([2]);
        });

        it('returns the SELECT that precedes a CREATE TABLE', () => {
            const result = conn.query('SELECT 1 AS a; CREATE TEMP TABLE t1(i INT)');
            expect(columnNames(result)).toEqual(['a']);
            expect(column(result, 0)).toEqual([1]);
            expect(conn.query('SELECT * FROM t1').numRows).toBe(0);
        });

        it('returns the SELECT that precedes an INSERT', () => {
            conn.query('CREATE TEMP TABLE t1(i INT)');
            const result = conn.query('SELECT 1 AS a; INSERT INTO t1 VALUES (7), (8)');
            expect(columnNames(result)).toEqual(['a']);
            expect(column(result, 0)).toEqual([1]);
            expect(column(conn.query('SELECT i FROM t1 ORDER BY i'), 0)).toEqual([7, 8]);
        });

        it('returns the insert count', () => {
            const result = conn.query('CREATE TEMP TABLE t2(i INT); INSERT INTO t2 VALUES (1)');
            expect(columnNames(result)).toEqual(['Count']);
            expect(column(result, 0)).toEqual([1n]);
        });

        it('returns no columns without a statement', () => {
            for (const text of ['', '-- nothing']) {
                const result = conn.query(text);
                expect(result.numCols).withContext(text).toBe(0);
                expect(result.numRows).withContext(text).toBe(0);
            }
        });

        it('runs the statements that precede a syntax error', () => {
            expect(() => conn.query('CREATE TEMP TABLE t3(i INT); SELEC')).toThrowError(/syntax error/i);
            expect(conn.query('SELECT * FROM t3').numRows).toBe(0);
        });

        it('aborts the transaction after a failure, until its ROLLBACK', () => {
            for (const failing of ['SELECT * FROM missing_table', 'SELEC', "SELECT 'x'::INT"]) {
                conn.query('BEGIN; CREATE TEMP TABLE tx(i INT)');
                expect(() => conn.query(failing))
                    .withContext(failing)
                    .toThrow();
                expect(() => conn.query('SELECT * FROM tx'))
                    .withContext(failing)
                    .toThrowError(/Current transaction is aborted/);
                conn.query('ROLLBACK');
                expect(() => conn.query('SELECT * FROM tx'))
                    .withContext(failing)
                    .toThrowError(/tx does not exist/);
            }
        });

        it('returns a PIVOT', () => {
            conn.query(`CREATE TEMP TABLE cities(country VARCHAR, year INTEGER, population INTEGER);
                INSERT INTO cities VALUES ('NL', 2000, 1005), ('NL', 2010, 1065), ('US', 2000, 564)`);
            const result = conn.query('PIVOT cities ON year USING max(population) ORDER BY country');
            expect(columnNames(result)).toEqual(['country', '2000', '2010']);
            expect(column(result, 0)).toEqual(['NL', 'US']);
            expect(column(result, 1)).toEqual([1005, 564]);
            expect(column(result, 2)).toEqual([1065, null]);
        });

        it('returns the columns of a PIVOT of an empty table', () => {
            conn.query('CREATE TEMP TABLE no_cities(country VARCHAR, year INTEGER, population INTEGER)');
            const result = conn.query('PIVOT no_cities ON year USING max(population)');
            expect(columnNames(result)).toEqual(['country']);
            expect(result.numRows).toBe(0);
        });

        it('returns the rows of a filter in full batches', () => {
            const result = conn.query('SELECT i FROM range(20000) t(i) WHERE i % 7 = 2');
            expect(result.batches.map(batch => batch.numRows)).toEqual([2048, 809]);
        });

        it('accepts NUL bytes', () => {
            expect(column(conn.query("SELECT length('a\0b')::INT AS n"), 0)).toEqual([3]);
            expect(conn.query('SELECT 1 \0, 2').numCols).toBe(2);
        });
    });

    describe('The errors_as_json setting', () => {
        it('makes the messages JSON', () => {
            const thrown = (run: () => void) => {
                try {
                    run();
                } catch (e: any) {
                    return JSON.parse(e.message).exception_type;
                }
                return null;
            };
            const stmt = conn.prepare('SELECT ?::INT AS v');
            conn.query('CREATE TEMP TABLE dropped (v INT)');
            const stale = conn.prepare('SELECT * FROM dropped');
            conn.query('DROP TABLE dropped');
            conn.query('SET errors_as_json = true');
            expect(thrown(() => conn.query('SELEC'))).toBe('Parser');
            expect(thrown(() => conn.query('SELECT * FROM missing_table'))).toBe('Catalog');
            expect(thrown(() => conn.query("SELECT error('x')"))).toBe('Invalid Input');
            expect(thrown(() => stmt.query('x'))).toBe('Conversion');
            expect(thrown(() => stale.query())).toBe('Catalog');
            expect(thrown(() => stale.send())).toBe('Catalog');
            stale.close();
            stmt.close();
        });
    });

    describe('An open result stream', () => {
        it('makes query() fail and stays readable', async () => {
            const rows = 200_000;
            const reader = await conn.send(`SELECT i::INT AS i FROM range(${rows}) t(i)`, true);
            let read = reader.next().value.numRows;
            expect(read).toBeGreaterThan(0);
            for (const text of ['SELECT 1', '', 'SELEC']) {
                expect(() => conn.query(text))
                    .withContext(text)
                    .toThrowError(/open result/);
            }
            for (const batch of reader) read += batch.numRows;
            expect(read).toBe(rows);
            expect(column(conn.query('SELECT 1'), 0)).toEqual([1]);
        });

        it('can be abandoned with an open statement by closing the connection', async () => {
            const other = db().connect();
            const stmt = other.prepare('SELECT ?::INT AS v');
            expect(column(stmt.query(1), 0)).toEqual([1]);
            const reader = await other.send('SELECT i FROM range(200000) t(i)', true);
            expect(reader.next().value.numRows).toBeGreaterThan(0);
            other.close();
            expect(column(conn.query('SELECT 1'), 0)).toEqual([1]);
        });
    });

    describe('Query config casts', () => {
        afterEach(() => {
            reopen({});
        });

        it('castBigIntToDouble matches a SQL CAST', () => {
            reopen({ castBigIntToDouble: true });
            const result = conn.query(`SELECT v, v::DOUBLE, u, u::DOUBLE FROM (VALUES
                (0::BIGINT, 0::UBIGINT), (-1, 1), (NULL, NULL), (9007199254740993, 9007199254740993),
                (-9223372036854775808, 0), (9223372036854775807, 18446744073709551615)) t(v, u)`);
            expect(typeNames(result)).toEqual(['Float64', 'Float64', 'Float64', 'Float64']);
            expect(column(result, 0)).toEqual([0, -1, null, 9007199254740992, -(2 ** 63), 2 ** 63]);
            expect(column(result, 0)).toEqual(column(result, 1));
            expect(column(result, 2)).toEqual([0, 1, null, 9007199254740992, 0, 2 ** 64]);
            expect(column(result, 2)).toEqual(column(result, 3));
        });

        it('castTimestampToDate matches a SQL CAST', () => {
            reopen({ castTimestampToDate: true });
            const timestamps = `(VALUES (TIMESTAMP '2024-02-29 12:34:56.789999'), (NULL),
                (TIMESTAMP '1969-12-31 23:59:59.999999'), (TIMESTAMP '1677-09-22 00:00:00.5')) t(v)`;
            const types = ['TIMESTAMP', 'TIMESTAMP_S', 'TIMESTAMP_NS', 'TIMESTAMPTZ'];
            for (const type of types) {
                const result = conn.query(`
                    SELECT v::${type}, epoch_ms(v::${type}::TIMESTAMP_MS::TIMESTAMP)::DOUBLE FROM ${timestamps}`);
                expect(typeNames(result)[0]).withContext(type).toBe('Date64<MILLISECOND>');
                expect(column(result, 0).map(v => (v === null ? null : Number(v))))
                    .withContext(type)
                    .toEqual(column(result, 1));
            }
            const extremes = conn.query(`SELECT v, epoch_ms(v::TIMESTAMP_MS::TIMESTAMP) FROM (VALUES
                (TIMESTAMP '290309-12-22 (BC) 00:00:00'), (TIMESTAMP '294247-01-10 04:00:54.775')) t(v)`);
            // Arrow refuses to return such dates as numbers
            const raw = Array.from(extremes.getChildAt(0)!.data[0].values);
            expect(raw).toEqual([-9223372022400000n, 9223372036854775n]);
            expect(raw).toEqual(column(extremes, 1));
            // Rounds up to a millisecond that is out of range
            expect(() => conn.query("SELECT TIMESTAMP '294247-01-10 04:00:54.775806' AS v")).toThrowError(
                /294247-01-10 04:00:54.775806 can't be cast/,
            );
        });

        // The decimals are scaled by a multiplication that is not correctly rounded, unlike a SQL CAST
        it('castDecimalToDouble keeps its values', () => {
            reopen({ castDecimalToDouble: true });
            const result = conn.query(`SELECT * FROM (VALUES
                (0.3::DECIMAL(4,1), 1234.5678::DECIMAL(9,4), 0.3::DECIMAL(18,3), 0.3::DECIMAL(38,10)),
                (-0.7, -99999.9999, -123456789012345.678, -1234567890123456789012345678.0123456789),
                (NULL, NULL, NULL, NULL)) t(a, b, c, d)`);
            expect(typeNames(result)).toEqual(['Float64', 'Float64', 'Float64', 'Float64']);
            expect(column(result, 0)).toEqual([0.30000000000000004, -0.7000000000000001, null]);
            expect(column(result, 1)).toEqual([1234.5678, -99999.99990000001, null]);
            expect(column(result, 2)).toEqual([0.3, -123456789012345.69, null]);
            expect(column(result, 3)).toEqual([0.3, Number('-1.2345678901234568e27'), null]);
        });

        it('casts only the columns it applies to', () => {
            reopen({ castDecimalToDouble: true });
            const result = conn.query(`
                SELECT i::INT AS i, (i / 2)::DECIMAL(9,1) AS d, 'row ' || i AS s, [i::INT] AS l FROM range(5000) t(i)`);
            expect(typeNames(result)).toEqual(['Int32', 'Float64', 'Utf8', 'List<Int32>']);
            expect(result.numRows).toBe(5000);
            const last = result.get(4999)!;
            expect(last.i).toBe(4999);
            expect(last.d).toBe(2499.5);
            expect(last.s).toBe('row 4999');
            expect(Array.from(last.l)).toEqual([4999]);
        });
    });

    describe('Arrow types', () => {
        it('of TIMESTAMPTZ, LIST and VARCHAR', () => {
            const result = conn.query(`SELECT TIMESTAMPTZ '2024-01-01 00:00:00+00' AS ts,
                [TIMESTAMPTZ '2024-01-01 00:00:00+00'] AS tss, [1, 2] AS l, 'text' AS s`);
            expect(typeNames(result)).toEqual([
                'Timestamp<MICROSECOND, UTC>',
                'List<Timestamp<MICROSECOND, UTC>>',
                'List<Int32>',
                'Utf8',
            ]);
        });

        it('keep UTC when the session has another time zone', () => {
            try {
                conn.query("SET TimeZone = 'Europe/Amsterdam'");
            } catch (e: any) {
                pending('the TimeZone setting needs ICU, which only loadable builds can load: ' + e.message);
            }
            const result = conn.query(`SELECT TIMESTAMPTZ '2024-01-01 00:00:00+00' AS ts,
                [TIMESTAMPTZ '2024-01-01 00:00:00+00'] AS tss`);
            expect(typeNames(result)).toEqual(['Timestamp<MICROSECOND, UTC>', 'List<Timestamp<MICROSECOND, UTC>>']);
            expect(Number(column(result, 0)[0])).toBe(Date.UTC(2024, 0, 1));
        });

        it('do not follow the Arrow settings of the session', async () => {
            const sql = `SELECT 'text' AS s, [1, 2] AS l, '\\x01'::BLOB AS b, 1::HUGEINT AS h, true AS t,
                '00000000-0000-0000-0000-000000000001'::UUID AS u`;
            const filter = 'SELECT i FROM range(20000) t(i) WHERE i % 7 = 2';
            const expected = typeNames(conn.query(sql));
            const settings = {
                arrow_large_buffer_size: 'true',
                arrow_lossless_conversion: 'true',
                arrow_output_list_view: 'true',
                produce_arrow_string_view: 'true',
                arrow_output_version: "'1.5'",
            };
            const names = Object.keys(settings) as (keyof typeof settings)[];
            for (const changed of [...names.map(name => [name]), names]) {
                const set = changed.map(name => `SET ${name} = ${settings[name]};`).join(' ');
                try {
                    const stmt = conn.prepare(sql);
                    const results = [conn.query(set + sql), conn.query(sql), stmt.query()];
                    stmt.close();
                    for (const result of results) {
                        expect(typeNames(result)).withContext(set).toEqual(expected);
                        expect(column(result, 0)).withContext(set).toEqual(['text']);
                        expect(Array.from(column(result, 1)[0]))
                            .withContext(set)
                            .toEqual([1, 2]);
                    }
                    const [sent] = (await conn.send(sql)).readAll();
                    expect(typeNames(sent)).withContext(set).toEqual(expected);
                    const batches = conn.query(filter).batches.map(batch => batch.numRows);
                    expect(batches).withContext(set).toEqual([2048, 809]);
                } finally {
                    conn.query(names.map(name => `RESET ${name};`).join(' '));
                }
            }
        });

        it('decode two ENUM columns over several batches', () => {
            const rows = 5000;
            const result = conn.query(`SELECT ['a', 'b'][i % 2 + 1]::ENUM('a', 'b') AS x,
                ['c', 'd', 'e'][i % 3 + 1]::ENUM('e', 'd', 'c') AS y FROM range(${rows}) t(i)`);
            expect(result.batches.length).toBeGreaterThan(1);
            expect(column(result, 0)).toEqual(Array.from({ length: rows }, (_, i) => ['a', 'b'][i % 2]));
            expect(column(result, 1)).toEqual(Array.from({ length: rows }, (_, i) => ['c', 'd', 'e'][i % 3]));
        });
    });

    describe('The progress bar', () => {
        it('completes once, at the end of the query', () => {
            try {
                conn.query('LOAD icu');
            } catch (e: any) {
                pending('static builds, which cannot load ICU, abort when they report progress: ' + e.message);
            }
            const runtime = (globalThis as any).DUCKDB_RUNTIME;
            conn.query('CREATE TEMP TABLE big AS SELECT i, i * 7 AS j FROM range(3000000) t(i)');
            const progress = spyOn(runtime, 'progressUpdate');
            conn.query('SET enable_progress_bar = true');
            try {
                for (const text of ['SELECT * FROM big', 'SELECT sum(i) FROM big', 'SELECT * FROM big ORDER BY j']) {
                    progress.calls.reset();
                    conn.query(text);
                    const done = progress.calls.allArgs().map(args => args[0]);
                    expect(done.length).withContext(text).toBeGreaterThan(1);
                    expect(done.indexOf(1))
                        .withContext(text)
                        .toBe(done.length - 1);
                }
            } finally {
                conn.query('SET enable_progress_bar = false');
            }
        });
    });

    describe('A prepared statement', () => {
        const readAll = (reader: arrow.RecordBatchStreamReader) =>
            reader.readAll().flatMap(batch => Array.from(batch.getChildAt(0)!));

        it('runs with query() and send() in any order', () => {
            for (const text of ['SELECT ?::INT + 1 AS v', "SELECT ?::INT + length('a\0b')::INT - 2 AS v"]) {
                const queried = conn.prepare(text);
                expect(column(queried.query(1), 0)).toEqual([2]);
                expect(readAll(queried.send(2))).toEqual([3]);
                expect(column(queried.query(3), 0)).toEqual([4]);
                queried.close();
                const sent = conn.prepare(text);
                expect(readAll(sent.send(1))).toEqual([2]);
                expect(column(sent.query(2), 0)).toEqual([3]);
                sent.close();
            }
        });

        it('binds the types of its arguments', () => {
            const stmt = conn.prepare('SELECT typeof($1) AS t, length($1::VARCHAR)::INT AS n');
            const bound = (value: any) => {
                const result = stmt.query(value);
                return [column(result, 0)[0], column(result, 1)[0]];
            };
            expect(bound(null)).toEqual(['VARCHAR', null]);
            expect(bound(1.5)).toEqual(['DOUBLE', 3]);
            expect(bound(true)).toEqual(['BOOLEAN', 4]);
            expect(bound('a\0b')).toEqual(['VARCHAR', 3]);
            stmt.close();
        });

        it('reports a wrong number of arguments', () => {
            const stmt = conn.prepare('SELECT ?::INT AS v');
            expect(() => stmt.query()).toThrowError(/Values were not provided for the following parameters: 1/);
            expect(() => stmt.query(1, 2)).toThrowError(/Parameter argument\/count mismatch/);
            expect(column(stmt.query(3), 0)).toEqual([3]);
            stmt.close();
        });

        it('needs exactly one statement', () => {
            expect(() => conn.prepare('')).toThrowError(/^Invalid Input Error: No statement to prepare!/);
            expect(() => conn.prepare('SELECT 1; SELECT 2')).toThrowError(
                /^Invalid Input Error: Cannot prepare multiple statements at once!/,
            );
        });
    });
}
