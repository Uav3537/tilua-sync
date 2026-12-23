/** What Rojo's default sync rules make of a file, by its name. */

export type FileKind =
    | { kind: "script"; script: string; suffix: string }
    | { kind: "text" | "csv" | "json" | "toml" | "yaml" | "jsonModel" | "rbxm" | "project" | "ignore"; suffix: string }

/** First match wins, as in Rojo: the longer names before the ones inside them. */
const DEFAULT_RULES: readonly [RegExp, FileKind][] = [
    ...["server", "client", "plugin"].flatMap((script): [RegExp, FileKind][] => [
        [new RegExp(`\\.${script}\\.luau$`), { kind: "script", script, suffix: `.${script}.luau` }],
        [new RegExp(`\\.${script}\\.lua$`), { kind: "script", script, suffix: `.${script}.lua` }],
    ]),
    [/\.luau$/, { kind: "script", script: "module", suffix: ".luau" }],
    [/\.lua$/, { kind: "script", script: "module", suffix: ".lua" }],
    [/\.project\.json$/, { kind: "project", suffix: ".project.json" }],
    [/\.project\.jsonc$/, { kind: "project", suffix: ".project.jsonc" }],
    [/\.model\.json$/, { kind: "jsonModel", suffix: ".model.json" }],
    [/\.model\.jsonc$/, { kind: "jsonModel", suffix: ".model.jsonc" }],
    [/\.meta\.jsonc?$/, { kind: "ignore", suffix: "" }],
    [/\.json$/, { kind: "json", suffix: ".json" }],
    [/\.jsonc$/, { kind: "json", suffix: ".jsonc" }],
    [/\.toml$/, { kind: "toml", suffix: ".toml" }],
    [/\.ya?ml$/, { kind: "yaml", suffix: "" }],
    [/\.csv$/, { kind: "csv", suffix: ".csv" }],
    [/\.txt$/, { kind: "text", suffix: ".txt" }],
    [/\.rbxmx?$/, { kind: "rbxm", suffix: "" }],
]

/** The suffix of a rule whose own name does not say it, as `.yaml` or `.yml`. */
function kindSuffix(file: string, kind: FileKind): string {
    return kind.suffix || file.slice(file.lastIndexOf("."))
}

/** `use` in a project's `syncRules`. */
export function kindOfRule(use: string): FileKind | undefined {
    const script: Record<string, string> = {
        luau: "module", lua: "module", moduleScript: "module", serverScript: "server", clientScript: "client",
        pluginScript: "plugin", localScript: "local", legacyScript: "legacy",
    }
    if (script[use]) return { kind: "script", script: script[use], suffix: "" }
    const other: Record<string, FileKind["kind"]> = {
        text: "text", csv: "csv", json: "json", toml: "toml", yaml: "yaml", jsonModel: "jsonModel",
        rbxm: "rbxm", rbxmx: "rbxm", project: "project", ignore: "ignore",
    }
    const kind = other[use]
    return kind ? ({ kind, suffix: "" } as FileKind) : undefined
}

/** What the file `name` at `path` is, a project's own rules first. */
export function fileKind(
    name: string,
    path: string,
    rules: readonly { kind: FileKind; suffix: string; matches: (path: string) => boolean }[],
): FileKind | undefined {
    for (const rule of rules) {
        if (rule.matches(path)) return { ...rule.kind, suffix: rule.suffix || kindSuffix(name, rule.kind) }
    }
    for (const [pattern, kind] of DEFAULT_RULES) {
        if (pattern.test(name)) return { ...kind, suffix: kindSuffix(name, kind) }
    }
    return undefined
}

/** A value as the Luau module that returns it, as Rojo makes of a `.json`. */
export function toLuauModule(value: unknown): string {
    return `return ${toLuau(value, "")}\n`
}

function luauString(text: string): string {
    const body = text.replace(/[\\"\u0000-\u001f\u007f]/g, char => {
        if (char === "\\") return "\\\\"
        if (char === '"') return '\\"'
        if (char === "\n") return "\\n"
        if (char === "\r") return "\\r"
        if (char === "\t") return "\\t"
        return `\\${String(char.charCodeAt(0)).padStart(3, "0")}`
    })
    return `"${body}"`
}

function toLuau(value: unknown, indent: string): string {
    if (value === null || value === undefined) return "nil"
    if (typeof value === "string") return luauString(value)
    if (typeof value === "number" || typeof value === "boolean") return String(value)
    if (typeof value === "bigint") return String(value)
    if (value instanceof Date) return luauString(value.toISOString())
    const inner = `${indent}    `
    if (Array.isArray(value)) {
        if (!value.length) return "{}"
        return `{\n${value.map(item => `${inner}${toLuau(item, inner)},`).join("\n")}\n${indent}}`
    }
    const entries = Object.entries(value as Record<string, unknown>)
    if (!entries.length) return "{}"
    const keyOf = (key: string): string => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !RESERVED.has(key) ? key : `[${luauString(key)}]`)
    return `{\n${entries.map(([key, item]) => `${inner}${keyOf(key)} = ${toLuau(item, inner)},`).join("\n")}\n${indent}}`
}

const RESERVED = new Set([
    "and", "break", "do", "else", "elseif", "end", "false", "for", "function", "if", "in", "local", "nil", "not", "or",
    "repeat", "return", "then", "true", "until", "while",
])

/** A `.csv` of a localization table as `SetEntries` takes it: `Key`, `Source`,
 *  `Context` and `Example` columns, and one for each locale. */
export function parseCsv(text: string): Record<string, unknown>[] {
    const rows = csvRows(text)
    const header = rows.shift()
    if (!header) return []
    const entries: Record<string, unknown>[] = []
    for (const row of rows) {
        const entry: Record<string, unknown> = {}
        const values: Record<string, string> = {}
        header.forEach((column, index) => {
            const cell = row[index] ?? ""
            if (!cell) return
            if (column === "Key" || column === "Source" || column === "Context" || column === "Example") entry[column] = cell
            else if (column) values[column] = cell
        })
        if (entry.Key === undefined && entry.Source === undefined) continue
        entries.push({ ...entry, Values: values })
    }
    return entries
}

function csvRows(text: string): string[][] {
    const rows: string[][] = []
    let row: string[] = []
    let cell = ""
    let quoted = false
    for (let i = 0; i < text.length; i++) {
        const char = text[i]
        if (quoted) {
            if (char !== '"') cell += char
            else if (text[i + 1] === '"') {
                cell += '"'
                i++
            } else quoted = false
        } else if (char === '"') quoted = true
        else if (char === ",") {
            row.push(cell)
            cell = ""
        } else if (char === "\n" || char === "\r") {
            if (char === "\r" && text[i + 1] === "\n") i++
            row.push(cell)
            cell = ""
            if (row.some(Boolean)) rows.push(row)
            row = []
        } else cell += char
    }
    row.push(cell)
    if (row.some(Boolean)) rows.push(row)
    return rows
}
