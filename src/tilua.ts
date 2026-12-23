import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"
import JSON5 from "json5"
import { projectPaths } from "./project.js"

export interface TiluaConfig {
    file: string
    rootDir: string
    outDir: string
    sourceMap: string | undefined
}

export const isInside = (folder: string, path: string): boolean => {
    const below = relative(folder, path)
    return below === "" || (!below.startsWith("..") && !isAbsolute(below))
}

/** The tilua config in `folder`, if there is one. */
export function readTiluaConfig(folder: string): TiluaConfig | undefined {
    for (const name of ["tilua.config.json", "tilua.config.jsonc"]) {
        const file = join(folder, name)
        if (!existsSync(file)) continue
        const options = JSON5.parse(readFileSync(file, "utf8")) as { rootDir?: string; outDir?: string; sourceMap?: string }
        const rootDir = resolve(folder, options.rootDir ?? ".")
        return { file, rootDir, outDir: options.outDir !== undefined ? resolve(folder, options.outDir) : rootDir, sourceMap: options.sourceMap }
    }
    return undefined
}

/** Is there anything to compile? With nothing, tilua stops with an error. */
export function hasTilua(rootDir: string): boolean {
    if (!existsSync(rootDir)) return false
    return readdirSync(rootDir, { recursive: true, encoding: "utf8" })
        .some(path => path.endsWith(".tilua") && !path.endsWith(".d.tilua") && !path.split(/[\\/]/).includes("node_modules"))
}

/** What a build is for: `developing` runs in Studio alone, with what protects a
 *  live game left out; `production` is what players get. */
export type BuildType = "developing" | "production"

/** What a build in `compile-worker.ts` sends back. */
interface Built {
    compiled: boolean
    /** With a script: its bundle. */
    code?: string
    /** What it was built as; nothing from a compiler from before build types. */
    type?: BuildType
    files: { path: string; code: string; lines?: Map<number, { file: string; line: number }> }[]
    diagnostics: { file: string; line: number; column: number; message: string; severity?: string }[]
    marker: string
}

export function hasCompiler(folder: string): boolean {
    return existsSync(join(folder, "node_modules", "@tilua", "compiler", "package.json"))
}

/** The project's own compiler: the types it builds with are the project's too.
 *  Its ES build, since a type library's lowering is an ES module. */
function compilerEntry(folder: string): string {
    const entry = createRequire(join(folder, "package.json")).resolve("@tilua/compiler")
    return pathToFileURL(join(dirname(entry), "index.js")).href
}

function build(folder: string, config: TiluaConfig, typeCheck: boolean, type: BuildType, outDir: string | undefined, script?: string): Promise<Built> {
    return new Promise((done, fail) => {
        const worker = new Worker(new URL("./compile-worker.js", import.meta.url), {
            workerData: { compiler: compilerEntry(folder), root: folder, config: config.file, typeCheck, type, outDir, script },
        })
        worker.once("message", done)
        worker.once("error", fail)
    })
}

/** Compiles the project to memory: each file's code by the path it would have
 *  been written to, beside its `.tilua`. Nothing reaches the disk. */
export class Compiler {
    /** Where each line of the last files compiled was written, by the path
     *  of the file: what a compiler from before it says nothing of. */
    lines: ReadonlyMap<string, ReadonlyMap<number, { file: string; line: number }>> = new Map()

    /** What the last build was made as, which is not what was asked for when the
     *  project's compiler is from before build types. */
    built: BuildType = "production"

    constructor(private readonly folder: string, private readonly config: TiluaConfig, private readonly project: string,
        /** What the next build is made as. */
        public type: BuildType) {}

    /** Where the compiler is told the files go, for a Rojo project to place
     *  them: `outDir` when the project reads it, else `rootDir`, which is then
     *  what the project reads — the files are synced from there either way.
     *  The type check still takes `outDir` from the config, as the sourcemap
     *  lists it. */
    private placedIn(): string | undefined {
        const { config } = this
        if (config.outDir === config.rootDir) return undefined
        let paths: string[]
        try {
            paths = projectPaths(this.project)
        } catch {
            return undefined
        }
        return paths.some(path => isInside(config.outDir, path)) ? undefined : config.rootDir
    }

    /** The files, or `undefined` when a module could not be compiled. Type
     *  errors are reported, and the code is still there. */
    async compile(typeCheck: boolean, report: (line: string) => void): Promise<Map<string, string> | undefined> {
        const { folder, config } = this
        const result = await build(folder, config, typeCheck, this.type, this.placedIn())
        this.built = result.type ?? "production"
        for (const d of result.diagnostics) {
            report(`${relative(folder, d.file) || "."}:${d.line}:${d.column} ${d.severity === "warning" ? "warning: " : ""}${d.message}`)
        }
        if (!result.compiled) return undefined
        const files = new Map(result.files.map(file => [join(config.rootDir, file.path), file.code]))
        this.lines = new Map(result.files.flatMap(file => (file.lines ? [[join(config.rootDir, file.path), file.lines]] : [])))
        // A `.luau` beside its `.tilua` is someone's: the compiled one would hide it.
        let clash = false
        for (const path of files.keys()) {
            if (!existsSync(path) || isWrittenByTilua(path, result.marker)) continue
            report(`${relative(folder, path)}: a .tilua compiles to the same file — rename or remove one of them`)
            clash = true
        }
        return clash ? undefined : files
    }
}

/** The last line of every file the `tilua` command writes (`WRITTEN_BY_TILUA`). */
function isWrittenByTilua(path: string, marker: string): boolean {
    const text = readFileSync(path, "utf8").trimEnd()
    return text.slice(text.lastIndexOf("\n") + 1).startsWith(marker)
}

/** `file` and what it imports, as one bundle that runs: what `tilua-sync run`
 *  sends. Every problem is reported; the code is `undefined` when it could not
 *  be compiled, or when `typeCheck` found an error. */
export async function compileScript(folder: string, config: TiluaConfig, file: string, typeCheck: boolean,
    report: (line: string) => void): Promise<string | undefined> {
    const result = await build(folder, config, typeCheck, "developing", undefined, file)
    for (const d of result.diagnostics) {
        report(`${relative(folder, d.file) || "."}:${d.line}:${d.column} ${d.severity === "warning" ? "warning: " : ""}${d.message}`)
    }
    if (!result.compiled || result.diagnostics.some(d => d.severity !== "warning")) return undefined
    return result.code
}
