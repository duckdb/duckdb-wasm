import * as duckdb from '../src/';
import { Vector } from 'apache-arrow';
import { DuckDBQueryConfig } from '../src/';

// The max interval in microsec from DuckDB is 83 years 3 months 999 days 00:16:39.999999, with months as 30 days.
// Note that due to Arrow JS not supporting the duration type, the castDurationToInterval option is used for intervals.
// This has a side-effect that while the value is in microseconds, it only has millisecond accuracy. This is
// because DuckDB emits intervals in milliseconds and the Arrow Time64 type does not support milliseconds as unit.
//const MAX_INTERVAL_US = (((83 * (12 * 30) + 3 * 30 + 999) * 24 * 60 + 16) * 60 + 39) * 1000000 + 999000;

// JS Date at +/-8640000000000000ms
const MINIMUM_DATE_STR = '-271821-04-20';
const MINIMUM_DATE = new Date(Date.UTC(-271821, 3, 20));
const MAXIMUM_DATE_STR = '275760-09-13';
const MAXIMUM_DATE = new Date(Date.UTC(275760, 8, 13));

// All columns contain 3 values: [min_value, max_value, null]
type AnswerObjectType = {
    [key: string]: any[];
};

interface AllTypesTest {
    name: string;
    query: string;
    skip: string[];
    answerMap: AnswerObjectType;
    answerCount: number;
    queryConfig: DuckDBQueryConfig | null;
}

// These types currently do not work in DuckDB-WASM
// timestamp_xx and date_tz types will soon be fully supported by duckdb and should be added then.
// hugeint, dec_18_3, dec38_10 and uuid require JS BigInts for full support, which is currently not supported by ArrowJS
const NOT_IMPLEMENTED_TYPES = [
    'timestamp_s',
    'timestamp_ms',
    'timestamp_ns',
    'time_tz',
    'time_ns',
    'timestamp_tz',
    'timestamp_tz_ns',
    'bit',
    'hugeint',
    'dec_18_6',
    'dec38_10',
    'uuid',
    'map',
    'date_array',
    'timestamp_array',
    'timestamptz_array',
    'geometry',
];

// These types are supported, but not the full range returned from the test_all_types() table function, here we define
// the limits we do expect to be supported.
const PARTIALLY_IMPLEMENTED_TYPES = ['date', 'timestamp'];
const PARTIALLY_IMPLEMENTED_ANSWER_MAP: AnswerObjectType = {
    date: [MINIMUM_DATE.valueOf(), MAXIMUM_DATE.valueOf(), null],
    timestamp: [MINIMUM_DATE.valueOf(), MAXIMUM_DATE.valueOf(), null],
};

// Subqueries that return the limits of the subset of the full range that is implemented
const PARTIALLY_IMPLEMENTED_TYPES_SUBSTITUTIONS = [
    `(SELECT array_extract(['${MINIMUM_DATE_STR}'::Date,'${MAXIMUM_DATE_STR}'::Date,null],i + 1)) as date`,
    `(SELECT array_extract(['${MINIMUM_DATE_STR}'::Timestamp,'${MAXIMUM_DATE_STR}'::Timestamp,null],i + 1)) as timestamp`,
];

// These types do not work with default configuration, but have
const TYPES_REQUIRING_CUSTOM_CONFIG = ['dec_4_1', 'dec_9_4'];

// Types that are fully supported.
const FULLY_IMPLEMENTED_ANSWER_MAP: AnswerObjectType = {
    bool: [false, true, null],
    tinyint: [-128, 127, null],
    smallint: [-32768, 32767, null],
    int: [-2147483648, 2147483647, null],
    utinyint: [0, 255, null],
    usmallint: [0, 65535, null],
    uint: [0, 4294967295, null],
    ubigint: [BigInt(0), BigInt('18446744073709551615'), null],
    bigint: [BigInt('-9223372036854775808'), BigInt('9223372036854775807'), null],

    // Note that we multiply by thousand (and add 999 for the max) because the value returned by DuckDB is in microseconds,
    // whereas the Date object is in milliseconds.
    time: [BigInt(0), BigInt(new Date('1970-01-01T23:59:59.999+00:00').valueOf()) * BigInt(1000) + BigInt(1000), null],
    // MONTH_DAY_NANO stores months, days and the low/high words of the nanoseconds.
    interval: [new Int32Array([0, 0, 0, 0]), new Int32Array([999, 999, -727380968, 232]), null],

    float: [-3.4028234663852886e38, 3.4028234663852886e38, null],
    double: [-1.7976931348623157e308, 1.7976931348623157e308, null],
    varchar: ['🦆🦆🦆🦆🦆🦆', 'goo\x00se', null],
    small_enum: ['DUCK_DUCK_ENUM', 'GOOSE', null],
    medium_enum: ['enum_0', 'enum_299', null],
    large_enum: ['enum_0', 'enum_69999', null],

    int_array: [[], [42, 999, null, null, -42], null],
    double_array: [[], [42.0, NaN, Infinity, -Infinity, null, -42.0], null],
    varchar_array: [[], ['🦆🦆🦆🦆🦆🦆', 'goose', null, ''], null],
    nested_int_array: [[], [[], [42, 999, null, null, -42], null, [], [42, 999, null, null, -42]], null],

    struct: ['{"a":null,"b":null}', '{"a":42,"b":"🦆🦆🦆🦆🦆🦆"}', null],
    struct_of_arrays: [
        '{"a":null,"b":null}',
        '{"a":[42,999,null,null,-42],"b":["🦆🦆🦆🦆🦆🦆","goose",null,""]}',
        null,
    ],
    array_of_structs: [[], ['{"a":null,"b":null}', '{"a":42,"b":"🦆🦆🦆🦆🦆🦆"}', null], null],

    // XXX sometimes throws
    // map: ['{}', '{"key1":"🦆🦆🦆🦆🦆🦆","key2":"goose"}', null],
    blob: [
        Uint8Array.from([
            116, 104, 105, 115, 105, 115, 97, 108, 111, 110, 103, 98, 108, 111, 98, 0, 119, 105, 116, 104, 110, 117,
            108, 108, 98, 121, 116, 101, 115,
        ]),
        Uint8Array.from([0, 0, 0, 97]),
        null,
    ],

    union: ['Frank', 5, null],
    empty_struct: ['{}', '{}', null],
    tuple: ['{"element1":null,"element2":null}', '{"element1":42,"element2":"🦆🦆🦆🦆🦆🦆"}', null],
};

// Replacements for the values we knowingly don't support from the test_all_types query
const REPLACE_COLUMNS = PARTIALLY_IMPLEMENTED_TYPES.concat(NOT_IMPLEMENTED_TYPES).concat(TYPES_REQUIRING_CUSTOM_CONFIG);

function unpack(v: any): any {
    if (v === null) return null;

    if (v instanceof Vector) {
        const ret = Array.from(v.toArray());
        for (let i = 0; i < ret.length; i++) {
            if (!v.isValid(i)) {
                ret[i] = null;
            }
        }
        return unpack(ret);
    } else if (v instanceof Array) {
        const ret: any = [];
        for (let i = 0; i < v.length; i++) {
            ret[i] = unpack(v[i]);
        }
        return ret;
    } else if (v instanceof Uint8Array) {
        return v;
    } else if (v.toJSON instanceof Function) {
        return JSON.stringify(v.toJSON());
    }

    return v;
}

function getValue(x: any): any {
    if (typeof x?.valueOf === 'function') {
        return x.valueOf();
    } else {
        return x;
    }
}

const ALL_TYPES_TEST: AllTypesTest[] = [
    {
        name: 'fully supported types',
        query: `SELECT * EXCLUDE(bignum, uhugeint, fixed_int_array, fixed_varchar_array, fixed_nested_int_array, fixed_nested_varchar_array, fixed_struct_array, struct_of_fixed_array, fixed_array_of_int_list, list_of_fixed_int_array) REPLACE('not_implemented' as map) FROM test_all_types()`,
        skip: REPLACE_COLUMNS,
        answerMap: FULLY_IMPLEMENTED_ANSWER_MAP,
        answerCount: REPLACE_COLUMNS.length + Object.keys(FULLY_IMPLEMENTED_ANSWER_MAP).length,
        queryConfig: null,
    },
    {
        name: 'partially supported types',
        query: `SELECT ${PARTIALLY_IMPLEMENTED_TYPES_SUBSTITUTIONS.join(', ')}
                FROM range(0, 3) tbl(i)`,
        skip: [],
        answerMap: PARTIALLY_IMPLEMENTED_ANSWER_MAP,
        answerCount: PARTIALLY_IMPLEMENTED_TYPES.length,
        queryConfig: null,
    },
    {
        name: 'types with custom config',
        query: `SELECT ${TYPES_REQUIRING_CUSTOM_CONFIG.join(',')} FROM test_all_types()`,
        skip: [],
        answerMap: {
            dec_4_1: [-999.9000000000001, 999.9000000000001, null],
            dec_9_4: [-99999.99990000001, 99999.99990000001, null],
        },
        answerCount: TYPES_REQUIRING_CUSTOM_CONFIG.length,
        queryConfig: {
            castDecimalToDouble: true,
        },
    },
];

export function testAllTypes(db: () => duckdb.DuckDBBindings): void {
    let conn: duckdb.DuckDBConnection | null;

    beforeEach(() => {
        db().flushFiles();
    });

    afterEach(() => {
        if (conn) {
            conn.close();
            conn = null;
        }
        db().flushFiles();
        db().dropFiles();
    });
    describe('Test All Types', () => {
        it('preserves months, days and nanoseconds across interval rows', () => {
            conn = db().connect();
            const result = conn.query(`
                SELECT INTERVAL 3 MONTH + INTERVAL 1 DAY + INTERVAL 5 SECOND AS duration
                UNION ALL SELECT INTERVAL 90 MINUTE
            `);
            const durations = result.getChildAt(0)!;
            expect(durations.get(0)).toEqual(new Int32Array([3, 1, 705032704, 1]));
            expect(durations.get(1)).toEqual(new Int32Array([0, 0, 1226108928, 1257]));
        });

        for (const test of ALL_TYPES_TEST) {
            it(test.name, () => {
                if (test.queryConfig) db().open({ query: test.queryConfig });

                conn = db().connect();

                const results = conn.query(test.query);
                expect(results.numCols).toEqual(test.answerCount);

                const skip = new Map();
                for (const s of test.skip) {
                    skip.set(s, true);
                }
                for (let i = 0; i < results.numCols; i++) {
                    const name = results.schema.fields[i].name;
                    if (name == 'bit') continue;
                    const col = results.getChildAt(i);
                    if (skip.get(name)) continue;
                    expect(col).not.toBeNull();
                    expect(col?.length).not.toEqual(0);

                    expect(unpack(getValue(col!.get(0))))
                        .withContext(name)
                        .toEqual(test.answerMap[name][0]); // Min
                    expect(unpack(getValue(col!.get(1))))
                        .withContext(name)
                        .toEqual(test.answerMap[name][1]); // Max
                    expect(col!.get(2)).withContext(name).toEqual(test.answerMap[name][2]); // Null
                }
            });
        }
    });
}

export function testAllTypesAsync(db: () => duckdb.AsyncDuckDB): void {
    let conn: duckdb.AsyncDuckDBConnection | null = null;

    beforeEach(async () => {
        await db().flushFiles();
    });
    afterEach(async () => {
        if (conn) {
            await conn.close();
            conn = null;
        }
        await db().flushFiles();
        await db().dropFiles();
    });

    describe('Test All Types Async', () => {
        for (const test of ALL_TYPES_TEST) {
            it(test.name, async () => {
                if (test.queryConfig) await db().open({ query: test.queryConfig });

                conn = await db().connect();
                const results = await conn.query(test.query);
                expect(results.numCols).toEqual(test.answerCount);

                const skip = new Map();
                for (const s of test.skip) {
                    skip.set(s, true);
                }
                for (let i = 0; i < results.numCols; i++) {
                    const name = results.schema.fields[i].name;
                    if (name == 'bit') continue;
                    const col = results.getChildAt(i);
                    if (skip.get(name)) continue;
                    expect(col).not.toBeNull();
                    expect(col?.length).not.toEqual(0);

                    expect(Object.keys(test.answerMap)).toContain(name);
                    expect(unpack(getValue(col!.get(0))))
                        .withContext(name + '|' + col?.toString() + '|[0]')
                        .toEqual(test.answerMap[name][0]); // Min
                    expect(unpack(getValue(col!.get(1))))
                        .withContext(name + '|' + col?.toString() + '|[1]')
                        .toEqual(test.answerMap[name][1]); // Max
                    expect(col!.get(2))
                        .withContext(name + '|' + col?.toString() + '|[2]')
                        .toEqual(test.answerMap[name][2]); // Null
                }
            });
        }
    });
}
