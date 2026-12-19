// Checks shell/index.html in headless Chrome, served by scripts/serve_shell.py from the build of this checkout.
//
// It types statements at the prompt and reads what the page prints: a result, the platform, how dates, times,
// intervals, decimals and nested values are shown, an SQL error, a dot command, and the settings behind
// ?local-extensions. Each named extension has to load from build/extension_repository. A second shell, embedded
// twice on one element and on a database opened with castTimestampToDate, has to stay ready when the first
// embed() fails, run SQL after the page wrote data-state, and print a timestamp with its time. A response with
// an HTTP error fails the check.
//
// Usage: node scripts/check_shell.cjs [--threads] [extension ...]
//   --threads   open the page with ?threads and expect the wasm_threads bundle
//
// Chrome is CHROME_BIN, or the one Puppeteer downloaded, as for the Karma tests.
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const threads = args.includes('--threads');
const extensions = args.filter(arg => arg !== '--threads');
const platform = threads ? 'wasm_threads' : 'wasm_eh';

for (const name of extensions) {
    if (!/^[a-z0-9_]+$/.test(name)) {
        console.error(`Not an extension name: ${name}`);
        process.exit(2);
    }
}

function startServer() {
    const server = spawn('python3', [path.join(root, 'scripts/serve_shell.py'), '--port', '0'], {
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    return new Promise((resolve, reject) => {
        let printed = '';
        const timer = setTimeout(() => reject(new Error('serve_shell.py did not start within 10 s')), 10000);
        server.stdout.on('data', chunk => {
            printed += chunk;
            const url = printed.match(/http:\/\/127\.0\.0\.1:\d+/);
            if (url) {
                clearTimeout(timer);
                resolve({ server, url: url[0] });
            }
        });
        server.on('exit', code => reject(new Error(`serve_shell.py exited with ${code}: ${printed}`)));
    });
}

async function main() {
    const failures = [];
    const expect = (name, ok, detail) => {
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
        if (!ok) failures.push(`${name}\n${detail}`);
    };

    const { server, url } = await startServer();
    let browser = null;
    try {
        browser = await puppeteer.launch({
            executablePath: process.env.CHROME_BIN || puppeteer.executablePath(),
        });
        const page = await browser.newPage();
        const httpErrors = [];
        const pageErrors = [];
        page.on('response', response => {
            if (response.status() >= 400) httpErrors.push(`${response.status()} ${response.url()}`);
        });
        page.on('requestfailed', request => httpErrors.push(`${request.failure()?.errorText} ${request.url()}`));
        page.on('pageerror', error => pageErrors.push(String(error)));

        await page.goto(`${url}/?local-extensions${threads ? '&threads' : ''}`);
        await page.waitForFunction(() => ['ready', 'failed'].includes(document.getElementById('term').dataset.state), {
            timeout: 120000,
        });
        const banner = await page.$eval('.duckdb-shell-out', out => out.textContent);
        expect('the page starts DuckDB', (await page.$eval('#term', term => term.dataset.state)) === 'ready', banner);
        if (failures.length > 0) return failures;
        expect(`the banner names ${platform}`, banner.includes(`(${platform})`), banner);

        // Returns what the statement printed below its echo, and whether any of it is an error line
        const run = async sql => {
            const before = await page.evaluate(() => ({
                done: document.getElementById('term').dataset.done,
                lines: document.querySelector('.duckdb-shell-out').childElementCount,
            }));
            await page.$eval('.duckdb-shell-sql', (input, value) => (input.value = value), sql);
            await page.focus('.duckdb-shell-sql');
            await page.keyboard.press('Enter');
            await page.waitForFunction(
                done => document.getElementById('term').dataset.done !== done,
                { timeout: 120000 },
                before.done,
            );
            return page.evaluate(lines => {
                const printed = [...document.querySelector('.duckdb-shell-out').children].slice(lines + 1);
                return {
                    text: printed.map(line => line.textContent).join(''),
                    failed: printed.some(line => line.className === 'duckdb-shell-err'),
                };
            }, before.lines);
        };
        const expectOutput = async (name, sql, ...parts) => {
            const result = await run(sql);
            const missing = parts.filter(part => !result.text.includes(part));
            expect(name, !result.failed && missing.length === 0, `${sql}\n${result.text}`);
        };

        await expectOutput('a query prints its result', 'SELECT 42 AS answer', 'answer', '42', '1 row');
        await expectOutput('the engine reports the platform', 'PRAGMA platform', platform);
        await expectOutput(
            'dates, timestamps, times and intervals are readable',
            "SELECT DATE '2024-02-29' AS d, TIMESTAMP '2024-02-29 12:34:56.789012' AS ts, TIME '01:02:03.5' AS t," +
                " INTERVAL '2 months 3 days 4 seconds' AS iv, TIMESTAMPTZ '2024-02-29 12:00:00+00' AS tz",
            '2024-02-29 ',
            '2024-02-29 12:34:56.789012 ',
            '01:02:03.5 ',
            '2 months 3 days 00:00:04',
            '2024-02-29 12:00:00+00',
        );
        await expectOutput(
            'decimals, NULL and nested values are readable',
            "SELECT (-1.5)::DECIMAL(10,2) AS dec, NULL AS n, [1, 2] AS l, {'p': 0.25::DECIMAL(4,2), 'q': 'x'} AS s," +
                " MAP {'k': DATE '2024-02-29'} AS m",
            '-1.50',
            'NULL',
            '[1, 2]',
            "{'p': 0.25, 'q': x}",
            '{k=2024-02-29}',
        );
        await expectOutput('several statements run in one input', 'CREATE TABLE t AS SELECT 7 AS v; FROM t', '7');

        const error = await run('SELEC 1');
        expect('an SQL error is printed as an error', error.failed && /syntax error/i.test(error.text), error.text);
        const dot = await run('.tables');
        expect('a dot command is refused', dot.failed && dot.text.includes('SQL only'), dot.text);
        await expectOutput('the prompt works after an error', 'SELECT 1 + 1 AS two', 'two', '2');

        await expectOutput(
            '?local-extensions allows unsigned extensions from this server',
            "SELECT current_setting('allow_unsigned_extensions') AS unsigned," +
                " current_setting('custom_extension_repository') AS repository",
            'true',
            `${url}/extension_repository`,
        );
        for (const name of extensions) {
            const load = await run(`LOAD ${name}`);
            expect(`LOAD ${name}`, !load.failed, load.text);
            await expectOutput(
                `${name} is loaded`,
                `SELECT loaded FROM duckdb_extensions() WHERE extension_name = '${name}'`,
                'true',
            );
        }

        // A host opens its own database, with query options that this page does not use. An effect that runs
        // twice calls embed() twice on one element, and the element is the host's to write to.
        const hosted = await page.evaluate(async () => {
            const duckdb = await import('./bundle/duckdb-browser.mjs');
            const { embed } = await import('./shell-mini/shell.js');
            const dist = name => new URL('./dist/' + name, location.href).href;
            const container = document.body.appendChild(document.createElement('div'));
            let failFirst;
            const first = embed({
                container,
                resolveDatabase: () => new Promise((_, reject) => (failFirst = reject)),
            });
            await embed({
                container,
                resolveDatabase: async () => {
                    const worker = new Worker(dist('duckdb-browser-base.worker.js'));
                    const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
                    await db.instantiate(dist('duckdb-base.wasm'));
                    await db.open({ query: { castTimestampToDate: true } });
                    return db;
                },
            });
            failFirst(new Error('the first database failed'));
            await first.catch(() => {});
            const state = container.dataset.state;
            container.dataset.state = 'open';

            const input = container.querySelector('.duckdb-shell-sql');
            input.value = "SELECT TIMESTAMP '2024-02-29 12:34:56.789' AS ts, DATE '2024-02-29' AS d";
            const done = new Promise(resolve =>
                new MutationObserver(resolve).observe(container, { attributeFilter: ['data-done'] }),
            );
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
            // The shell empties the prompt when it takes the input
            const taken = input.value === '';
            if (taken) await done;
            return { state, taken, text: container.querySelector('.duckdb-shell-out').textContent };
        });
        expect('an embed() that a later one replaced leaves the shell ready', hosted.state === 'ready', hosted.state);
        expect('the shell runs SQL after the page wrote data-state', hosted.taken, hosted.text);
        expect(
            'with castTimestampToDate a timestamp keeps its time and a date gets none',
            hosted.text.includes('2024-02-29 12:34:56.789 ') && !hosted.text.includes('00:00:00'),
            hosted.text,
        );

        expect('no request fails', httpErrors.length === 0, httpErrors.join('\n'));
        expect('no script error', pageErrors.length === 0, pageErrors.join('\n'));
        return failures;
    } finally {
        await browser?.close();
        server.kill();
    }
}

main().then(
    failures => {
        for (const failure of failures) console.error(`\n${failure}`);
        process.exit(failures.length > 0 ? 1 : 0);
    },
    error => {
        console.error(error);
        process.exit(1);
    },
);
