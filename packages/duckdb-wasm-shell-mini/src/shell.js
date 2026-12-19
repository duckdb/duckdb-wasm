const PROMPT = 'D ';
const MAX_ROWS = 1000;
const MAX_CELL = 100;

const STYLE = `
.duckdb-shell {
    box-sizing: border-box;
    overflow: auto;
    padding: 12px 16px;
    background: #1b1b1f;
    color: #e4e4e7;
    font: 14px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    text-align: left;
}
.duckdb-shell-out {
    margin: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
}
.duckdb-shell-line {
    display: flex;
}
.duckdb-shell-prompt,
.duckdb-shell-cmd {
    color: #fff100;
}
.duckdb-shell-prompt {
    white-space: pre;
}
.duckdb-shell-sql {
    flex: 1;
    margin: 0;
    padding: 0;
    border: 0;
    outline: 0;
    resize: none;
    background: transparent;
    color: inherit;
    font: inherit;
}
.duckdb-shell-err {
    color: #ff6b6b;
}
.duckdb-shell-dim {
    color: #8b8b94;
}
.duckdb-shell[data-state='loading'] .duckdb-shell-line,
.duckdb-shell[data-state='failed'] .duckdb-shell-line {
    display: none;
}
`;

let sheet = null;

const pad = (number, width = 2) => String(number).padStart(width, '0');

// hh:mm:ss and the fraction, from microseconds
function clock(micros) {
    const sign = micros < 0n ? '-' : '';
    if (micros < 0n) micros = -micros;
    const seconds = micros / 1000000n;
    const fraction = pad(micros % 1000000n, 6).replace(/0+$/, '');
    const time = `${pad(seconds / 3600n)}:${pad((seconds / 60n) % 60n)}:${pad(seconds % 60n)}`;
    return sign + time + (fraction ? '.' + fraction : '');
}

// Arrow's getter reads the 16 bytes of a DuckDB interval as two values of 8, so months, days and
// nanoseconds come from the buffer
function interval(vector, row) {
    for (const data of vector.data) {
        if (row < data.length) {
            const [months, days, low, high] = data.values.subarray(4 * (data.offset + row));
            const micros = ((BigInt(high) << 32n) | BigInt(low >>> 0)) / 1000n;
            const parts = [];
            if (months) parts.push(`${months} months`);
            if (days) parts.push(`${days} days`);
            if (micros || parts.length === 0) parts.push(clock(micros));
            return parts.join(' ');
        }
        row -= data.length;
    }
}

// Arrow hands out timestamps and dates as milliseconds, times as microseconds, decimals as unscaled
// integers and nested values as objects
function format(value, type) {
    if (value == null) return 'NULL';
    const name = String(type);
    if (name.startsWith('Timestamp') || name.startsWith('Date')) {
        const micros = Math.round(Number(value) * 1000);
        if (!Number.isFinite(micros)) return String(value);
        const millis = Math.floor(micros / 1000);
        const iso = new Date(millis).toISOString();
        // Only Date32 is a calendar date: with castTimestampToDate the library sends timestamps as Date64
        if (name.startsWith('Date32')) return iso.slice(0, 10);
        const fraction = (iso.slice(20, 23) + pad(micros - millis * 1000, 3)).replace(/0+$/, '');
        const zone = name.includes(', ') ? '+00' : '';
        return `${iso.slice(0, 10)} ${iso.slice(11, 19)}${fraction ? '.' + fraction : ''}${zone}`;
    }
    if (name === 'Time64<MICROSECOND>') return clock(value);
    if (name.startsWith('Decimal')) {
        const digits = String(value)
            .replace('-', '')
            .padStart(type.scale + 1, '0');
        const point = digits.length - type.scale;
        const sign = String(value).startsWith('-') ? '-' : '';
        return sign + digits.slice(0, point) + (type.scale > 0 ? '.' + digits.slice(point) : '');
    }
    if (/^(FixedSize)?List</.test(name)) {
        return '[' + Array.from(value, item => format(item, type.children[0].type)).join(', ') + ']';
    }
    if (name.startsWith('Struct<')) {
        const fields = type.children.map(field => `'${field.name}': ${format(value[field.name], field.type)}`);
        return '{' + fields.join(', ') + '}';
    }
    if (name.startsWith('Map<')) {
        const [key, item] = type.children[0].type.children;
        const entries = Array.from(value, ([k, v]) => `${format(k, key.type)}=${format(v, item.type)}`);
        return '{' + entries.join(', ') + '}';
    }
    if (name.startsWith('Interval')) return '<interval>';
    if (value instanceof Uint8Array) {
        return Array.from(value, byte => '\\x' + byte.toString(16).padStart(2, '0')).join('');
    }
    return String(value);
}

function cell(vector, row, type) {
    let text;
    if (vector.get(row) == null) text = 'NULL';
    else if (String(type).startsWith('Interval')) text = interval(vector, row);
    else text = format(vector.get(row), type).replace(/\n/g, '\\n');
    return text.length > MAX_CELL ? text.slice(0, MAX_CELL - 1) + '…' : text;
}

function render(table) {
    const fields = table.schema.fields;
    if (fields.length === 0) return 'OK';
    const shown = Math.min(table.numRows, MAX_ROWS);
    const columns = fields.map((field, c) => {
        const vector = table.getChildAt(c);
        const cells = [field.name, String(field.type)];
        for (let r = 0; r < shown; r++) cells.push(cell(vector, r, field.type));
        return {
            cells,
            width: Math.max(...cells.map(cell => cell.length)),
            numeric: /^(Int\d|Uint|Float|Decimal)/.test(String(field.type)),
        };
    });
    const rule = (left, middle, right) =>
        left + columns.map(column => '─'.repeat(column.width + 2)).join(middle) + right;
    const row = r =>
        '│' +
        columns
            .map(({ cells, width, numeric }) =>
                r >= 2 && numeric ? ` ${cells[r].padStart(width)} ` : ` ${cells[r].padEnd(width)} `,
            )
            .join('│') +
        '│';
    const lines = [rule('┌', '┬', '┐'), row(0), row(1), rule('├', '┼', '┤')];
    for (let r = 0; r < shown; r++) lines.push(row(r + 2));
    lines.push(rule('└', '┴', '┘'));
    if (shown < table.numRows) lines.push(`the first ${shown} of ${table.numRows} rows`);
    return lines.join('\n');
}

export async function embed({ container, resolveDatabase }) {
    if (!sheet) {
        // A Content-Security-Policy without 'unsafe-inline' blocks a <style> element, but not a constructed sheet
        sheet = new CSSStyleSheet();
        sheet.replaceSync(STYLE);
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }
    container.classList.add('duckdb-shell');
    container.dataset.done = '0';
    container.innerHTML =
        '<pre class="duckdb-shell-out"></pre>' +
        '<div class="duckdb-shell-line"><span class="duckdb-shell-prompt"></span>' +
        '<textarea class="duckdb-shell-sql" rows="1" spellcheck="false" autocapitalize="off" autocomplete="off">' +
        '</textarea></div>';
    const out = container.querySelector('.duckdb-shell-out');
    const input = container.querySelector('.duckdb-shell-sql');
    container.querySelector('.duckdb-shell-prompt').textContent = PROMPT;

    function print(text, kind) {
        const line = document.createElement('span');
        if (kind) line.className = 'duckdb-shell-' + kind;
        line.textContent = text + '\n';
        out.append(line);
        container.scrollTop = container.scrollHeight;
    }

    let conn = null;
    let state;
    let done = 0;
    const history = [];
    let historyAt = 0;

    // The attributes only show the state: the host can write them, and a later embed() on the container replaces
    // these elements and takes the attributes over
    const current = () => out.parentNode === container;

    function setState(next) {
        state = next;
        input.readOnly = state !== 'ready';
        if (current()) container.dataset.state = state;
    }

    async function submit() {
        const sql = input.value.trim();
        if (!sql || state !== 'ready') return;
        history.push(sql);
        historyAt = history.length;
        input.value = '';
        input.rows = 1;
        setState('busy');
        print(PROMPT + sql.replace(/\n/g, '\n' + ' '.repeat(PROMPT.length)), 'cmd');
        if (sql.startsWith('.')) {
            print('Dot commands are not supported. This shell runs SQL only.', 'err');
        } else {
            const start = performance.now();
            try {
                const table = await conn.query(sql);
                print(render(table));
                const rows = table.numRows === 1 ? '1 row' : `${table.numRows} rows`;
                print(`${rows}, ${Math.round(performance.now() - start)} ms`, 'dim');
            } catch (error) {
                print(String(error?.message ?? error), 'err');
            }
        }
        done += 1;
        if (current()) container.dataset.done = String(done);
        setState('ready');
    }

    input.addEventListener('input', () => {
        input.rows = input.value.split('\n').length;
    });
    input.addEventListener('keydown', event => {
        const before = input.value.slice(0, input.selectionStart);
        const after = input.value.slice(input.selectionEnd);
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            submit();
        } else if (event.key === 'ArrowUp' && !before.includes('\n') && historyAt > 0) {
            event.preventDefault();
            input.value = history[--historyAt];
            input.rows = input.value.split('\n').length;
        } else if (event.key === 'ArrowDown' && !after.includes('\n') && historyAt < history.length) {
            event.preventDefault();
            input.value = history[++historyAt] ?? '';
            input.rows = input.value.split('\n').length;
        }
    });
    container.addEventListener('mouseup', () => {
        if (!getSelection().toString()) input.focus();
    });

    setState('loading');
    try {
        print('Loading DuckDB-Wasm ...', 'dim');
        const db = await resolveDatabase();
        conn = await db.connect();
        const platform = (await conn.query('PRAGMA platform')).getChildAt(0).get(0);
        out.textContent = '';
        print(`DuckDB ${await db.getVersion()} (${platform})`);
        print('Enter runs the input, Shift+Enter adds a line. SQL only, no dot commands.\n', 'dim');
        setState('ready');
    } catch (error) {
        print(String(error?.message ?? error), 'err');
        setState('failed');
        throw error;
    }
    return { print, focus: () => input.focus() };
}
