import { BROWSER_RUNTIME } from '../src/bindings/runtime_browser';
import { DuckDBDataProtocol, DuckDBFileInfo, FileFlags } from '../src/bindings/runtime';
import { DuckDBModule } from '../src/bindings/duckdb_module';
import { StatusCode } from '../src/status';

interface RecordedRequest {
    method: string;
    url: string;
    headers: Record<string, string>;
}

interface MockResponse {
    status: number;
    statusText?: string;
    body?: Uint8Array;
    headers?: Record<string, string>;
    throwError?: Error;
}

class SentinelFailError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SentinelFailError';
    }
}

class FakeXMLHttpRequest {
    public static handler: ((req: RecordedRequest) => MockResponse) | null = null;
    public static requests: RecordedRequest[] = [];

    public status = 0;
    public statusText = '';
    public responseType = '';
    public response: ArrayBuffer | null = null;
    public responseText = '';

    private method = '';
    private url = '';
    private reqHeaders: Record<string, string> = {};
    private respHeaders: Record<string, string> = {};

    open(method: string, url: string, _async?: boolean): void {
        this.method = method;
        this.url = url;
        this.reqHeaders = {};
        this.respHeaders = {};
    }

    setRequestHeader(name: string, value: string): void {
        this.reqHeaders[name.toLowerCase()] = value;
    }

    overrideMimeType(_mime: string): void {}

    getResponseHeader(name: string): string | null {
        const key = name.toLowerCase();
        return Object.prototype.hasOwnProperty.call(this.respHeaders, key) ? this.respHeaders[key] : null;
    }

    send(_body: any): void {
        const recorded: RecordedRequest = {
            method: this.method,
            url: this.url,
            headers: { ...this.reqHeaders },
        };
        FakeXMLHttpRequest.requests.push(recorded);
        if (!FakeXMLHttpRequest.handler) {
            throw new Error('FakeXMLHttpRequest.handler not configured');
        }
        const mock = FakeXMLHttpRequest.handler(recorded);
        if (mock.throwError) {
            throw mock.throwError;
        }
        this.status = mock.status;
        this.statusText = mock.statusText ?? '';
        this.respHeaders = {};
        if (mock.headers) {
            for (const [k, v] of Object.entries(mock.headers)) {
                this.respHeaders[k.toLowerCase()] = v;
            }
        }
        const bytes = mock.body ?? new Uint8Array(0);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        this.response = copy.buffer;
        let text = '';
        for (let i = 0; i < copy.byteLength; i++) {
            text += String.fromCharCode(copy[i]);
        }
        this.responseText = text;
    }
}

const SENTINEL = 0xaa;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makePattern(length: number): Uint8Array {
    const data = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        data[i] = (i * 37 + 13) & 0xff;
    }
    return data;
}

function createFakeModule(fileInfo: DuckDBFileInfo) {
    const buffer = new ArrayBuffer(65536);
    const heapU8 = new Uint8Array(buffer);
    const heapF64 = new Float64Array(buffer);
    let nextAlloc = 1024;
    let stackPtr = 512;
    let lastFailMessage: string | null = null;
    const allocatedStrings: { ptr: number; len: number }[] = [];

    const mod = {
        HEAPU8: heapU8,
        HEAPF64: heapF64,
        _malloc(size: number): number {
            const aligned = (nextAlloc + 7) & ~7;
            nextAlloc = aligned + Math.max(size, 8);
            return aligned;
        },
        stackSave(): number {
            return stackPtr;
        },
        stackAlloc(size: number): number {
            const aligned = (stackPtr + 7) & ~7;
            stackPtr = aligned + size;
            return aligned;
        },
        stackRestore(sp: number): void {
            stackPtr = sp;
        },
        ccall(funcName: string, _returnType: any, _argTypes: any[], args: any[]): any {
            if (funcName === 'duckdb_web_fs_get_file_info_by_id') {
                const respPtr = args[0] as number;
                const reqEpoch = args[2] as number;
                if (reqEpoch === fileInfo.cacheEpoch) {
                    heapF64[(respPtr >>> 3) + 0] = StatusCode.SUCCESS;
                    heapF64[(respPtr >>> 3) + 1] = 0;
                    heapF64[(respPtr >>> 3) + 2] = 0;
                    return;
                }
                const payload = encoder.encode(JSON.stringify(fileInfo));
                const dataPtr = mod._malloc(payload.byteLength);
                heapU8.set(payload, dataPtr);
                allocatedStrings.push({ ptr: dataPtr, len: payload.byteLength });
                heapF64[(respPtr >>> 3) + 0] = StatusCode.SUCCESS;
                heapF64[(respPtr >>> 3) + 1] = dataPtr;
                heapF64[(respPtr >>> 3) + 2] = payload.byteLength;
                return;
            }
            if (funcName === 'duckdb_web_clear_response') {
                return;
            }
            if (funcName === 'duckdb_web_fail_with') {
                lastFailMessage = String(args[0]);
                throw new SentinelFailError(lastFailMessage);
            }
            throw new Error(`Unexpected ccall: ${funcName}`);
        },
    };

    const allocReadBuf = (size: number): number => {
        const ptr = mod._malloc(size);
        heapU8.fill(SENTINEL, ptr, ptr + size);
        return ptr;
    };

    const readBufBytes = (ptr: number, size: number): Uint8Array => heapU8.slice(ptr, ptr + size);
    const expectBufUntouched = (ptr: number, size: number): void => {
        const actual = heapU8.subarray(ptr, ptr + size);
        for (let i = 0; i < actual.byteLength; i++) {
            if (actual[i] !== SENTINEL) {
                fail(`Expected target buffer byte ${i} to remain 0xaa, got 0x${actual[i].toString(16)}`);
                return;
            }
        }
    };

    const readStringAt = (ptr: number, len: number): string => decoder.decode(heapU8.subarray(ptr, ptr + len));

    return {
        mod: mod as unknown as DuckDBModule,
        allocReadBuf,
        readBufBytes,
        expectBufUntouched,
        readStringAt,
        getLastFailMessage: () => lastFailMessage,
        resetFailMessage: () => {
            lastFailMessage = null;
        },
    };
}

function makeHttpFileInfo(overrides: Partial<DuckDBFileInfo> = {}): DuckDBFileInfo {
    return {
        cacheEpoch: 1,
        fileId: 7,
        fileName: 'test.db',
        dataProtocol: DuckDBDataProtocol.HTTP,
        dataUrl: 'http://example.local/test.db',
        reliableHeadRequests: true,
        allowFullHttpReads: false,
        forceFullHttpReads: false,
        ...overrides,
    };
}

export function testBrowserRuntimeRange(): void {
    describe('BROWSER_RUNTIME HTTP/S3 range read validation', () => {
        const fullData = makePattern(100);
        let origXHR: typeof XMLHttpRequest;

        beforeEach(() => {
            origXHR = globalThis.XMLHttpRequest;
            globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
            FakeXMLHttpRequest.requests = [];
            FakeXMLHttpRequest.handler = null;
            BROWSER_RUNTIME._fileInfoCache.clear();
        });

        afterEach(() => {
            globalThis.XMLHttpRequest = origXHR;
            FakeXMLHttpRequest.handler = null;
            FakeXMLHttpRequest.requests = [];
            BROWSER_RUNTIME._fileInfoCache.clear();
        });

        it('reads a normal valid 206 response with matching Content-Range', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(20);
            FakeXMLHttpRequest.handler = () => ({
                status: 206,
                body: fullData.subarray(10, 30),
                headers: { 'Content-Range': 'bytes 10-29/100', 'Content-Length': '20' },
            });

            const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 10);
            expect(n).toBe(20);
            expect(harness.readBufBytes(buf, 20)).toEqual(fullData.subarray(10, 30));
            expect(FakeXMLHttpRequest.requests.length).toBe(1);
            expect(FakeXMLHttpRequest.requests[0].headers['range']).toBe('bytes=10-29');
            expect(FakeXMLHttpRequest.requests[0].headers['cache-control']).toBeUndefined();
        });

        it('reads a normal valid 206 response with CORS-hidden Content-Range', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(20);
            FakeXMLHttpRequest.handler = () => ({
                status: 206,
                body: fullData.subarray(10, 30),
                headers: { 'Content-Length': '20' },
            });

            const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 10);
            expect(n).toBe(20);
            expect(harness.readBufBytes(buf, 20)).toEqual(fullData.subarray(10, 30));
            expect(FakeXMLHttpRequest.requests.length).toBe(1);
            expect(FakeXMLHttpRequest.requests[0].headers['cache-control']).toBeUndefined();
        });

        it('reads a normal valid 206 response with unknown total size (bytes start-end/*)', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(10);
            FakeXMLHttpRequest.handler = () => ({
                status: 206,
                body: fullData.subarray(10, 20),
                headers: { 'Content-Range': 'bytes 10-19/*' },
            });

            const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 10, 10);
            expect(n).toBe(10);
            expect(harness.readBufBytes(buf, 10)).toEqual(fullData.subarray(10, 20));
            expect(FakeXMLHttpRequest.requests.length).toBe(1);
        });

        it('clamps legitimate EOF reads using fileSize cached by openFile (with and without Content-Range)', () => {
            for (const exposeContentRange of [true, false]) {
                FakeXMLHttpRequest.requests = [];
                BROWSER_RUNTIME._fileInfoCache.clear();
                const harness = createFakeModule(makeHttpFileInfo());
                const buf = harness.allocReadBuf(50);

                FakeXMLHttpRequest.handler = req => {
                    if (req.method === 'HEAD') {
                        return {
                            status: 206,
                            headers: { 'Content-Length': '100', 'Accept-Ranges': 'bytes' },
                        };
                    }
                    const headers: Record<string, string> = { 'Content-Length': '20' };
                    if (exposeContentRange) {
                        headers['Content-Range'] = 'bytes 80-99/100';
                    }
                    return {
                        status: 206,
                        body: fullData.subarray(80, 100),
                        headers,
                    };
                };

                BROWSER_RUNTIME.openFile(harness.mod, 7, FileFlags.FILE_FLAGS_READ);
                const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 50, 80);
                expect(n).toBe(20);
                expect(harness.readBufBytes(buf, 20)).toEqual(fullData.subarray(80, 100));
                expect(FakeXMLHttpRequest.requests.length).toBe(2);
                expect(FakeXMLHttpRequest.requests[1].headers['range']).toBe('bytes=80-99');
            }
        });

        it('allows legitimate EOF-clamped 206 without cached fileSize using Content-Range total', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(50);
            FakeXMLHttpRequest.handler = () => ({
                status: 206,
                body: fullData.subarray(80, 100),
                headers: { 'Content-Range': 'bytes 80-99/100', 'Content-Length': '20' },
            });

            const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 50, 80);
            expect(n).toBe(20);
            expect(harness.readBufBytes(buf, 20)).toEqual(fullData.subarray(80, 100));
            expect(FakeXMLHttpRequest.requests.length).toBe(1);
        });

        it('returns 0 without issuing an XHR when reading at or past known EOF', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(50);
            FakeXMLHttpRequest.handler = req => {
                expect(req.method).toBe('HEAD');
                return { status: 206, headers: { 'Content-Length': '100', 'Accept-Ranges': 'bytes' } };
            };

            BROWSER_RUNTIME.openFile(harness.mod, 7, FileFlags.FILE_FLAGS_READ);
            FakeXMLHttpRequest.requests = [];
            const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 50, 100);
            expect(n).toBe(0);
            harness.expectBufUntouched(buf, 50);
            expect(FakeXMLHttpRequest.requests.length).toBe(0);
        });

        it('recovers from an empty 206 with valid Content-Range on a single Cache-Control: no-cache retry', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(20);
            FakeXMLHttpRequest.handler = req => {
                if (req.headers['cache-control'] === 'no-cache') {
                    return {
                        status: 206,
                        body: fullData.subarray(20, 40),
                        headers: { 'Content-Range': 'bytes 20-39/100', 'Content-Length': '20' },
                    };
                }
                return {
                    status: 206,
                    body: new Uint8Array(0),
                    headers: { 'Content-Range': 'bytes 20-39/100', 'Content-Length': '0' },
                };
            };

            const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 20);
            expect(n).toBe(20);
            expect(harness.readBufBytes(buf, 20)).toEqual(fullData.subarray(20, 40));
            expect(FakeXMLHttpRequest.requests.length).toBe(2);
            expect(FakeXMLHttpRequest.requests[0].headers['cache-control']).toBeUndefined();
            expect(FakeXMLHttpRequest.requests[1].headers['cache-control']).toBe('no-cache');
        });

        it('recovers from an empty 206 with CORS-hidden Content-Range on a single retry', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(20);
            FakeXMLHttpRequest.handler = req => {
                if (req.headers['cache-control'] === 'no-cache') {
                    return {
                        status: 206,
                        body: fullData.subarray(20, 40),
                        headers: { 'Content-Length': '20' },
                    };
                }
                return {
                    status: 206,
                    body: new Uint8Array(0),
                    headers: { 'Content-Length': '0' },
                };
            };

            const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 20);
            expect(n).toBe(20);
            expect(harness.readBufBytes(buf, 20)).toEqual(fullData.subarray(20, 40));
            expect(FakeXMLHttpRequest.requests.length).toBe(2);
            expect(FakeXMLHttpRequest.requests[1].headers['cache-control']).toBe('no-cache');
        });

        it('recovers from short non-empty 206 responses (body shorter than Content-Range and short Content-Range)', () => {
            for (const shortKind of ['short-body', 'short-range'] as const) {
                FakeXMLHttpRequest.requests = [];
                BROWSER_RUNTIME._fileInfoCache.clear();
                const harness = createFakeModule(makeHttpFileInfo());
                const buf = harness.allocReadBuf(20);
                FakeXMLHttpRequest.handler = req => {
                    if (req.headers['cache-control'] === 'no-cache') {
                        return {
                            status: 206,
                            body: fullData.subarray(20, 40),
                            headers: { 'Content-Range': 'bytes 20-39/100', 'Content-Length': '20' },
                        };
                    }
                    return {
                        status: 206,
                        body: fullData.subarray(20, 28),
                        headers: {
                            'Content-Range': shortKind === 'short-body' ? 'bytes 20-39/100' : 'bytes 20-27/100',
                            'Content-Length': '8',
                        },
                    };
                };

                const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 20);
                expect(n).toBe(20);
                expect(harness.readBufBytes(buf, 20)).toEqual(fullData.subarray(20, 40));
                expect(FakeXMLHttpRequest.requests.length).toBe(2);
            }
        });

        it('fails safely after exactly 2 attempts on persistent empty or short 206 without modifying HEAPU8', () => {
            for (const bodySize of [0, 8]) {
                FakeXMLHttpRequest.requests = [];
                BROWSER_RUNTIME._fileInfoCache.clear();
                const harness = createFakeModule(makeHttpFileInfo());
                const buf = harness.allocReadBuf(20);
                FakeXMLHttpRequest.handler = () => ({
                    status: 206,
                    body: fullData.subarray(20, 20 + bodySize),
                    headers: { 'Content-Range': 'bytes 20-39/100', 'Content-Length': String(bodySize) },
                });

                expect(() => BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 20)).toThrowError(SentinelFailError);
                expect(FakeXMLHttpRequest.requests.length).toBe(2);
                expect(harness.getLastFailMessage()).toMatch(/206|incomplete|length|bytes/i);
                harness.expectBufUntouched(buf, 20);
            }
        });

        it('rejects wrong Content-Range offset, recovers on retry, and fails safely when persistent', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(20);
            FakeXMLHttpRequest.handler = req => {
                if (req.headers['cache-control'] === 'no-cache') {
                    return {
                        status: 206,
                        body: fullData.subarray(40, 60),
                        headers: { 'Content-Range': 'bytes 40-59/100', 'Content-Length': '20' },
                    };
                }
                return {
                    status: 206,
                    body: fullData.subarray(0, 20),
                    headers: { 'Content-Range': 'bytes 0-19/100', 'Content-Length': '20' },
                };
            };

            const n = BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 40);
            expect(n).toBe(20);
            expect(harness.readBufBytes(buf, 20)).toEqual(fullData.subarray(40, 60));
            expect(FakeXMLHttpRequest.requests.length).toBe(2);

            FakeXMLHttpRequest.requests = [];
            BROWSER_RUNTIME._fileInfoCache.clear();
            const harness2 = createFakeModule(makeHttpFileInfo());
            const buf2 = harness2.allocReadBuf(20);
            FakeXMLHttpRequest.handler = () => ({
                status: 206,
                body: fullData.subarray(0, 20),
                headers: { 'Content-Range': 'bytes 0-19/100', 'Content-Length': '20' },
            });
            expect(() => BROWSER_RUNTIME.readFile(harness2.mod, 7, buf2, 20, 40)).toThrowError(SentinelFailError);
            expect(FakeXMLHttpRequest.requests.length).toBe(2);
            harness2.expectBufUntouched(buf2, 20);
            expect(harness2.getLastFailMessage()).toMatch(/Content-Range/i);
        });

        it('rejects malformed Content-Range headers without modifying HEAPU8', () => {
            for (const badHeader of ['bytes */100', 'bytes 50-40/100', 'items 10-29/100']) {
                FakeXMLHttpRequest.requests = [];
                BROWSER_RUNTIME._fileInfoCache.clear();
                const harness = createFakeModule(makeHttpFileInfo());
                const buf = harness.allocReadBuf(20);
                FakeXMLHttpRequest.handler = () => ({
                    status: 206,
                    body: fullData.subarray(10, 30),
                    headers: { 'Content-Range': badHeader, 'Content-Length': '20' },
                });

                expect(() => BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 10)).toThrowError(SentinelFailError);
                expect(FakeXMLHttpRequest.requests.length).toBe(2);
                harness.expectBufUntouched(buf, 20);
                expect(harness.getLastFailMessage()).toMatch(/Content-Range/i);
            }
        });

        it('reports both initial incomplete 206 and strict CORS retry failure without modifying HEAPU8', () => {
            const harness = createFakeModule(makeHttpFileInfo());
            const buf = harness.allocReadBuf(20);
            FakeXMLHttpRequest.handler = req => {
                if (req.headers['cache-control'] === 'no-cache') {
                    return { status: 0, throwError: new Error('NetworkError: CORS rejected Cache-Control') };
                }
                return { status: 206, body: new Uint8Array(0), headers: { 'Content-Length': '0' } };
            };

            expect(() => BROWSER_RUNTIME.readFile(harness.mod, 7, buf, 20, 10)).toThrowError(SentinelFailError);
            expect(FakeXMLHttpRequest.requests.length).toBe(2);
            harness.expectBufUntouched(buf, 20);
            const msg = harness.getLastFailMessage() ?? '';
            expect(msg).toMatch(/retry/i);
            expect(msg).toMatch(/CORS|NetworkError/i);
        });

        it('handles HTTP 200 fallback safely for valid full reads and rejects truncated/empty 200', () => {
            // Valid 200 at location 0 exact length
            const h1 = createFakeModule(makeHttpFileInfo());
            const b1 = h1.allocReadBuf(100);
            FakeXMLHttpRequest.handler = () => ({ status: 200, body: fullData });
            expect(BROWSER_RUNTIME.readFile(h1.mod, 7, b1, 100, 0)).toBe(100);
            expect(h1.readBufBytes(b1, 100)).toEqual(fullData);
            expect(FakeXMLHttpRequest.requests.length).toBe(1);

            // Valid 200 at location > 0
            FakeXMLHttpRequest.requests = [];
            BROWSER_RUNTIME._fileInfoCache.clear();
            const h2 = createFakeModule(makeHttpFileInfo());
            const b2 = h2.allocReadBuf(20);
            FakeXMLHttpRequest.handler = () => ({ status: 200, body: fullData });
            expect(BROWSER_RUNTIME.readFile(h2.mod, 7, b2, 20, 30)).toBe(20);
            expect(h2.readBufBytes(b2, 20)).toEqual(fullData.subarray(30, 50));
            expect(FakeXMLHttpRequest.requests.length).toBe(1);

            // Truncated 200 recovers on retry
            FakeXMLHttpRequest.requests = [];
            BROWSER_RUNTIME._fileInfoCache.clear();
            const h3 = createFakeModule(makeHttpFileInfo());
            const b3 = h3.allocReadBuf(20);
            FakeXMLHttpRequest.handler = req =>
                req.headers['cache-control'] === 'no-cache'
                    ? { status: 200, body: fullData }
                    : { status: 200, body: fullData.subarray(0, 10), headers: { 'Content-Length': '100' } };
            expect(BROWSER_RUNTIME.readFile(h3.mod, 7, b3, 20, 30)).toBe(20);
            expect(h3.readBufBytes(b3, 20)).toEqual(fullData.subarray(30, 50));
            expect(FakeXMLHttpRequest.requests.length).toBe(2);

            // Persistent truncated 200 (shorter than location) fails via failWith instead of RangeError
            FakeXMLHttpRequest.requests = [];
            BROWSER_RUNTIME._fileInfoCache.clear();
            const h4 = createFakeModule(makeHttpFileInfo());
            const b4 = h4.allocReadBuf(20);
            FakeXMLHttpRequest.handler = () => ({ status: 200, body: fullData.subarray(0, 10) });
            expect(() => BROWSER_RUNTIME.readFile(h4.mod, 7, b4, 20, 30)).toThrowError(SentinelFailError);
            expect(FakeXMLHttpRequest.requests.length).toBe(2);
            h4.expectBufUntouched(b4, 20);
        });

        it('preserves S3 SigV4 headers across retry and does not retry non-200/206 statuses', () => {
            const s3Info = makeHttpFileInfo({
                dataProtocol: DuckDBDataProtocol.S3,
                dataUrl: 's3://test-bucket/test.db',
                s3Config: {
                    region: 'eu-west-1',
                    endpoint: 'http://127.0.0.1:4923',
                    accessKeyId: 'S3RVER',
                    secretAccessKey: 'S3RVER',
                },
            });
            const h1 = createFakeModule(s3Info);
            const b1 = h1.allocReadBuf(20);
            FakeXMLHttpRequest.handler = req =>
                req.headers['cache-control'] === 'no-cache'
                    ? {
                          status: 206,
                          body: fullData.subarray(10, 30),
                          headers: { 'Content-Range': 'bytes 10-29/100', 'Content-Length': '20' },
                      }
                    : {
                          status: 206,
                          body: new Uint8Array(0),
                          headers: { 'Content-Range': 'bytes 10-29/100', 'Content-Length': '0' },
                      };

            expect(BROWSER_RUNTIME.readFile(h1.mod, 7, b1, 20, 10)).toBe(20);
            expect(FakeXMLHttpRequest.requests.length).toBe(2);
            expect(FakeXMLHttpRequest.requests[0].headers['authorization']).toMatch(/^AWS4-HMAC-SHA256 /);
            expect(FakeXMLHttpRequest.requests[0].headers['cache-control']).toBeUndefined();
            expect(FakeXMLHttpRequest.requests[1].headers['authorization']).toMatch(/^AWS4-HMAC-SHA256 /);
            expect(FakeXMLHttpRequest.requests[1].headers['cache-control']).toBe('no-cache');

            for (const status of [404, 416, 500]) {
                FakeXMLHttpRequest.requests = [];
                BROWSER_RUNTIME._fileInfoCache.clear();
                const h2 = createFakeModule(makeHttpFileInfo());
                const b2 = h2.allocReadBuf(20);
                FakeXMLHttpRequest.handler = () => ({ status, statusText: 'Err', body: new Uint8Array(0) });
                expect(() => BROWSER_RUNTIME.readFile(h2.mod, 7, b2, 20, 10)).toThrowError(SentinelFailError);
                expect(FakeXMLHttpRequest.requests.length).toBe(1);
                h2.expectBufUntouched(b2, 20);
            }
        });
    });
}
