// Answers like a CDN that compresses on the fly: ranges are only served to requests that accept no compression.
// The responses must stay cacheable, Chromium's HTTP cache is part of the test.

const CSV = Buffer.from('id,name\n1,duck\n2,goose\n3,swan\n');

function httpFixture() {
    return (request, response, next) => {
        if (request.url.split('?')[0] !== '/http-fixture/compressed-on-the-fly.csv') {
            return next();
        }
        const strongETag = '"compressed-on-the-fly"';
        const weakETag = `W/${strongETag}`;
        if (request.headers['if-none-match']) {
            response.writeHead(304, { ETag: weakETag });
            response.end();
            return;
        }
        const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
        const acceptsCompression = /gzip|br|zstd|deflate/.test(request.headers['accept-encoding'] || '');
        if (request.method === 'GET' && range && !acceptsCompression) {
            const begin = Number(range[1]);
            const end = Math.min(range[2] ? Number(range[2]) : CSV.length - 1, CSV.length - 1);
            const body = CSV.subarray(begin, end + 1);
            response.writeHead(206, {
                'Content-Type': 'text/csv',
                'Content-Length': body.length,
                'Content-Range': `bytes ${begin}-${end}/${CSV.length}`,
                ETag: strongETag,
            });
            response.end(body);
            return;
        }
        response.writeHead(200, { 'Content-Type': 'text/csv', ETag: weakETag });
        if (request.method !== 'HEAD') response.write(CSV);
        response.end();
    };
}

module.exports = { 'middleware:http-fixture': ['factory', httpFixture] };
