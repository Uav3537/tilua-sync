/**
 * One build, in a thread of its own. The compiler keeps state between builds in
 * one process, and a second build's output differs from the first's: a thread
 * has its own copy of every module, so each build is what `tilua` itself makes.
 *
 * With `script`, that file is bundled alone, as `"single"`: what
 * `tilua-sync run` sends to Studio.
 */
import { parentPort, workerData } from "node:worker_threads"

/** What a build is for: Studio alone, or players. */
type BuildType = "developing" | "production"

interface Job {
    /** The compiler's module, as a URL. */
    compiler: string
    root: string
    config: string
    typeCheck: boolean
    outDir: string | undefined
    type: BuildType
    script?: string
}

interface Bundled {
    code?: string
    /** What it was built as; a compiler from before build types says nothing, and builds for production. */
    type?: BuildType
    files: { path: string; code: string; lines?: Map<number, { file: string; line: number }> }[]
    diagnostics: { file: string; line: number; column: number; message: string; severity?: string }[]
}

interface BundleOptions {
    root: string
    config: string
    output: "files" | "single"
    typeCheck: boolean
    type: BuildType
    entry?: string
    outDir?: string
}

const { compiler: url, root, config, typeCheck, outDir, type, script } = workerData as Job
const compiler = await import(url) as {
    bundle(options: BundleOptions): Promise<Bundled>
    WRITTEN_BY_TILUA: string
}
const result = script !== undefined
    ? await compiler.bundle({ root, config, output: "single", typeCheck, type, entry: script })
    : await compiler.bundle({ root, config, output: "files", typeCheck, type, ...(outDir !== undefined ? { outDir } : {}) })
parentPort!.postMessage({
    compiled: result.code !== undefined,
    code: result.code,
    type: result.type,
    files: result.files.map(({ path, code, lines }) => ({ path, code, lines })),
    diagnostics: result.diagnostics.map(({ file, line, column, message, severity }) => ({ file, line, column, message, severity })),
    marker: compiler.WRITTEN_BY_TILUA,
})
