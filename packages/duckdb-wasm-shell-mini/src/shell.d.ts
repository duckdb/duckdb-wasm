/** What the shell calls on the `AsyncDuckDB` of `@duckdb/duckdb-wasm` */
export interface ShellDatabase {
    connect(): Promise<{ query(text: string): Promise<unknown> }>;
    getVersion(): Promise<string>;
}

export interface ShellProps {
    /** The shell replaces the content of this element and scrolls inside it, so give it a height */
    container: HTMLElement;
    /** Returns the instantiated database. The shell opens one connection on it. */
    resolveDatabase: () => Promise<ShellDatabase>;
}

export interface Shell {
    /** Appends a line to the output, as an error or in a dimmed colour when `kind` says so */
    print(text: string, kind?: 'err' | 'dim'): void;
    /** Moves the keyboard focus to the prompt. The shell does not take the focus when it starts. */
    focus(): void;
}

/**
 * Draws a SQL shell into `container` and resolves when the prompt is ready. If `resolveDatabase` fails, the
 * shell prints the error and the promise rejects with it.
 */
export function embed(props: ShellProps): Promise<Shell>;
