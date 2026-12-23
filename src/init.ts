/**
 * `tilua-sync init`: this folder, ready for `connect`. Whatever is already here
 * stays: a Rojo project is kept as it is, and its `$path`s say what `src` is.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { installPlugin } from "./plugin.js"
import { readProject } from "./project.js"
import { SOURCE_MAP } from "./sourcemap.js"
import { hasCompiler, readTiluaConfig } from "./tilua.js"


const PROJECT_FOLDERS = ["shared", "server", "client"]

function run(command: string, folder: string): void {
    const result = spawnSync(command, { cwd: folder, stdio: "inherit", shell: true })
    if (result.status !== 0) throw new Error(`\`${command}\` failed`)
}

/** The folder a project's `$path`s share. */
function sharedFolder(project: string): string {
    const paths: string[][] = []
    const walk = (node: unknown): void => {
        if (!node || typeof node !== "object") return
        const path = (node as { $path?: string | { optional?: string } }).$path
        const named = typeof path === "string" ? path : path?.optional
        if (named !== undefined) paths.push(named.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "").split("/"))
        for (const [key, child] of Object.entries(node)) if (!key.startsWith("$")) walk(child)
    }
    walk(readProject(project).tree)
    const shared: string[] = []
    for (let i = 0; paths.length && paths.every(parts => parts.length > i && parts[i] === paths[0][i]); i++) shared.push(paths[0][i])
    if (paths.length === 1 && /\.\w+$/.test(shared.at(-1) ?? "")) shared.pop()
    return shared.join("/") || "."
}

export function init(folder: string): void {
    const name = basename(folder).toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
    const pkg = join(folder, "package.json")
    if (!existsSync(pkg)) {
        writeFileSync(pkg, `${JSON.stringify({ name, private: true }, null, 2)}\n`)
        console.log("package.json: created")
    }

    const project = join(folder, "default.project.json")
    if (!existsSync(project)) {
        const tree = {
            $className: "DataModel",
            ReplicatedStorage: { Shared: { $path: "src/shared" } },
            ServerScriptService: { Server: { $path: "src/server" } },
            StarterPlayer: { StarterPlayerScripts: { Client: { $path: "src/client" } } },
        }
        writeFileSync(project, `${JSON.stringify({ name: basename(folder), tree }, null, 2)}\n`)
        console.log("default.project.json: created")
        for (const part of PROJECT_FOLDERS) mkdirSync(join(folder, "src", part), { recursive: true })
    }

    const installed = JSON.parse(readFileSync(pkg, "utf8")) as Record<string, Record<string, string> | undefined>
    const has = (name: string): boolean => Boolean(installed.dependencies?.[name] ?? installed.devDependencies?.[name])
    const missing = ["@tilua/compiler", "@tilua-types/roblox"].filter(name => !has(name))
    if (missing.length) run(`npm i -D ${missing.join(" ")}`, folder)
    else if (!hasCompiler(folder)) run("npm i", folder)

    if (!readTiluaConfig(folder)) {
        // No `outDir`: what is compiled stays in memory, and each file's place
        // is the one its `.tilua` has.
        const options = { types: ["roblox"], output: "files", rootDir: sharedFolder(project), sourceMap: SOURCE_MAP }
        writeFileSync(join(folder, "tilua.config.json"), `${JSON.stringify(options, null, 4)}\n`)
        console.log(`tilua.config.json: compiles ${options.rootDir}`)
    }
    const config = readTiluaConfig(folder)!
    if (!config.sourceMap) {
        // In the text, so a config's comments stay.
        const text = readFileSync(config.file, "utf8")
        writeFileSync(config.file, text.replace("{", `{\n    "sourceMap": "${SOURCE_MAP}",`))
        console.log(`${basename(config.file)}: "sourceMap": "${SOURCE_MAP}"`)
    }

    // `tilua` is the project's compiler; this package is `tilua-sync`.
    const manifest = JSON.parse(readFileSync(pkg, "utf8")) as { scripts?: Record<string, string> }
    if (manifest.scripts?.dev === undefined) {
        manifest.scripts = { ...manifest.scripts, dev: "tilua-sync connect" }
        writeFileSync(pkg, `${JSON.stringify(manifest, null, 2)}\n`)
        console.log("package.json: \"dev\" runs connect")
    } else if (!manifest.scripts.dev.includes("tilua-sync connect")) {
        console.log("package.json: \"dev\" is already something else, and stays: run `tilua-sync connect`")
    }

    if (!manifest.scripts?.publish) {
        manifest.scripts = { ...manifest.scripts, publish: "tilua-sync publish" }
        writeFileSync(pkg, `${JSON.stringify(manifest, null, 2)}\n`)
        console.log("package.json: \"publish\" builds for production and publishes the place")
    }

    const ignore = join(folder, ".gitignore")
    const ignored = existsSync(ignore) ? readFileSync(ignore, "utf8") : ""
    const lines = ignored.split(/\r?\n/).map(line => line.trim())
    const add = ["node_modules", ".tilua"].filter(line => !lines.includes(line) && !lines.includes(`/${line}`))
    if (add.length) writeFileSync(ignore, `${ignored}${ignored && !ignored.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`)

    const result = installPlugin()
    console.log(result === "updated" ? "Studio plugin: installed, restart Studio to load it" : "Studio plugin: up to date")
    console.log("Next: put your files in src, then run `tilua-sync connect`.")
}
