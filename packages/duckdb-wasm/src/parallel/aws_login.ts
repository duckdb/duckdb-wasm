import * as arrow from 'apache-arrow';
import { AsyncDuckDBConnection, AsyncPreparedStatement } from './async_connection';
import { TokenType } from '../bindings/tokens';

export interface AWSLoginCredentials {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    region: string;
}

export interface AWSLoginSecretStatus {
    sdkSecret: boolean;
    sdkSecretError?: string;
}

/** Why check, install or remove was refused; the caller can retry once the cause is gone */
export type AWSLoginBusy = 'query' | 'transaction';

export interface AWSLoginGuard {
    /** Reject unless s3_endpoint and s3_use_ssl have approved values */
    check(): Promise<void>;
    /** Create the sign-in secrets aws and aws_sdk; refresh replaces the ones installed earlier */
    install(credentials: AWSLoginCredentials, refresh?: boolean): Promise<AWSLoginSecretStatus>;
    /** Drop the sign-in secrets; rejects while one of them remains */
    remove(): Promise<void>;
    query<T extends { [key: string]: arrow.DataType } = any>(sql: string): Promise<arrow.Table<T>>;
    send<T extends { [key: string]: arrow.DataType } = any>(
        sql: string,
        allowStreamResult?: boolean,
    ): Promise<arrow.AsyncRecordBatchStreamReader<T>>;
    prepare<T extends { [key: string]: arrow.DataType } = any>(sql: string): Promise<AsyncPreparedStatement<T>>;
}

// Regular commercial-region S3 endpoints: https://docs.aws.amazon.com/general/latest/gr/s3.html
const REGIONS = [
    'af-south-1',
    'ap-east-1',
    'ap-east-2',
    'ap-northeast-1',
    'ap-northeast-2',
    'ap-northeast-3',
    'ap-south-1',
    'ap-south-2',
    'ap-southeast-1',
    'ap-southeast-2',
    'ap-southeast-3',
    'ap-southeast-4',
    'ap-southeast-5',
    'ap-southeast-6',
    'ap-southeast-7',
    'ca-central-1',
    'ca-west-1',
    'eu-central-1',
    'eu-central-2',
    'eu-north-1',
    'eu-south-1',
    'eu-south-2',
    'eu-west-1',
    'eu-west-2',
    'eu-west-3',
    'il-central-1',
    'me-central-1',
    'me-south-1',
    'mx-central-1',
    'sa-east-1',
    'us-east-1',
    'us-east-2',
    'us-west-1',
    'us-west-2',
];
const ENDPOINTS = new Set(['', 's3.amazonaws.com', ...REGIONS.map(region => `s3.${region}.amazonaws.com`)]);
const SETTINGS = ['s3_endpoint', 's3_use_ssl'];
const SETTERS = ['set', 'reset', 'pragma'];
const SCOPES = ['global', 'session', 'local'];
const SECRETS = "'aws', 'aws_sdk'";
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

interface Token {
    name: string;
    keyword: boolean;
}

const quote = (value: string) => "'" + value.replace(/'/g, "''") + "'";

function validCredentials(credentials: AWSLoginCredentials): boolean {
    const fields: (keyof AWSLoginCredentials)[] = ['accessKeyId', 'secretAccessKey', 'sessionToken', 'region'];
    return (
        !!credentials &&
        fields.every(field => typeof credentials[field] === 'string' && credentials[field] !== '') &&
        // Ownership is read from secret_string, where ';' separates the fields
        /^\w+$/.test(credentials.accessKeyId)
    );
}

function changesSettings(statement: Token[]): boolean {
    const word = (index: number) => statement[index]?.name ?? '';
    let at = 0;
    if (word(0) === 'explain') {
        // EXPLAIN ANALYZE runs the statement it explains
        at = statement.findIndex(token => token.keyword && SETTERS.includes(token.name));
        if (at < 0) return false;
    }
    if (!SETTERS.includes(word(at))) return false;
    at++;
    if (word(at) === 'variable') return false;
    if (SCOPES.includes(word(at))) at++;
    return SETTINGS.includes(word(at));
}

/**
 * Guard AWS sign-in credentials against an unapproved s3_endpoint or disabled TLS.
 *
 * The guard reads and locks the settings of `conn` only, and it checks only the SQL passed to its own
 * query, send and prepare. `queryBusy` tells it that a result of `conn` is still being read: its own
 * statements run on `conn` and would end that result.
 */
export function createAWSLoginGuard(
    conn: AsyncDuckDBConnection,
    queryBusy: () => boolean = () => false,
): AWSLoginGuard {
    // Secret name to the access key id it was installed with
    const managed = new Map<string, string>();
    let installing = false;
    let queue: Promise<unknown> = Promise.resolve();

    // check, install and remove each run several statements and must not interleave
    const serial = <R>(operation: () => Promise<R>): Promise<R> => {
        const result = queue.then(operation, operation);
        queue = result.catch(() => undefined);
        return result;
    };

    // conn.query() logs the SQL text, which can hold credentials here
    const run = async (sql: string): Promise<arrow.Table> => {
        const buffer = await conn.useUnsafe((db, id) => db.runQuery(id, sql));
        return new arrow.Table(arrow.RecordBatchReader.from(buffer) as arrow.RecordBatchFileReader);
    };

    const inTransaction = async (): Promise<boolean> => {
        try {
            // Autocommit gives each query a new id; an explicit transaction reuses its id
            const first = (await run('SELECT txid_current()::VARCHAR')).getChildAt(0)?.get(0);
            return first === (await run('SELECT txid_current()::VARCHAR')).getChildAt(0)?.get(0);
        } catch (e) {
            return true;
        }
    };

    const ready = async (): Promise<void> => {
        const refuse = (busy: AWSLoginBusy, message: string) => Object.assign(new Error(message), { busy });
        if (queryBusy()) throw refuse('query', 'Finish the active query before AWS sign-in or logout');
        if (await inTransaction()) {
            throw refuse('transaction', 'Commit or roll back the open transaction before AWS sign-in or logout');
        }
    };

    const validate = async (): Promise<string> => {
        const settings = await run(
            "SELECT current_setting('s3_endpoint') AS endpoint, current_setting('s3_use_ssl') AS ssl",
        );
        const endpoint = settings.getChild('endpoint')?.get(0) ?? '';
        if (!ENDPOINTS.has(endpoint)) {
            throw new Error(
                'AWS sign-in requires an approved s3_endpoint: use the AWS default or a standard ' +
                    'commercial-region S3 hostname',
            );
        }
        if (settings.getChild('ssl')?.get(0) !== true) throw new Error('AWS sign-in requires s3_use_ssl = true');
        return endpoint;
    };

    const secrets = async (): Promise<{ name: string; owned: boolean }[]> => {
        const found = await run(
            `SELECT name, persistent, secret_string FROM duckdb_secrets() WHERE name IN (${SECRETS})`,
        );
        const result = [];
        for (let row = 0; row < found.numRows; row++) {
            const name = String(found.getChild('name')?.get(row));
            const fields = String(found.getChild('secret_string')?.get(row)).split(';');
            const owned =
                found.getChild('persistent')?.get(row) === false &&
                managed.has(name) &&
                fields.includes('key_id=' + managed.get(name));
            result.push({ name, owned });
        }
        return result;
    };

    const locked = async (): Promise<boolean> => {
        if (installing) return true;
        if (managed.size === 0) return false;
        // A drop inside an open transaction can still be rolled back
        if ((await inTransaction()) || (await secrets()).some(secret => secret.owned)) return true;
        managed.clear();
        return false;
    };

    const statements = async (sql: string): Promise<Token[][]> => {
        const bytes = TEXT_ENCODER.encode(sql);
        const tokens = await conn.bindings.tokenize(sql);
        const result: Token[][] = [[]];
        tokens.offsets.forEach((offset, index) => {
            const type = tokens.types[index];
            if (type === TokenType.COMMENT) return;
            const end = index + 1 < tokens.offsets.length ? tokens.offsets[index + 1] : bytes.length;
            const raw = TEXT_DECODER.decode(bytes.subarray(offset, end)).trim();
            if (type === TokenType.OPERATOR && raw === ';') {
                result.push([]);
                return;
            }
            const mark = raw[0];
            const quoted = raw.length > 1 && raw.endsWith(mark) && (mark === '"' || mark === "'");
            const name = quoted ? raw.slice(1, -1).replace(mark === '"' ? /""/g : /''/g, mark) : raw;
            result[result.length - 1].push({ name: name.toLowerCase(), keyword: type === TokenType.KEYWORD });
        });
        return result.filter(statement => statement.length > 0);
    };

    const checkSQL = async (sql: string): Promise<void> => {
        if (managed.size === 0 && !installing) return;
        if ((await statements(sql)).some(changesSettings) && (await locked())) {
            throw new Error(
                's3_endpoint and s3_use_ssl are locked while AWS sign-in secrets remain installed; ' +
                    'remove the sign-in credentials first',
            );
        }
    };

    const install = async (credentials: AWSLoginCredentials, refresh: boolean): Promise<AWSLoginSecretStatus> => {
        await ready();
        if (refresh && !(await locked())) {
            throw new Error('AWS sign-in secrets were removed; start a new sign-in');
        }
        installing = true;
        try {
            const endpoint = await validate();
            for (const secret of await secrets()) {
                if (!secret.owned) {
                    throw new Error(`Secret ${secret.name} already exists; remove or rename it before AWS sign-in`);
                }
            }
            const values =
                `KEY_ID ${quote(credentials.accessKeyId)}, SECRET ${quote(credentials.secretAccessKey)}, ` +
                `SESSION_TOKEN ${quote(credentials.sessionToken)}, REGION ${quote(credentials.region)}`;
            const pinned = endpoint === '' ? '' : `, ENDPOINT ${quote(endpoint)}`;
            try {
                await run(`CREATE OR REPLACE TEMPORARY SECRET aws (TYPE s3, ${values}, USE_SSL true${pinned})`);
            } catch (e) {
                // The engine's message can quote the statement
                throw new Error('Could not install the AWS sign-in S3 secret');
            }
            managed.set('aws', credentials.accessKeyId);
            let status: AWSLoginSecretStatus;
            try {
                await run(`CREATE OR REPLACE TEMPORARY SECRET aws_sdk (TYPE aws, ${values})`);
                managed.set('aws_sdk', credentials.accessKeyId);
                status = { sdkSecret: true };
            } catch (e) {
                // A failed refresh must not leave the previous credentials installed
                if (managed.delete('aws_sdk')) await run('DROP TEMPORARY SECRET IF EXISTS aws_sdk');
                status = { sdkSecret: false, sdkSecretError: 'Could not install the aws_sdk secret' };
            }
            try {
                // A SET that passed the lock check before this installation began can run after the first validation
                await validate();
            } catch (e) {
                for (const name of managed.keys()) await run(`DROP TEMPORARY SECRET IF EXISTS ${name}`);
                managed.clear();
                throw e;
            }
            return status;
        } finally {
            installing = false;
        }
    };

    const remove = async (): Promise<void> => {
        await ready();
        for (const secret of await secrets()) {
            if (secret.owned) await run(`DROP TEMPORARY SECRET IF EXISTS ${secret.name}`);
        }
        if (await locked()) {
            throw new Error('AWS sign-in cleanup is incomplete; retry removing the sign-in credentials');
        }
    };

    return {
        check: () =>
            serial(async () => {
                await ready();
                await validate();
            }),
        install: (credentials, refresh = false) =>
            serial(async () => {
                if (!validCredentials(credentials)) throw new Error('Invalid AWS sign-in credentials');
                return install(credentials, refresh);
            }),
        remove: () => serial(remove),
        query: async sql => {
            await checkSQL(sql);
            return conn.query(sql);
        },
        send: async (sql, allowStreamResult = false) => {
            await checkSQL(sql);
            return conn.send(sql, allowStreamResult);
        },
        prepare: async sql => {
            // A prepared statement can run after a later sign-in, when it is no longer checked
            if ((await statements(sql)).some(changesSettings)) {
                throw new Error('A prepared statement cannot change s3_endpoint or s3_use_ssl');
            }
            return conn.prepare(sql);
        },
    };
}
