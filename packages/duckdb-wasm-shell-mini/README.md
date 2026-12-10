# @duckdb/duckdb-wasm-shell-mini

A SQL shell for [@duckdb/duckdb-wasm](https://www.npmjs.com/package/@duckdb/duckdb-wasm) that a page draws into one of its own elements. It sends the SQL you type to an `AsyncDuckDB` that the page creates, and prints the result as a table. It runs SQL only and has no dot commands. The package is one ES module without dependencies.

## Usage

```shell
npm install @duckdb/duckdb-wasm @duckdb/duckdb-wasm-shell-mini
```

```html
<div id="shell" style="height: 400px"></div>
```

```js
import * as duckdb from '@duckdb/duckdb-wasm';
import { embed } from '@duckdb/duckdb-wasm-shell-mini';

const shell = await embed({
    container: document.getElementById('shell'),
    resolveDatabase: async () => {
        const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
        const workerUrl = URL.createObjectURL(
            new Blob([`importScripts("${bundle.mainWorker}");`], { type: 'text/javascript' }),
        );
        const db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(), new Worker(workerUrl));
        await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
        URL.revokeObjectURL(workerUrl);
        return db;
    },
});
shell.print('Try: SELECT 42 AS answer');
```

`resolveDatabase` returns the instantiated database. The example loads it from jsDelivr; the [README of @duckdb/duckdb-wasm](https://github.com/duckdb/duckdb-wasm/tree/main/packages/duckdb-wasm#instantiation) lists the other ways. Register files, load extensions or create tables in this function before you return the database.

`embed()` resolves when the prompt is ready. If `resolveDatabase` fails, the shell prints the error and `embed()` rejects with it. The result has two functions:

- `print(text, kind)` adds a line to the output. `kind` is optional: `'err'` for the error colour, `'dim'` for the dimmed one.
- `focus()` moves the keyboard focus to the prompt. The shell does not take the focus when it starts.

The shell replaces the content of the container and scrolls inside it, so give the container a height. The container gets the class `duckdb-shell`, and the attribute `data-state` with `loading`, `ready`, `busy` or `failed`. To change the font or the colours, write a rule with a selector that is more specific than one class, such as the id of the container.

## Development

`shell/index.html` in the repository embeds this module on the engine built from the checkout. `make serve` builds and opens it, and `make shell_check` checks it in headless Chrome; see section 4 of the [local development guide](https://github.com/duckdb/duckdb-wasm/blob/main/docs/local_development_guide.md).
