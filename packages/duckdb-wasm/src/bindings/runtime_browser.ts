import { StatusCode } from '../status';
import { LogEvent, LogLevel, LogOrigin, LogTopic, Logger } from '../log';
import { OPFSScratch, OPFS_PREFIX, OPFSAccessMode } from './opfs_scratch';
import { JsBufferFile, JsBufferFileSystem } from './js_buffer_file';
import { WorkerResponseType } from '../parallel/worker_request';
import { addS3Headers, getHTTPUrl } from '../utils';

import {
    callSRet,
    dropResponseBuffers,
    DuckDBDataProtocol,
    DuckDBFileInfo,
    DuckDBGlobalFileInfo,
    DuckDBRuntime,
    failWith,
    FileFlags,
    readString,
    PreparedDBFileHandle,
} from './runtime';
import { DuckDBModule } from './duckdb_module';
import * as udf from './udf_runtime';

/** Send a synchronous XHR and return its binary body.
 *
 * Browsers do not allow responseType=arraybuffer on a synchronous request from the document main thread.
 * The blocking bindings still need synchronous file access there, so preserve bytes through a single-byte
 * response encoding in that environment.
 */
function sendBinaryXHR(xhr: XMLHttpRequest): Uint8Array {
    const onDocumentMainThread = typeof document !== 'undefined';
    if (onDocumentMainThread) {
        xhr.overrideMimeType('text/plain; charset=x-user-defined');
    } else {
        xhr.responseType = 'arraybuffer';
    }
    xhr.send(null);
    if (!onDocumentMainThread) {
        return new Uint8Array(xhr.response);
    }
    const text = xhr.responseText;
    const result = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
        result[i] = text.charCodeAt(i) & 0xff;
    }
    return result;
}

interface ParsedContentRange {
    start: number;
    end: number;
    total: number | null;
}

function getResponseHeaderSafe(xhr: XMLHttpRequest, name: string): string | null {
    try {
        return xhr.getResponseHeader(name);
    } catch (_e: any) {
        return null;
    }
}

function parseContentRange(raw: string | null): ParsedContentRange | null | 'invalid' {
    if (raw === null) {
        return null;
    }
    const trimmed = raw.trim();
    if (trimmed === '') {
        return null;
    }
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(trimmed);
    if (!match) {
        return 'invalid';
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = match[3] === '*' ? null : Number(match[3]);
    if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        end < start ||
        (total !== null && (!Number.isSafeInteger(total) || total <= end))
    ) {
        return 'invalid';
    }
    return { start, end, total };
}

function validateRangeResponse(
    status: number,
    response: Uint8Array,
    rawContentRange: string | null,
    rawContentLength: string | null,
    location: number,
    expectedBytes: number,
    knownSize: number | undefined,
): { ok: true; data: Uint8Array; fullResponseFallback: boolean } | { ok: false; reason: string } {
    if (status === 206) {
        const cr = parseContentRange(rawContentRange);
        if (cr === 'invalid') {
            return { ok: false, reason: `invalid Content-Range "${rawContentRange}"` };
        }
        if (cr !== null) {
            if (cr.start !== location) {
                return {
                    ok: false,
                    reason: `Content-Range start ${cr.start} does not match requested offset ${location} ("${rawContentRange}")`,
                };
            }
            const rangeLength = cr.end - cr.start + 1;
            if (response.byteLength !== rangeLength) {
                return {
                    ok: false,
                    reason: `HTTP 206 body length ${response.byteLength} does not match Content-Range length ${rangeLength} ("${rawContentRange}")`,
                };
            }
            const minExpected =
                knownSize !== undefined
                    ? expectedBytes
                    : cr.total !== null
                      ? Math.min(expectedBytes, cr.total - location)
                      : expectedBytes;
            if (rangeLength < minExpected) {
                return {
                    ok: false,
                    reason: `HTTP 206 returned ${rangeLength} bytes, expected at least ${minExpected} ("${rawContentRange}")`,
                };
            }
            return {
                ok: true,
                data: response.subarray(0, Math.min(response.byteLength, minExpected)),
                fullResponseFallback: false,
            };
        }
        // Content-Range omitted or hidden by CORS: require full expectedBytes body.
        if (response.byteLength < expectedBytes) {
            return {
                ok: false,
                reason: `HTTP 206 returned ${response.byteLength} bytes, expected ${expectedBytes} (Content-Range unavailable)`,
            };
        }
        return {
            ok: true,
            data: response.subarray(0, expectedBytes),
            fullResponseFallback: false,
        };
    }

    // status === 200
    if (location === 0 && response.byteLength === expectedBytes) {
        return { ok: true, data: response, fullResponseFallback: false };
    }
    if (knownSize !== undefined) {
        const requiredEnd = location + expectedBytes;
        if (response.byteLength < requiredEnd) {
            return {
                ok: false,
                reason: `HTTP 200 fallback body length ${response.byteLength} is shorter than required end offset ${requiredEnd}`,
            };
        }
        return {
            ok: true,
            data: response.subarray(location, requiredEnd),
            fullResponseFallback: true,
        };
    }
    if (response.byteLength <= location) {
        return {
            ok: false,
            reason: `HTTP 200 fallback body length ${response.byteLength} does not cover offset ${location}`,
        };
    }
    if (
        rawContentLength !== null &&
        /^\d+$/.test(rawContentLength.trim()) &&
        response.byteLength < Number(rawContentLength)
    ) {
        return {
            ok: false,
            reason: `HTTP 200 fallback body length ${response.byteLength} is shorter than Content-Length ${rawContentLength}`,
        };
    }
    const available = Math.min(response.byteLength - location, expectedBytes);
    return {
        ok: true,
        data: response.subarray(location, location + available),
        fullResponseFallback: true,
    };
}

export const BROWSER_RUNTIME: DuckDBRuntime & {
    _files: Map<string, any>;
    _fileInfoCache: Map<number, DuckDBFileInfo>;
    _globalFileInfo: DuckDBGlobalFileInfo | null;
    _preparedHandles: Record<string, FileSystemSyncAccessHandle>;
    _opfsScratch: OPFSScratch | null;
    _opfsScratchMount: Promise<OPFSScratch> | null;
    _logger: Logger | null;
    /** OPFS files prepared ahead of queries, held open until dropped */
    _opfsPinned: Set<string>;
    /** DuckDB's open handles per OPFS file, files it does not hold are released after a checkpoint */
    _opfsOpen: Map<string, number>;
    /** js_buffer:// files, DuckDB's temporary directory among them */
    _jsBuffers: JsBufferFileSystem;
    jsBuffer(path: string): JsBufferFile;
    /** Log a file operation at debug level */
    debug(event: string, ...args: any[]): void;
    _opfsCheckpoint: Promise<void> | null;

    getFileInfo(mod: DuckDBModule, fileId: number): DuckDBFileInfo | null;
    getGlobalFileInfo(mod: DuckDBModule): DuckDBGlobalFileInfo | null;
    assignOPFSRoot(): Promise<void>;
    checkpointFiles(): Promise<void>;
} = {
    _files: new Map<string, any>(),
    _fileInfoCache: new Map<number, DuckDBFileInfo>(),
    _udfFunctions: new Map(),
    _globalFileInfo: null,
    _preparedHandles: {} as any,
    _opfsScratch: null,
    _opfsScratchMount: null,
    _logger: null,
    _opfsPinned: new Set<string>(),
    _opfsOpen: new Map<string, number>(),
    _jsBuffers: new JsBufferFileSystem(),
    setLogger(logger: Logger): void {
        BROWSER_RUNTIME._logger = logger;
    },
    /** The buffer of an open js_buffer:// file */
    jsBuffer(path: string): JsBufferFile {
        const buffer = BROWSER_RUNTIME._jsBuffers.get(path);
        if (!buffer) {
            throw new Error(`No js_buffer file with name: ${path}`);
        }
        return buffer;
    },
    debug(event: string, ...args: any[]): void {
        BROWSER_RUNTIME._logger?.log({
            timestamp: new Date(),
            level: LogLevel.DEBUG,
            origin: LogOrigin.BINDINGS,
            topic: LogTopic.FILESYSTEM,
            event: LogEvent.RUN,
            value: `${event} ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`,
        });
    },
    _opfsCheckpoint: null,

    getFileInfo(mod: DuckDBModule, fileId: number): DuckDBFileInfo | null {
        try {
            const cached = BROWSER_RUNTIME._fileInfoCache.get(fileId);
            const [s, d, n] = callSRet(
                mod,
                'duckdb_web_fs_get_file_info_by_id',
                ['number', 'number'],
                [fileId, cached?.cacheEpoch || 0],
            );
            if (s !== StatusCode.SUCCESS) {
                return null;
            } else if (n === 0) {
                // Epoch is up to date
                return cached!;
            }
            const infoStr = readString(mod, d, n);
            dropResponseBuffers(mod);
            try {
                const info = JSON.parse(infoStr);
                if (info == null) {
                    return null;
                }
                const file = { ...info, blob: null } as DuckDBFileInfo;
                BROWSER_RUNTIME._fileInfoCache.set(fileId, file);
                if (!BROWSER_RUNTIME._files.has(file.fileName) && BROWSER_RUNTIME._preparedHandles[file.fileName]) {
                    BROWSER_RUNTIME._files.set(file.fileName, BROWSER_RUNTIME._preparedHandles[file.fileName]);
                    delete BROWSER_RUNTIME._preparedHandles[file.fileName];
                }
                return file;
            } catch (error) {
                console.warn(error);
                return null;
            }
        } catch (e: any) {
            console.log(e);
            return null;
        }
    },

    getGlobalFileInfo(mod: DuckDBModule): DuckDBGlobalFileInfo | null {
        try {
            const [s, d, n] = callSRet(
                mod,
                'duckdb_web_get_global_file_info',
                ['number'],
                [BROWSER_RUNTIME._globalFileInfo?.cacheEpoch || 0],
            );
            if (s !== StatusCode.SUCCESS) {
                return null;
            } else if (n === 0) {
                // Epoch is up to date
                return BROWSER_RUNTIME._globalFileInfo!;
            }
            const infoStr = readString(mod, d, n);
            dropResponseBuffers(mod);
            const info = JSON.parse(infoStr);
            if (info == null) {
                return null;
            }
            BROWSER_RUNTIME._globalFileInfo = { ...info, blob: null } as DuckDBGlobalFileInfo;

            return BROWSER_RUNTIME._globalFileInfo;
        } catch (e: any) {
            console.log(e);
            return null;
        }
    },
    async assignOPFSRoot(): Promise<void> {
        if (!BROWSER_RUNTIME._opfsScratch) {
            // Mounted once per instance, the mount is shared by concurrent callers
            if (!BROWSER_RUNTIME._opfsScratchMount) {
                BROWSER_RUNTIME._opfsScratchMount = OPFSScratch.mount({
                    poolSize: 64,
                    debug: (event, ...args) => BROWSER_RUNTIME.debug(event, ...args),
                });
            }
            BROWSER_RUNTIME._opfsScratch = await BROWSER_RUNTIME._opfsScratchMount;
        }
    },
    /** Mount OPFS where the browser has it, DuckDB's home directory lives there */
    async mountOPFS(): Promise<void> {
        if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
            return;
        }
        if (!BROWSER_RUNTIME._opfsScratch) {
            try {
                await navigator.storage.getDirectory();
            } catch (e: any) {
                // The browser can refuse OPFS although it has the API (Firefox private browsing, storage access
                // denied): the database opens without it, opfs:// paths fail when used. A mount that fails
                // once OPFS is granted still fails the open
                console.warn(`OPFS is not available, DuckDB opens without it: ${e?.message ?? e}`);
                return;
            }
        }
        await BROWSER_RUNTIME.assignOPFSRoot();
    },
    /** Move files created during queries to their real paths, refill the scratch pool. Called between queries. */
    async checkpointFiles(): Promise<void> {
        const scratch = BROWSER_RUNTIME._opfsScratch;
        if (!scratch) return;
        // A checkpoint in flight is awaited, never overlapped
        if (BROWSER_RUNTIME._opfsCheckpoint) {
            await BROWSER_RUNTIME._opfsCheckpoint;
        }
        let releasable = false;
        for (const path of scratch.handles.keys()) {
            if (!BROWSER_RUNTIME._opfsPinned.has(path) && !(BROWSER_RUNTIME._opfsOpen.get(path) ?? 0)) {
                releasable = true;
                break;
            }
        }
        if (!scratch.dirty && !releasable) return;
        BROWSER_RUNTIME._opfsCheckpoint = (async () => {
            await scratch.checkpoint();
            // The handles of moved files changed; files neither registered nor open in DuckDB are released, an
            // access handle held here is unavailable to other tabs
            for (const [path, handle] of scratch.handles) {
                if (!BROWSER_RUNTIME._opfsPinned.has(path) && !(BROWSER_RUNTIME._opfsOpen.get(path) ?? 0)) {
                    scratch.release(path);
                    BROWSER_RUNTIME._files.delete(path);
                    continue;
                }
                BROWSER_RUNTIME._files.set(path, handle);
            }
        })();
        try {
            await BROWSER_RUNTIME._opfsCheckpoint;
        } finally {
            BROWSER_RUNTIME._opfsCheckpoint = null;
        }
    },
    /** Prepare a file handle that could only be acquired aschronously */
    async prepareFileHandles(
        filePaths: string[],
        protocol: DuckDBDataProtocol,
        mode: OPFSAccessMode = 'read',
    ): Promise<PreparedDBFileHandle[]> {
        BROWSER_RUNTIME.debug('prepare', filePaths, mode);
        if (protocol === DuckDBDataProtocol.BROWSER_FSACCESS) {
            await BROWSER_RUNTIME.assignOPFSRoot();
            const scratch = BROWSER_RUNTIME._opfsScratch!;
            // Glob patterns stand for the files they match
            const paths: string[] = [];
            for (const path of filePaths) {
                if (/[*?[]/.test(path)) {
                    paths.push(...(await scratch.expand(path)));
                } else {
                    paths.push(path);
                }
            }
            const result: PreparedDBFileHandle[] = [];
            for (const path of paths) {
                const cached = BROWSER_RUNTIME._files.get(path);
                if (cached && (mode === 'read' || !scratch.isReadOnly(path))) {
                    BROWSER_RUNTIME._opfsPinned.add(path);
                    result.push({ path, handle: cached, fromCached: true });
                    continue;
                }
                // Existing files are opened ahead of the query, files that do not exist yet are created in the
                // scratch when DuckDB opens them
                if (await scratch.prepare(path, mode)) {
                    const handle = scratch.getHandle(path)!;
                    BROWSER_RUNTIME._files.set(path, handle);
                    BROWSER_RUNTIME._opfsPinned.add(path);
                    result.push({ path, handle, fromCached: false });
                }
            }
            return result;
        }
        throw new Error(`Unsupported protocol ${protocol} for paths ${filePaths} with protocol ${protocol}`);
    },
    /** Prepare a file handle that could only be acquired aschronously */
    async prepareDBFileHandle(dbPath: string, protocol: DuckDBDataProtocol): Promise<PreparedDBFileHandle[]> {
        if (protocol === DuckDBDataProtocol.BROWSER_FSACCESS && this.prepareFileHandles) {
            const filePaths = [dbPath, `${dbPath}.wal`, `${dbPath}.wal.checkpoint`, `${dbPath}.wal.recovery`];
            return this.prepareFileHandles(filePaths, protocol, 'write');
        }
        throw new Error(`Unsupported protocol ${protocol} for path ${dbPath} with protocol ${protocol}`);
    },

    testPlatformFeature: (_mod: DuckDBModule, feature: number): boolean => {
        switch (feature) {
            case 1:
                return typeof BigInt64Array !== 'undefined';
            case 2:
                // OPFS is in use once it is mounted, the API alone does not mean the browser grants it
                return BROWSER_RUNTIME._opfsScratch !== null;
            default:
                console.warn(`test for unknown feature: ${feature}`);
                return false;
        }
    },

    getDefaultDataProtocol(mod: DuckDBModule): number {
        return DuckDBDataProtocol.BROWSER_FILEREADER;
    },

    openFile: (mod: DuckDBModule, fileId: number, flags: FileFlags): number => {
        try {
            BROWSER_RUNTIME._fileInfoCache.delete(fileId);
            const file = BROWSER_RUNTIME.getFileInfo(mod, fileId);
            BROWSER_RUNTIME.debug('open', fileId, file?.fileName, `flags=${flags}`);
            switch (file?.dataProtocol) {
                case DuckDBDataProtocol.HTTP:
                case DuckDBDataProtocol.S3: {
                    if (flags & FileFlags.FILE_FLAGS_READ && flags & FileFlags.FILE_FLAGS_WRITE) {
                        throw new Error(
                            `Opening file ${file.fileName} failed: cannot open file with both read and write flags set`,
                        );
                    } else if (flags & FileFlags.FILE_FLAGS_APPEND) {
                        throw new Error(
                            `Opening file ${file.fileName} failed: appending to HTTP/S3 files is not supported`,
                        );
                    } else if (flags & FileFlags.FILE_FLAGS_WRITE) {
                        // We send a HEAD request to try to determine if we can write to data_url
                        const xhr = new XMLHttpRequest();
                        if (file.dataProtocol == DuckDBDataProtocol.S3) {
                            xhr.open('HEAD', getHTTPUrl(file.s3Config, file.dataUrl!), false);
                            addS3Headers(xhr, file.s3Config, file.dataUrl!, 'HEAD');
                        } else {
                            xhr.open('HEAD', file.dataUrl!, false);
                        }
                        xhr.send(null);

                        // Expect 200 for existing files that we will overwrite or 404 for non-existent files can be created
                        if (xhr.status != 200 && xhr.status != 404) {
                            throw new Error(
                                `Opening file ${file.fileName} failed: Unexpected return status from server (${xhr.status})`,
                            );
                        } else if (
                            xhr.status == 404 &&
                            !(flags & FileFlags.FILE_FLAGS_FILE_CREATE || flags & FileFlags.FILE_FLAGS_FILE_CREATE_NEW)
                        ) {
                            throw new Error(
                                `Opening file ${file.fileName} failed: Cannot write to non-existent file without FILE_FLAGS_FILE_CREATE or FILE_FLAGS_FILE_CREATE_NEW flag.`,
                            );
                        }
                        // Return an empty buffer that can be used to buffer the writes to this s3/http file
                        const data = (mod._malloc(1) >>> 0);
                        const src = new Uint8Array();
                        mod.HEAPU8.set(src, data);
                        const result = (mod._malloc(3 * 8) >>> 0);
                        mod.HEAPF64[(result >>> 3) + 0] = 1;
                        mod.HEAPF64[(result >>> 3) + 1] = data;
                        mod.HEAPF64[(result >>> 3) + 2] = new Date().getTime() / 1000;
                        return result;
                    } else if ((flags & FileFlags.FILE_FLAGS_READ) == 0) {
                        throw new Error(`Opening file ${file.fileName} failed: unsupported file flags: ${flags}`);
                    }

                    // Supports ranges?
                    // A size taken from headers is only good for ranged reads when the response was not
                    // compressed: next to a Content-Encoding, Content-Length (and a Content-Range total) is the size
                    // of the gzip representation, and a Range may have been applied to it. Cross-origin a browser
                    // hides Content-Encoding and Content-Range unless the server exposes them, but Content-Type is
                    // always visible and hosts compress by type. So: a small file, or one of a compressible type, is
                    // fetched whole (the browser decodes it; the body is the file and its length); binaries keep
                    // their header size and ranged reads.
                    const FULL_READ_WHEN_SIZE_BELOW = 1 << 20;
                    const COMPRESSIBLE_TYPE = /^\s*(text\/|application\/(json|javascript|ecmascript|xml|xhtml\+xml|x-ndjson|jsonl|csv|x-csv|x-www-form-urlencoded|graphql|ld\+json|wasm)|[^;]*\+(json|xml))/i;
                    const header = (req: XMLHttpRequest, name: string): string | null => {
                        try { return req.getResponseHeader(name); } catch (e: any) { return null; }
                    };
                    const readWhole = (req: XMLHttpRequest, size: string | null): boolean => {
                        if (!file.allowFullHttpReads) return false;
                        if (size !== null && +size < FULL_READ_WHEN_SIZE_BELOW) return true;
                        const encoding = header(req, 'Content-Encoding')?.trim().toLowerCase();
                        if (encoding && encoding !== 'identity') return true;
                        const type = header(req, 'Content-Type');
                        return type !== null && COMPRESSIBLE_TYPE.test(type);
                    };
                    let fetchWhole = false;
                    let contentLength = null;
                    let error: any | null = null;
                    if (!file.forceFullHttpReads && (file.reliableHeadRequests || !file.allowFullHttpReads)) {
                        try {
                            // Send a dummy HEAD request with range protocol
                            //          -> good IFF status is 206 and contentLenght is present
                            const xhr = new XMLHttpRequest();
                            if (file.dataProtocol == DuckDBDataProtocol.S3) {
                                xhr.open('HEAD', getHTTPUrl(file.s3Config, file.dataUrl!), false);
                                addS3Headers(xhr, file.s3Config, file.dataUrl!, 'HEAD');
                            } else {
                                xhr.open('HEAD', file.dataUrl!, false);
                            }
                            xhr.setRequestHeader('Range', `bytes=0-`);
                            xhr.send(null);

                            // Supports range requests
                            contentLength = null;
                            try { contentLength = xhr.getResponseHeader('Content-Length'); } catch (e: any) {console.warn(`Failed to get Content-Length on request`);}
                            fetchWhole = contentLength !== null && xhr.status == 206 && readWhole(xhr, contentLength);
                            if (contentLength !== null && xhr.status == 206 && !fetchWhole) {
                                const fileSize = +contentLength;
                                if (Number.isFinite(fileSize) && fileSize >= 0) {
                                    file.fileSize = fileSize;
                                }
                                const result = (mod._malloc(3 * 8) >>> 0);
                                mod.HEAPF64[(result >>> 3) + 0] = fileSize;
                                mod.HEAPF64[(result >>> 3) + 1] = 0;
                                let modification_time = 0;
                                try { modification_time = new Date(xhr.getResponseHeader('Last-Modified')??"").getTime() / 1000; } catch (e: any) {console.warn(`Failed to get Last-Modified on request`);}
                                mod.HEAPF64[(result >>> 3) + 2] = +modification_time;
                                return result;
                            }
                        } catch (e: any) {
                            error = e;
                            console.warn(`HEAD request with range header failed: ${e}`);
                        }
                    }

                    // Try to fallback to full read?
                    if (file.allowFullHttpReads) {
                        if (!file.forceFullHttpReads && !fetchWhole) {
                            // 2. Send a dummy GET range request querying the first byte of the file
                            //          -> good IFF status is 206 and contentLenght2 is 1
                            //          -> otherwise, iff 200 and contentLenght2 == contentLenght
                            //                 we just downloaded the file, save it and move further
                            const xhr = new XMLHttpRequest();
                            if (file.dataProtocol == DuckDBDataProtocol.S3) {
                                xhr.open('GET', getHTTPUrl(file.s3Config, file.dataUrl!), false);
                                addS3Headers(xhr, file.s3Config, file.dataUrl!, 'GET');
                            } else {
                                xhr.open('GET', file.dataUrl!, false);
                            }
                            xhr.setRequestHeader('Range', `bytes=0-0`);
                            const response = sendBinaryXHR(xhr);
                            let actualContentLength = null;
                            try { actualContentLength = xhr.getResponseHeader('Content-Length'); } catch (e: any) {console.warn(`Failed to get Content-Length on request`);}
                            // The total is in Content-Range ("bytes 0-0/590"), not in Content-Length.
                            const contentRangeTotal = header(xhr, 'Content-Range')?.split('/')[1]?.trim();
                            const contentRange = contentRangeTotal && contentRangeTotal !== '*' ? contentRangeTotal : undefined;
                            const contentLength2 = actualContentLength;

                            let presumedLength = null;
                            if (contentRange !== undefined) {
                                presumedLength = contentRange;
                            } else if (!file.reliableHeadRequests) {
                                // Send a dummy HEAD request with range protocol
                                //          -> good IFF status is 206 and contentLenght is present
                                const head = new XMLHttpRequest();
                                if (file.dataProtocol == DuckDBDataProtocol.S3) {
                                    head.open('HEAD', getHTTPUrl(file.s3Config, file.dataUrl!), false);
                                    addS3Headers(head, file.s3Config, file.dataUrl!, 'HEAD');
                                } else {
                                    head.open('HEAD', file.dataUrl!, false);
                                }
                                head.setRequestHeader('Range', `bytes=0-`);
                                head.send(null);

                                // Supports range requests
                                contentLength = null;
                                try { contentLength = head.getResponseHeader('Content-Length'); } catch (e: any) {console.warn(`Failed to get Content-Length on request`);}
                                if (contentLength !== null && +contentLength > 1) {
                                    presumedLength = contentLength;
                                }
                            }

                            if (
                                xhr.status == 206 &&
                                contentLength2 !== null &&
                                +contentLength2 == 1 &&
                                presumedLength !== null &&
                                !readWhole(xhr, presumedLength)
                            ) {
                                const fileSize = +presumedLength;
                                if (Number.isFinite(fileSize) && fileSize >= 0) {
                                    file.fileSize = fileSize;
                                }
                                const result = (mod._malloc(3 * 8) >>> 0);
                                mod.HEAPF64[(result >>> 3) + 0] = fileSize;
                                mod.HEAPF64[(result >>> 3) + 1] = 0;
                                let modification_time = 0;
                                try { modification_time = new Date(xhr.getResponseHeader('Last-Modified')??"").getTime() / 1000; } catch (e: any) {console.warn(`Failed to get Last-Modified on request`);}
                                mod.HEAPF64[(result >>> 3) + 2] = +modification_time;
                                return result;
                            }
                            if (
                                xhr.status == 200 &&
                                contentLength2 !== null &&
                                contentLength !== null &&
                                +contentLength2 == +contentLength
                            ) {
                                console.warn(`fall back to full HTTP read for: ${file.dataUrl}`);
                                const data = (mod._malloc(response.byteLength) >>> 0);
                                mod.HEAPU8.set(response, data);
                                const result = (mod._malloc(3 * 8) >>> 0);
                                mod.HEAPF64[(result >>> 3) + 0] = response.byteLength;
                                mod.HEAPF64[(result >>> 3) + 1] = data;
                                let modification_time = 0;
                                try { modification_time = new Date(xhr.getResponseHeader('Last-Modified')??"").getTime() / 1000; } catch (e: any) {console.warn(`Failed to get Last-Modified on request`);}
                                mod.HEAPF64[(result >>> 3) + 2] = +modification_time;
                                return result;
                            }
                            console.warn(`falling back to full HTTP read for: ${file.dataUrl}`);
                        }
                        // 3. Send non-range request
                        const xhr = new XMLHttpRequest();
                        if (file.dataProtocol == DuckDBDataProtocol.S3) {
                            xhr.open('GET', getHTTPUrl(file.s3Config, file.dataUrl!), false);
                            addS3Headers(xhr, file.s3Config, file.dataUrl!, 'GET');
                        } else {
                            xhr.open('GET', file.dataUrl!, false);
                        }
                        const response = sendBinaryXHR(xhr);

                        // Return buffer
                        if (xhr.status == 200) {
                            const data = (mod._malloc(response.byteLength) >>> 0);
                            mod.HEAPU8.set(response, data);
                            const result = (mod._malloc(3 * 8) >>> 0);
                            mod.HEAPF64[(result >>> 3) + 0] = response.byteLength;
                            mod.HEAPF64[(result >>> 3) + 1] = data;
                            let modification_time = 0;
                            try { modification_time = new Date(xhr.getResponseHeader('Last-Modified')??"").getTime() / 1000; } catch (e: any) {console.warn(`Failed to get Last-Modified on request`);}
                            mod.HEAPF64[(result >>> 3) + 2] = +modification_time;
                            return result;
                        }
                    }

                    // Raise error?
                    if (error != null) {
                        throw new Error(`Reading file ${file.fileName} failed with error: ${error}`);
                    }
                    return 0;
                }
                // File reader File
                case DuckDBDataProtocol.BROWSER_FILEREADER: {
                    const handle = BROWSER_RUNTIME._files?.get(file.fileName);
                    if (handle) {
                        const result = (mod._malloc(3 * 8) >>> 0);
                        mod.HEAPF64[(result >>> 3) + 0] = handle.size;
                        mod.HEAPF64[(result >>> 3) + 1] = 0;
                        mod.HEAPF64[(result >>> 3) + 2] = 0;
                        return result;
                    }

                    // Depending on file flags, return nullptr
                    if (flags & FileFlags.FILE_FLAGS_NULL_IF_NOT_EXISTS) {
                       return 0;
                    }

                    // Fall back to empty buffered file in the browser
                    console.warn(`Buffering missing file: ${file.fileName}`);
                    const result = (mod._malloc(3 * 8) >>> 0);
                    const buffer = (mod._malloc(1) >>> 0); // malloc(0) is allowed to return a nullptr
                    mod.HEAPF64[(result >>> 3) + 0] = 1;
                    mod.HEAPF64[(result >>> 3) + 1] = buffer;
                    mod.HEAPF64[(result >>> 3) + 2] = 0;
                    return result;
                }
                case DuckDBDataProtocol.JS_BUFFER: {
                    const create = flags & (FileFlags.FILE_FLAGS_FILE_CREATE | FileFlags.FILE_FLAGS_FILE_CREATE_NEW);
                    const buffer = BROWSER_RUNTIME._jsBuffers.open(file.fileName, create !== 0);
                    if (!buffer) {
                        return 0;
                    }
                    if (flags & FileFlags.FILE_FLAGS_FILE_CREATE_NEW) {
                        buffer.truncate(0);
                    }
                    const result = (mod._malloc(3 * 8) >>> 0);
                    mod.HEAPF64[(result >>> 3) + 0] = buffer.getSize();
                    mod.HEAPF64[(result >>> 3) + 1] = 0;
                    mod.HEAPF64[(result >>> 3) + 2] = 0;
                    return result;
                }
                case DuckDBDataProtocol.BROWSER_FSACCESS: {
                    let handle: FileSystemSyncAccessHandle = BROWSER_RUNTIME._files?.get(file.fileName);
                    const scratch = BROWSER_RUNTIME._opfsScratch;
                    if (!handle) {
                        if (!scratch) {
                            throw new Error(`No OPFS access handle registered with name: ${file.fileName}`);
                        }
                        // A file that does not exist is only created when asked for, a read probe must not bring
                        // it into existence
                        const create = flags & (FileFlags.FILE_FLAGS_FILE_CREATE | FileFlags.FILE_FLAGS_FILE_CREATE_NEW);
                        if (!scratch.exists(file.fileName) && !create) {
                            return 0;
                        }
                        // A file DuckDB names at runtime: served from the scratch pool
                        handle = scratch.open(file.fileName);
                        BROWSER_RUNTIME._files.set(file.fileName, handle);
                    }
                    if (flags & FileFlags.FILE_FLAGS_WRITE && scratch?.isReadOnly(file.fileName)) {
                        throw new Error(
                            `${file.fileName} is open read-only, it was prepared for reading (other tabs may read it ` +
                                `too); attach it or register it for writing`,
                        );
                    }
                    if (flags & FileFlags.FILE_FLAGS_FILE_CREATE_NEW) {
                        handle.truncate(0);
                    }
                    BROWSER_RUNTIME._opfsOpen.set(file.fileName, (BROWSER_RUNTIME._opfsOpen.get(file.fileName) ?? 0) + 1);
                    const result = (mod._malloc(3 * 8) >>> 0);
                    const fileSize = handle.getSize();
                    mod.HEAPF64[(result >>> 3) + 0] = fileSize;
                    mod.HEAPF64[(result >>> 3) + 1] = 0;
                    mod.HEAPF64[(result >>> 3) + 2] = 0;
                    return result;
                }
            }
        } catch (e: any) {
            // TODO (samansmink): this path causes the WASM code to hang
            console.error(e.toString());
            failWith(mod, e.toString());
        }
        return 0;
    },
    glob: (mod: DuckDBModule, pathPtr: number, pathLen: number) => {
        try {
            const path = readString(mod, pathPtr, pathLen);
            // Starts with http?
            // Try a HTTP HEAD request
            if (path.startsWith('http') || path.startsWith('s3://')) {
                // Send a dummy range request querying the first byte of the file
                const xhr = new XMLHttpRequest();
                if (path.startsWith('s3://')) {
                    const globalInfo = BROWSER_RUNTIME.getGlobalFileInfo(mod);
                    xhr.open('HEAD', getHTTPUrl(globalInfo?.s3Config, path), false);
                    addS3Headers(xhr, globalInfo?.s3Config, path, 'HEAD');
                } else {
                    xhr.open('HEAD', path!, false);
                }
                xhr.send(null);
                if (xhr.status != 200 && xhr.status !== 206) {
                    // Pre-signed resources on S3 in common configurations fail on any HEAD request
                    // https://docs.aws.amazon.com/sdk-for-go/v1/developer-guide/s3-example-presigned-urls.html
                    // so we need (if enabled) to bump to a ranged GET
                    if (!BROWSER_RUNTIME.getGlobalFileInfo(mod)?.allowFullHttpReads) {
                        console.log(`HEAD request failed: ${path}, with full http reads are disabled`);
                        return 0;
                    }
                    const xhr2 = new XMLHttpRequest();
                    if (path.startsWith('s3://')) {
                        const globalInfo = BROWSER_RUNTIME.getGlobalFileInfo(mod);
                        xhr2.open('GET', getHTTPUrl(globalInfo?.s3Config, path), false);
                        addS3Headers(xhr2, globalInfo?.s3Config, path, 'HEAD');
                    } else {
                        xhr2.open('GET', path!, false);
                    }
                    xhr2.setRequestHeader('Range', `bytes=0-0`);
                    xhr2.send(null);
                    if (xhr2.status != 200 && xhr2.status !== 206) {
                        console.log(`HEAD and GET requests failed: ${path}`);
                        return 0;
                    }
                    let contentLength = null;
                    try { contentLength = xhr2.getResponseHeader('Content-Length'); } catch (e: any) {console.warn(`Failed to get Content-Length on request`);}
                    if (contentLength && +contentLength > 1) {
                        console.warn(
                            `Range request for ${path} did not return a partial response: ${xhr2.status} "${xhr2.statusText}"`,
                        );
                    }
                }
                mod.ccall('duckdb_web_fs_glob_add_path', null, ['string'], [path]);
            } else if (path.startsWith(OPFS_PREFIX) && BROWSER_RUNTIME._opfsScratch) {
                for (const filePath of BROWSER_RUNTIME._opfsScratch.glob(path)) {
                    mod.ccall('duckdb_web_fs_glob_add_path', null, ['string'], [filePath]);
                }
            } else {
                for (const [filePath] of BROWSER_RUNTIME._files!.entries() || []) {
                    if (filePath.startsWith(path)) {
                        mod.ccall('duckdb_web_fs_glob_add_path', null, ['string'], [filePath]);
                    }
                }
            }
        } catch (e: any) {
            console.log(e);
            failWith(mod, e.toString());
            return 0;
        }
    },
    checkFile: (mod: DuckDBModule, pathPtr: number, pathLen: number): boolean => {
        try {
            const path = readString(mod, pathPtr, pathLen);
            BROWSER_RUNTIME.debug('check', path);
            // Starts with http or S3?
            // Try a HTTP HEAD request
            if (path.startsWith('http') || path.startsWith('s3://')) {
                // Send a dummy range request querying the first byte of the file
                const xhr = new XMLHttpRequest();
                if (path.startsWith('s3://')) {
                    const globalInfo = BROWSER_RUNTIME.getGlobalFileInfo(mod);
                    xhr.open('HEAD', getHTTPUrl(globalInfo?.s3Config, path), false);
                    addS3Headers(xhr, globalInfo?.s3Config, path, 'HEAD');
                } else {
                    xhr.open('HEAD', path!, false);
                }
                xhr.send(null);
                return xhr.status == 206 || xhr.status == 200;
            } else if (path.startsWith(OPFS_PREFIX) && BROWSER_RUNTIME._opfsScratch) {
                return BROWSER_RUNTIME._opfsScratch.exists(path);
            } else if (JsBufferFileSystem.isPath(path)) {
                return BROWSER_RUNTIME._jsBuffers.exists(path);
            } else {
                return BROWSER_RUNTIME._files.has(path);
            }
        } catch (e: any) {
            console.log(e);
            return false;
        }
        return false;
    },
    syncFile: (_mod: DuckDBModule, _fileId: number) => {},
    closeFile: (mod: DuckDBModule, fileId: number) => {
        const file = BROWSER_RUNTIME.getFileInfo(mod, fileId);
        BROWSER_RUNTIME.debug('close', fileId, file?.fileName);
        BROWSER_RUNTIME._fileInfoCache.delete(fileId);
        try {
            switch (file?.dataProtocol) {
                case DuckDBDataProtocol.BUFFER:
                case DuckDBDataProtocol.HTTP:
                case DuckDBDataProtocol.S3:
                    break;
                case DuckDBDataProtocol.NODE_FS:
                case DuckDBDataProtocol.BROWSER_FILEREADER:
                    // XXX Remove from registry
                    return;
                case DuckDBDataProtocol.JS_BUFFER:
                    // The buffer lives until the file is removed
                    return;
                case DuckDBDataProtocol.BROWSER_FSACCESS: {
                    // A file that was never opened (a probe for a missing file) or whose handle was released
                    // already has nothing to flush
                    const handle: FileSystemSyncAccessHandle = BROWSER_RUNTIME._files?.get(file.fileName);
                    if (handle) {
                        handle.flush();
                        const open = BROWSER_RUNTIME._opfsOpen.get(file.fileName) ?? 0;
                        if (open > 0) BROWSER_RUNTIME._opfsOpen.set(file.fileName, open - 1);
                    }
                    return;
                }
            }
        } catch (e: any) {
            console.log(e);
            failWith(mod, e.toString());
        }
    },
    dropFile: (mod: DuckDBModule, fileNamePtr: number, fileNameLen: number) => {
        const fileName = readString(mod, fileNamePtr, fileNameLen);
        BROWSER_RUNTIME.debug('drop', fileName);
        BROWSER_RUNTIME._opfsPinned.delete(fileName);
        if (BROWSER_RUNTIME._files?.has(fileName)) {
            const handle = BROWSER_RUNTIME._files?.get(fileName);
            BROWSER_RUNTIME._files.delete(fileName);
            if (handle instanceof FileSystemSyncAccessHandle) {
                try {
                    if (BROWSER_RUNTIME._opfsScratch?.exists(fileName)) {
                        // Real files are released, files in flight stay open until the checkpoint moved them
                        BROWSER_RUNTIME._opfsScratch.release(fileName);
                    } else {
                        handle.flush();
                        handle.close();
                    }
                } catch (e: any) {
                    throw new Error(`Cannot drop file with name: ${fileName}`);
                }
            }
            if (handle instanceof Blob) {
                // nothing
            }
        } else if (BROWSER_RUNTIME._preparedHandles[fileName]){
            // File was prepared but not used.
            const handle = BROWSER_RUNTIME._preparedHandles[fileName];
            if (handle instanceof FileSystemSyncAccessHandle) {
                delete BROWSER_RUNTIME._preparedHandles[fileName];
                handle.flush();
                handle.close();
            }
        }

    },
    truncateFile: (mod: DuckDBModule, fileId: number, newSize: number) => {
        BROWSER_RUNTIME.debug('truncate', fileId, `size=${newSize}`);
        const file = BROWSER_RUNTIME.getFileInfo(mod, fileId);
        switch (file?.dataProtocol) {
            case DuckDBDataProtocol.HTTP:
                failWith(mod, `Cannot truncate a http file`);
                return;
            case DuckDBDataProtocol.S3:
                failWith(mod, `Cannot truncate an s3 file`);
                return;
            case DuckDBDataProtocol.BUFFER:
            case DuckDBDataProtocol.NODE_FS:
            case DuckDBDataProtocol.BROWSER_FILEREADER:
                failWith(mod, `truncateFile not implemented`);
                return;
            case DuckDBDataProtocol.JS_BUFFER:
                return BROWSER_RUNTIME.jsBuffer(file.fileName).truncate(newSize);
            case DuckDBDataProtocol.BROWSER_FSACCESS: {
                const handle = BROWSER_RUNTIME._files?.get(file.fileName);
                if (!handle) {
                    throw new Error(`No OPFS access handle registered with name: ${file.fileName}`);
                }
                BROWSER_RUNTIME._opfsScratch?.markWritten(file.fileName);
                return handle.truncate(newSize);
            }
        }
        return 0;
    },
    readFile(mod: DuckDBModule, fileId: number, buf: number, bytes: number, location: number) {
        if (bytes <= 0) {
            // Be robust to empty reads
            return 0;
        }
        try {
            const file = BROWSER_RUNTIME.getFileInfo(mod, fileId);
            switch (file?.dataProtocol) {
                // File reading from BLOB or HTTP MUST be done with range requests.
                // We have to check in OPEN if such file supports range requests and upgrade to BUFFER if not.
                case DuckDBDataProtocol.HTTP:
                case DuckDBDataProtocol.S3: {
                    if (!file.dataUrl) {
                        throw new Error(`Missing data URL for file ${fileId}`);
                    }
                    const knownSize =
                        typeof file.fileSize === 'number' && Number.isFinite(file.fileSize) && file.fileSize >= 0
                            ? file.fileSize
                            : undefined;
                    if (knownSize !== undefined && location >= knownSize) {
                        return 0;
                    }
                    const expectedBytes = knownSize !== undefined ? Math.min(bytes, knownSize - location) : bytes;
                    const rangeHeader = `bytes=${location}-${location + expectedBytes - 1}`;
                    try {
                        let firstFailureReason: string | null = null;
                        for (let attempt = 0; attempt < 2; attempt++) {
                            const xhr = new XMLHttpRequest();
                            if (file.dataProtocol == DuckDBDataProtocol.S3) {
                                xhr.open('GET', getHTTPUrl(file?.s3Config, file.dataUrl!), false);
                                addS3Headers(xhr, file?.s3Config, file.dataUrl!, 'GET');
                            } else {
                                xhr.open('GET', file.dataUrl!, false);
                            }
                            xhr.setRequestHeader('Range', rangeHeader);
                            if (attempt > 0) {
                                xhr.setRequestHeader('Cache-Control', 'no-cache');
                            }
                            let response: Uint8Array;
                            try {
                                response = sendBinaryXHR(xhr);
                            } catch (sendErr: any) {
                                if (attempt > 0) {
                                    throw new Error(
                                        `Range request for ${file.dataUrl} (${rangeHeader}) failed: ${firstFailureReason}; cache-bypass retry failed: ${sendErr}`,
                                    );
                                }
                                throw sendErr;
                            }
                            if (xhr.status !== 206 && xhr.status !== 200) {
                                if (attempt > 0) {
                                    throw new Error(
                                        `Range request for ${file.dataUrl} (${rangeHeader}) failed: initial (${firstFailureReason}), cache-bypass retry returned non-success status: ${xhr.status} "${xhr.statusText}"`,
                                    );
                                }
                                throw new Error(
                                    `Range request for ${file.dataUrl} did returned non-success status: ${xhr.status} "${xhr.statusText}"`,
                                );
                            }
                            const validated = validateRangeResponse(
                                xhr.status,
                                response,
                                getResponseHeaderSafe(xhr, 'Content-Range'),
                                getResponseHeaderSafe(xhr, 'Content-Length'),
                                location,
                                expectedBytes,
                                knownSize,
                            );
                            if (validated.ok) {
                                if (validated.fullResponseFallback) {
                                    // TODO: here we are actually throwing away all non-relevant bytes, but this is still better than failing
                                    //       proper solution would require notifying duckdb-wasm cache, while we are piggybackign on browser cache
                                    console.warn(
                                        `Range request for ${file.dataUrl} did not return a partial response: ${xhr.status} "${xhr.statusText}"`,
                                    );
                                }
                                mod.HEAPU8.set(validated.data, buf);
                                return validated.data.byteLength;
                            }
                            if (attempt === 0) {
                                firstFailureReason = validated.reason;
                                console.warn(
                                    `Range request for ${file.dataUrl} (${rangeHeader}) returned invalid response (${validated.reason}); retrying once with Cache-Control: no-cache`,
                                );
                                continue;
                            }
                            throw new Error(
                                `Range request for ${file.dataUrl} (${rangeHeader}) returned invalid response after cache-bypass retry: initial (${firstFailureReason}), retry (${validated.reason})`,
                            );
                        }
                        throw new Error(`Range request for ${file.dataUrl} (${rangeHeader}) exhausted retries`);
                    } catch (e) {
                        console.log(e);
                        throw new Error(`Range request for ${file.dataUrl} failed with error: ${e}"`);
                    }
                }
                case DuckDBDataProtocol.BROWSER_FILEREADER: {
                    const handle = BROWSER_RUNTIME._files?.get(file.fileName);
                    if (!handle) {
                        throw new Error(`No HTML5 file registered with name: ${file.fileName}`);
                    }
                    const sliced = handle!.slice(location, location + bytes);
                    const data = new Uint8Array(new FileReaderSync().readAsArrayBuffer(sliced));
                    mod.HEAPU8.set(data, buf);
                    return data.byteLength;
                }
                case DuckDBDataProtocol.JS_BUFFER: {
                    const out = mod.HEAPU8.subarray(buf, buf + bytes);
                    return BROWSER_RUNTIME.jsBuffer(file.fileName).read(out, { at: location });
                }
                case DuckDBDataProtocol.BROWSER_FSACCESS: {
                    const handle: FileSystemSyncAccessHandle = BROWSER_RUNTIME._files.get(file.fileName);
                    if (!handle) {
                        throw new Error(`No OPFS access handle registered with name: ${file.fileName}`);
                    }
                    const out = mod.HEAPU8.subarray(buf, buf + bytes);
                    return handle.read(out, { at: location });
                }
            }
            return 0;
        } catch (e: any) {
            console.log(e);
            failWith(mod, e.toString());
            return 0;
        }
    },
    writeFile: (mod: DuckDBModule, fileId: number, buf: number, bytes: number, location: number) => {
        const file = BROWSER_RUNTIME.getFileInfo(mod, fileId);
        switch (file?.dataProtocol) {
            case DuckDBDataProtocol.HTTP:
                failWith(mod, 'Cannot write to HTTP file');
                return 0;
            case DuckDBDataProtocol.S3: {
                const buffer = mod.HEAPU8.subarray(buf, buf + bytes);
                const xhr = new XMLHttpRequest();
                xhr.open('PUT', getHTTPUrl(file?.s3Config, file.dataUrl!), false);
                addS3Headers(xhr, file?.s3Config, file.dataUrl!, 'PUT', '', buffer);
                xhr.send(buffer);
                if (xhr.status !== 200) {
                    failWith(mod, 'Failed writing file: HTTP ' + xhr.status);
                    return 0;
                }
                return bytes;
            }
            case DuckDBDataProtocol.BROWSER_FILEREADER:
                failWith(mod, 'cannot write using the html5 file reader api');
                return 0;
            case DuckDBDataProtocol.JS_BUFFER: {
                const input = mod.HEAPU8.subarray(buf, buf + bytes);
                return BROWSER_RUNTIME.jsBuffer(file.fileName).write(input, { at: location });
            }
            case DuckDBDataProtocol.BROWSER_FSACCESS: {
                const handle: FileSystemSyncAccessHandle = BROWSER_RUNTIME._files?.get(file.fileName);
                if (!handle) {
                    throw new Error(`No OPFS access handle registered with name: ${file.fileName}`);
                }
                BROWSER_RUNTIME._opfsScratch?.markWritten(file.fileName);
                const input = mod.HEAPU8.subarray(buf, buf + bytes);
                return handle.write(input, { at: location });
            }
        }
        return 0;
    },
    getLastFileModificationTime: (mod: DuckDBModule, fileId: number) => {
        const file = BROWSER_RUNTIME.getFileInfo(mod, fileId);
        switch (file?.dataProtocol) {
            case DuckDBDataProtocol.BROWSER_FILEREADER: {
                const handle = BROWSER_RUNTIME._files?.get(file.fileName);
                if (!handle) {
                    throw Error(`No handle available for file: ${file.fileName}`);
                }
                return 0;
            }

            case DuckDBDataProtocol.HTTP:
            case DuckDBDataProtocol.S3:
                // getTime() returns milliseconds, we need seconds
                return new Date().getTime() / 1000;
        }
        return 0;
    },
    progressUpdate: (done: number, percentage: number, repeat: number): void => {
        if (postMessage) {
            postMessage({
                requestId: 0,
                type: WorkerResponseType.PROGRESS_UPDATE,
                data: { status: done ? 'completed' : 'in-progress', percentage: percentage, repetitions: repeat },
            });
        }
    },
    // Directories: opfs:// has real ones (the tree below /duckdb/fs), js_buffer:// a flat namespace
    checkDirectory: (mod: DuckDBModule, pathPtr: number, pathLen: number) => {
        const path = readString(mod, pathPtr, pathLen);
        BROWSER_RUNTIME.debug('check directory', path);
        if (path.startsWith(OPFS_PREFIX)) {
            return BROWSER_RUNTIME._opfsScratch?.directoryExists(path) ?? false;
        }
        return BROWSER_RUNTIME._jsBuffers.directoryExists(path);
    },
    createDirectory: (mod: DuckDBModule, pathPtr: number, pathLen: number) => {
        const path = readString(mod, pathPtr, pathLen);
        BROWSER_RUNTIME.debug('create directory', path);
        if (path.startsWith(OPFS_PREFIX)) {
            if (!BROWSER_RUNTIME._opfsScratch) {
                throw new Error(`Cannot create directory ${path}: OPFS is not mounted`);
            }
            BROWSER_RUNTIME._opfsScratch.createDirectory(path);
        }
    },
    removeDirectory: (mod: DuckDBModule, pathPtr: number, pathLen: number) => {
        const path = readString(mod, pathPtr, pathLen);
        BROWSER_RUNTIME.debug('remove directory', path);
        if (path.startsWith(OPFS_PREFIX)) {
            BROWSER_RUNTIME._opfsScratch?.removeDirectory(path);
            for (const file of [...BROWSER_RUNTIME._files.keys()]) {
                if (file.startsWith(path.endsWith('/') ? path : path + '/')) {
                    BROWSER_RUNTIME._files.delete(file);
                }
            }
        } else if (JsBufferFileSystem.isPath(path)) {
            BROWSER_RUNTIME._jsBuffers.removeDirectory(path);
        }
    },
    listDirectoryEntries: (mod: DuckDBModule, pathPtr: number, pathLen: number) => {
        const path = readString(mod, pathPtr, pathLen);
        BROWSER_RUNTIME.debug('list directory', path);
        if (path.startsWith(OPFS_PREFIX)) {
            const scratch = BROWSER_RUNTIME._opfsScratch;
            if (!scratch) return false;
            for (const entry of scratch.list(path)) {
                mod.ccall(
                    'duckdb_web_fs_directory_add_entry',
                    null,
                    ['string', 'boolean'],
                    [entry.name, entry.isDirectory],
                );
            }
            return true;
        }
        if (!JsBufferFileSystem.isPath(path)) {
            return false;
        }
        for (const name of BROWSER_RUNTIME._jsBuffers.list(path)) {
            mod.ccall('duckdb_web_fs_directory_add_entry', null, ['string', 'boolean'], [name, false]);
        }
        return true;
    },
    moveFile: (mod: DuckDBModule, fromPtr: number, fromLen: number, toPtr: number, toLen: number) => {
        const from = readString(mod, fromPtr, fromLen);
        const to = readString(mod, toPtr, toLen);
        BROWSER_RUNTIME.debug('move', from, to);
        const handle = BROWSER_RUNTIME._files?.get(from);

        if (JsBufferFileSystem.isPath(from)) {
            BROWSER_RUNTIME._jsBuffers.move(from, to);
        } else if (from.startsWith(OPFS_PREFIX) && BROWSER_RUNTIME._opfsScratch) {
            // A manifest edit, the checkpoint moves the file into place
            BROWSER_RUNTIME._opfsScratch.move(from, to);
            BROWSER_RUNTIME._files.delete(from);
            BROWSER_RUNTIME._files.set(to, BROWSER_RUNTIME._opfsScratch.getHandle(to)!);
            BROWSER_RUNTIME._opfsOpen.set(to, BROWSER_RUNTIME._opfsOpen.get(from) ?? 0);
            BROWSER_RUNTIME._opfsOpen.delete(from);
            if (BROWSER_RUNTIME._opfsPinned.delete(from)) BROWSER_RUNTIME._opfsPinned.add(to);
        } else if (handle !== undefined) {
            const to_handle = BROWSER_RUNTIME._files?.get(to);
            if (to_handle instanceof FileSystemSyncAccessHandle) {
                throw new Error(`Not implemented move from arbitrary file into OPFS file`);
            }

            BROWSER_RUNTIME._files!.delete(from);
            BROWSER_RUNTIME._files!.set(to, handle);
        }
        for (const [key, value] of BROWSER_RUNTIME._fileInfoCache?.entries() || []) {
            if (value.dataUrl == from) {
                BROWSER_RUNTIME._fileInfoCache.delete(key);
                break;
            }
        }
        return true;
    },
    removeFile: (mod: DuckDBModule, pathPtr: number, pathLen: number) => {
        const path = readString(mod, pathPtr, pathLen);
        BROWSER_RUNTIME.debug('remove', path);
        if (JsBufferFileSystem.isPath(path)) {
            BROWSER_RUNTIME._jsBuffers.remove(path);
        } else if (path.startsWith(OPFS_PREFIX) && BROWSER_RUNTIME._opfsScratch) {
            BROWSER_RUNTIME._opfsScratch.remove(path);
            BROWSER_RUNTIME._files.delete(path);
        }
    },
    callScalarUDF: (
        mod: DuckDBModule,
        response: number,
        funcId: number,
        descPtr: number,
        descSize: number,
        ptrsPtr: number,
        ptrsSize: number,
    ): void => {
        udf.callScalarUDF(BROWSER_RUNTIME, mod, response, funcId, descPtr, descSize, ptrsPtr, ptrsSize);
    },
};

export default BROWSER_RUNTIME;
