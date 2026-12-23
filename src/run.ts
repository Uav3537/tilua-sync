/**
 * `tilua-sync run`: a script run in the Studio place `connect` is syncing,
 * and what it printed and returned.
 *
 * The plugin puts the script in a ModuleScript in ServerStorage, `require`s
 * it and takes it out again: `print` and `warn` are its own, handed to the
 * script in place of Roblox's, so what it prints comes back here. So is
 * `require`: each module the script requires is copied, run and taken out
 * again, so nothing stays in Roblox's cache of modules, and every run reads
 * them as Studio has them now. In a play test the script runs in the game's
 * own VM instead, by a Script the plugin puts there, so `require` is the
 * game's and its cache is shared with the game's scripts.
 *
 * A `.tilua` is bundled with what it imports, as `"single"`, by the
 * project's own compiler; a `.luau` and `-e` are sent as they are. Either
 * way it is the body of a function, so a `return` at its end is what it
 * answers, and line 1 of the file is line 1 of an error.
 */
import { existsSync, readFileSync } from "node:fs"
import { extname, relative, resolve } from "node:path"
import { ask } from "./client.js"
import { present, save, type Piece } from "./output.js"
import type { RunContext, RunRequest } from "./server.js"
import { compileScript, hasCompiler, readTiluaConfig } from "./tilua.js"

export interface RunOptions {
    /** A `.luau`, `.lua` or `.tilua` file. */
    file?: string
    /** Luau, from `-e`. */
    code?: string
    json: boolean
    /** Print all of it, however long. */
    full: boolean
    /** Seconds. */
    timeout: number
    typeCheck: boolean
    /** What the script gets as `...`. */
    args: string[]
    /** Which DataModel it runs in: the edit one, or a play test's server or client. */
    context: RunContext
    /** The client of this player, when the test has several. */
    player?: string
}

/** A value as the plugin sends it: JSON, with `{ "$type": "nil" }` for nil. */
type Data = unknown

/** What the plugin answers. */
interface Ran {
    ok: boolean
    output: { kind: "print" | "warn"; text: string }[]
    /** What it returned, as data, and as text. */
    values: Data[]
    texts: string[]
    error?: { message: string; traceback: string }
}

/** Run it, show what it did, and answer the exit code. */
export async function run(folder: string, options: RunOptions): Promise<number> {
    const script = await scriptOf(folder, options)
    if (script === undefined) return 1

    const body: RunRequest = {
        ...script,
        args: options.args,
        timeout: options.timeout,
        ...(options.context !== "edit" && { context: options.context }),
        ...(options.player && { player: options.player }),
    }
    const ran = await ask<Ran>(folder, "/api/run", {
        method: "POST",
        body: JSON.stringify(body),
        // It may wait for a script sent before it as long as it may run itself.
        seconds: options.timeout * 2 + 30,
    })
    if (options.json) {
        const values = (ran.values ?? []).map(withNull)
        const answer = { ok: ran.ok, output: ran.output ?? [], values, error: ran.error ?? null }
        const short = options.full ? values : values.map(value => shorten(value, 0))
        const whole = JSON.stringify(answer)
        const cut = JSON.stringify(short) !== JSON.stringify(values)
        const file = cut ? save(folder, "run", `${whole}\n`, "json") : undefined
        process.stdout.write(`${file === undefined ? whole : JSON.stringify({ ...answer, values: short, fullOutput: file })}\n`)
    } else {
        const pieces: Piece[] = (ran.output ?? []).map(record => ({ to: record.kind === "warn" ? "stderr" : "stdout", text: `${record.text}\n` }))
        if (ran.texts?.length) pieces.push({ to: "stdout", text: `${ran.texts.join("\t")}\n` })
        // By itself, so that it is seen however much was printed before it.
        const error: Piece[] = ran.ok || !ran.error ? [] : [{
            to: "stderr",
            text: `${ran.error.message}\n${ran.error.traceback ? `${ran.error.traceback.replace(/\n+$/, "")}\n` : ""}`,
        }]
        for (const part of [pieces, error]) present(folder, part, { command: "run", full: options.full, preview: "start" })
    }
    return ran.ok ? 0 : 1
}

/** What is sent: the Luau, and the name its errors give it. */
async function scriptOf(folder: string, options: RunOptions): Promise<{ name: string; source: string; mapped?: boolean } | undefined> {
    if (options.code !== undefined) return { name: "-e", source: options.code }
    const file = resolve(options.file!)
    if (!existsSync(file)) {
        console.error(`${options.file}: no such file`)
        return undefined
    }
    const name = relative(folder, file).replace(/\\/g, "/") || options.file!
    const extension = extname(file)
    if (extension === ".luau" || extension === ".lua") return { name, source: readFileSync(file, "utf8") }
    if (extension !== ".tilua") {
        console.error(`${options.file}: run a .luau, .lua or .tilua file`)
        return undefined
    }
    const config = readTiluaConfig(folder)
    if (!config || !hasCompiler(folder)) {
        console.error(`${options.file}: a .tilua needs this folder's tilua.config.json and @tilua/compiler: run \`tilua-sync init\``)
        return undefined
    }
    const said: Piece[] = []
    const code = await compileScript(folder, config, file, options.typeCheck, line => said.push({ to: "stderr", text: `${line}\n` }))
    present(folder, said, { command: "run", full: options.full || options.json, preview: "start" })
    if (code === undefined) {
        console.error(`${name}: not run`)
        return undefined
    }
    return { name, source: code, mapped: true }
}

/** How many entries of a table `--json` prints, and how deep. */
const JSON_ENTRIES = 200
const JSON_DEPTH = 8

/** `value` with its long tables cut: the file has the rest. */
function shorten(value: Data, depth: number): Data {
    if (!value || typeof value !== "object") return value
    // A Roblox value: not a table.
    if (!Array.isArray(value) && "$type" in value) return value
    if (depth >= JSON_DEPTH) return { $type: "table", value: "{...}" }
    if (Array.isArray(value)) return value.slice(0, JSON_ENTRIES).map(item => shorten(item, depth + 1))
    return Object.fromEntries(Object.entries(value).slice(0, JSON_ENTRIES).map(([key, item]) => [key, shorten(item, depth + 1)]))
}

/** `{ "$type": "nil" }` is how the plugin sends nil, which JSON calls null. */
function withNull(value: Data): Data {
    if (Array.isArray(value)) return value.map(withNull)
    if (value && typeof value === "object") {
        const entries = Object.entries(value)
        if (entries.length === 1 && (value as { $type?: unknown }).$type === "nil") return null
        return Object.fromEntries(entries.map(([key, inner]) => [key, withNull(inner)]))
    }
    return value
}
