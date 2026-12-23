/**
 * `tilua-sync connect`: compile, serve, and keep both going. The code lives in
 * memory: the compiler hands over each file, the project's tree is read with
 * those in place of files, and the plugin puts it in Studio. Nothing is built
 * on disk. Studio's own tree comes back into the sourcemap.
 */
import { randomBytes } from "node:crypto"
import { existsSync, readdirSync, statSync, watch } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { installPlugin } from "./plugin.js"
import { placeMapper } from "./places.js"
import { buildProject, type BuiltProject, type InstanceNode } from "./project.js"
import { forgetConnection, writeConnection } from "./client.js"
import { readPlace, writePlace } from "./place.js"
import { FIRST_PORT, PORT_COUNT, SyncServer } from "./server.js"
import type { Published } from "./publish.js"
import { SOURCE_MAP, SourceMap, toMapNode } from "./sourcemap.js"
import { PressUnknown, publishOutcome, studioControl, type StudioControl } from "./studio-window.js"
import { Compiler, hasCompiler, hasTilua, isInside, readTiluaConfig, type BuildType } from "./tilua.js"

const time = (): string => new Date().toLocaleTimeString()
const log = (message: string): void => console.log(`[${time()}] ${message}`)

/** In Team Create it is Roblox's server that publishes its own copy of the
 *  place, and nothing says when it has got what was synced: this is how long it is given. */
const REPLICATE_MS = 3_000

export interface PublishRequest {
    typeCheck: boolean
    /** Seconds each step in Studio may take. */
    timeout: number
}

export interface Serving {
    /** Publish a production build. `wait`: seconds to wait for a place to connect. */
    publish(request: PublishRequest, wait?: number): Promise<Published>
    close(): void
}

const isError = (line: string): boolean => !/:\d+:\d+ warning: /.test(line)
const sleep = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms))

export async function connect(folder: string, wantedPort: number | undefined, type: BuildType = "developing",
    control: StudioControl = studioControl): Promise<Serving> {
    const file = join(folder, "default.project.json")
    if (!existsSync(file)) throw new Error("No default.project.json here: run `tilua-sync init` first")

    const pluginResult = installPlugin()
    if (pluginResult === "updated") console.log("The Studio plugin was installed or updated: restart Studio to load it")

    const config = readTiluaConfig(folder)
    if (config && !hasCompiler(folder)) throw new Error(`${config.file} is here but @tilua/compiler is not installed: run \`tilua-sync init\``)
    if (config && !config.sourceMap) console.log(`warning: ${config.file} names no "sourceMap": add "sourceMap": "${SOURCE_MAP}" for Studio's instances to be typed`)
    const compiler = config && new Compiler(folder, config, file, type)
    const mapPath = config?.sourceMap ? resolve(folder, config.sourceMap) : join(folder, SOURCE_MAP)
    const sourceMap = new SourceMap(mapPath)

    let compiled: ReadonlyMap<string, string> = new Map()
    /** A project set up for Rojo reads `outDir`, which here is `rootDir` and what is compiled. */
    const read = (): BuiltProject => buildProject(file, {
        overlay: compiled,
        redirect: path => (config && isInside(config.outDir, path) ? join(config.rootDir, relative(config.outDir, path)) : path),
    })
    // A sourcemap's paths are from its own folder.
    const mapOf = (root: InstanceNode) => toMapNode(root, dirname(mapPath), path =>
        (config && isInside(config.rootDir, path) ? join(config.outDir, relative(config.rootDir, path)) : path))
    /** What the compiler said the last time. */
    let said: string[] = []
    const compile = async (typeCheck: boolean): Promise<boolean> => {
        said = []
        if (!compiler || !hasTilua(config.rootDir)) {
            compiled = new Map()
            return true
        }
        const files = await compiler.compile(typeCheck, line => {
            said.push(line)
            console.error(line)
        })
        if (files) compiled = files
        return files !== undefined
    }

    // A first pass for the tree, so the check sees every file in the sourcemap.
    const startedAt = Date.now()
    if (compiler) log(`building for ${type === "developing" ? "Studio (developing)" : "production"}`)
    if (!(await compile(false))) throw new Error("Not syncing: the project does not compile")
    let built = read()
    sourceMap.setProject(mapOf(built.root))
    if (compiler) {
        await compile(true)
        built = read()
        sourceMap.setProject(mapOf(built.root))
    }
    // A `$path` that is not there reads as empty, and would empty Studio.
    if (built.warnings.length) throw new Error(`Not syncing: ${built.warnings.join("; ")}`)

    // What is in Studio is what a publish from it puts live.
    if (compiler && compiled.size) {
        if (compiler.built !== type) console.log("warning: this project's @tilua/compiler is from before build types, so this is a production build: update it for a developing one")
        else if (type === "developing") console.log("This is a developing build, for Studio alone: publish the place with `tilua-sync publish`, which builds for production first")
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
        clearTimeout(timer)
        // An editor or a checkout writes a burst of files: wait for the end of it.
        timer = setTimeout(() => {
            timer = undefined
            void refresh()
        }, 150)
    }

    // What `status` shows: when the last build ended, and why Studio did not get it.
    const state = { at: Date.now(), ok: true, problems: [] as string[], diagnostics: said, ...(compiler && { type: compiler.built }) }
    /** When the last build began to read the files. */
    let readFrom = startedAt
    let running = false
    let again = false
    /** `publish` has Studio: what changes on disk is built once it is done. */
    let paused = false
    let closed = false
    const written = new Set([mapPath, join(dirname(mapPath), "sourcemap.studio.json")])
    const watchedFiles = (): string[] => [
        ...(config ? [config.file, config.rootDir] : []),
        file, ...built.projects, ...built.paths,
    ]
    let mapper: { root: InstanceNode; lines: unknown; map: (text: string) => string } | undefined
    const mapText = (text: string): string => {
        const lines = compiler?.lines ?? new Map()
        if (mapper?.root !== built.root || mapper.lines !== lines) mapper = { root: built.root, lines, map: placeMapper(built.root, lines) }
        return mapper.map(text)
    }

    // What `tilua-sync run` shows to have Studio run a script: only what can
    // read this folder has it.
    const token = randomBytes(32).toString("hex")
    const saved = readPlace(folder)
    const server = new SyncServer({
        token,
        name: built.name,
        placeIds: built.placeIds,
        // Not the whole path: anything on this computer can ask for it.
        folder: folder.split(/[\\/]/).filter(Boolean).slice(-2).join("/"),
        savedPlace: saved,
        onPlace: place => {
            try {
                writePlace(folder, place)
            } catch (error) {
                log(`could not save which place to connect to: ${error instanceof Error ? error.message : String(error)}`)
            }
        },
        root: built.root,
        onTree: (text, place) => {
            log(`tree received from Studio place ${place}`)
            // What Studio has is typed, and can change what compiles.
            if (sourceMap.setStudio(text)) schedule()
        },
        log,
        build: () => ({ ...state, pending: running || paused || timer !== undefined }),
        // Until a build that began after the last change on disk has ended:
        // the watcher's, or one started here when the watcher has not seen it.
        settle: async deadline => {
            const since = newestChange(watchedFiles(), written)
            for (;;) {
                if (!running && !paused && timer === undefined && readFrom > since) return true
                if (Date.now() >= deadline) return false
                if (!running && !paused && timer === undefined) void refresh()
                await new Promise(done => setTimeout(done, 50))
            }
        },
        mapText,
        publish: (request, cancelled) => publish(request, 0, cancelled),
    })
    const port = await listen(server, wantedPort ?? built.port)
    if (port < FIRST_PORT || port >= FIRST_PORT + PORT_COUNT) {
        console.log(`warning: the plugin only looks at ports ${FIRST_PORT}-${FIRST_PORT + PORT_COUNT - 1}, and this is ${port}`)
    }
    writeConnection(folder, { port, token, pid: process.pid })
    console.log(`${built.name}: serving on 127.0.0.1:${port}`)
    console.log(built.placeIds?.length
        ? `Open place ${built.placeIds.join(" or ")} in Studio: it connects by itself.`
        : saved
            ? `Open place ${saved.placeId}${saved.name ? ` ("${saved.name}")` : ""} in Studio: it connects by itself. Any other needs Connect in the tilua-sync window.`
            : "In Studio, press Connect in the tilua-sync window. A published place connects by itself after that.")

    async function refresh(): Promise<void> {
        if (running || paused) {
            again = true
            return
        }
        running = true
        readFrom = Date.now()
        const problems: string[] = []
        try {
            // What is in Studio stays until the project compiles and reads again.
            if (await compile(true)) {
                const next = read()
                if (next.warnings.length) problems.push(...next.warnings)
                else {
                    built = next
                    sourceMap.setProject(mapOf(built.root))
                    const changes = server.update(built.root)
                    if (changes) log(`${changes} change${changes === 1 ? "" : "s"} sent`)
                }
            } else problems.push("the project does not compile", ...said.filter(isError))
        } catch (error) {
            problems.push(error instanceof Error ? error.message : String(error))
        }
        if (problems.length) log(`not synced: ${problems[0]}${problems.length > 1 ? ` (${problems.slice(1).join("; ")})` : ""}`)
        Object.assign(state, { at: Date.now(), ok: !problems.length, problems, diagnostics: said, ...(compiler && { type: compiler.built }) })
        running = false
        if (again) {
            again = false
            void refresh()
        }
    }

    async function publish(request: PublishRequest, wait = 0, cancelled: () => boolean = () => false): Promise<Published> {
        if (paused) throw new Error("`tilua-sync publish` is running already")
        const stopIfCancelled = (): void => {
            if (cancelled()) throw new Error("not published: the command ended before it was")
        }
        paused = server.publishing = true
        /** Whether Studio may still be publishing what it has. */
        let uncertain = false
        // Production still, after a publish that may not have ended.
        let after = compiler?.type
        try {
            while (running) await sleep(50)
            // Before the build, as it is what most likely stops this.
            for (const deadline = Date.now() + wait * 1000; ; await sleep(200)) {
                try {
                    server.publishTarget()
                    break
                } catch (error) {
                    if (Date.now() >= deadline) throw error
                }
            }
            const target = server.publishTarget()
            const studio = await (async () => {
                for (let tries = 1; ; tries++) {
                    try {
                        return await control.find(await server.portOf(target, Date.now() + 10_000), port)
                    } catch (error) {
                        // A poll can end, and its connection with it, before Windows is asked whose it is.
                        if (tries === 3) throw new Error(`Not published: ${error instanceof Error ? error.message : String(error)}`)
                    }
                }
            })()
            log(`publishing place ${target.place} from "${studio.title}": building for production`)

            // What is saved from here on is read by the build after this one.
            clearTimeout(timer)
            timer = undefined
            // `connect --type production` has it built already.
            const fresh = compiler?.type === "production" && compiler.built === "production" && state.ok
                && readFrom > newestChange(watchedFiles(), written)
            if (compiler) compiler.type = "production"
            if (!fresh) readFrom = Date.now()
            if (!fresh && !(await compile(true))) throw new Error(["Not published: the project does not compile", ...said.filter(isError)].join("\n"))
            const errors = said.filter(isError)
            if (request.typeCheck && errors.length) {
                throw new Error(["Not published: the project has type errors (--noCheck publishes it all the same)", ...errors].join("\n"))
            }
            const next = read()
            if (next.warnings.length) throw new Error(`Not published: ${next.warnings.join("; ")}`)
            stopIfCancelled()
            built = next
            sourceMap.setProject(mapOf(built.root))
            const changes = server.update(built.root)
            Object.assign(state, { at: Date.now(), ok: true, problems: [], diagnostics: said, ...(compiler && { type: compiler.built }) })

            log(`${changes} change${changes === 1 ? "" : "s"} sent: waiting for Studio to have the production build`)
            if (!(await server.applied(target, Date.now() + request.timeout * 1000))) {
                throw new Error(`Not published: Studio did not get the production build in ${request.timeout}s`)
            }
            await sleep(REPLICATE_MS)
            stopIfCancelled()
            // The same window, still, with nothing begun in it meanwhile.
            const now = server.publishTarget()
            if (now.window !== target.window || now.place !== target.place || !(await server.applied(target, Date.now() + 5_000))) {
                throw new Error("Not published: the place connected in Studio changed meanwhile")
            }

            const logged = control.follow(studio)
            log("pressing Alt+P in Studio")
            uncertain = true
            try {
                await control.press(studio)
            } catch (error) {
                // Not pressed, unless the log says otherwise.
                if (publishOutcome(logged(), target.place).state === "waiting") {
                    uncertain = error instanceof PressUnknown
                    throw new Error(`Not published: ${error instanceof Error ? error.message : String(error)}`)
                }
            }
            for (const deadline = Date.now() + request.timeout * 1000; ; await sleep(200)) {
                const outcome = publishOutcome(logged(), target.place)
                if (outcome.state === "published") {
                    uncertain = false
                    after = type
                    break
                }
                if (outcome.state === "refused") {
                    uncertain = false
                    throw new Error(`Not published: Studio refused (${outcome.why})`)
                }
                if (outcome.state === "failed") throw new Error(`Not published: Studio said ${outcome.why}`)
                if (Date.now() >= deadline) {
                    throw new Error(outcome.state === "started"
                        ? `Studio began to publish, and did not say it was done in ${request.timeout}s: look at its window`
                        : `Studio did not begin to publish in ${request.timeout}s: look at its window for a dialog, and whether Alt+P is still its Publish to Roblox`)
                }
            }
            log(`published place ${target.place}`)
            return { place: target.place, name: target.name, left: type === "developing" && compiled.size ? "developing" : "production" }
        } catch (error) {
            // A dialog's Retry, or a slow publish, takes what Studio has then: never
            // a developing build, which kicks every player.
            if (!uncertain || type === "production") throw error
            const kept = "Studio keeps the production build, as it may still publish: publish again, or restart `tilua-sync connect` to go back to developing"
            log(kept)
            throw new Error(`${error instanceof Error ? error.message : String(error)}\n${kept}`)
        } finally {
            if (compiler && after && !uncertain) compiler.type = after
            paused = server.publishing = false
            again = false
            if (!closed) void refresh()
        }
    }

    const relevant = (path: string): boolean => {
        if (written.has(path) || relative(folder, path).split(/[\\/]/).includes("node_modules")) return false
        return path === config?.file || built.projects.includes(path) || built.paths.some(root => isInside(root, path))
            || (config !== undefined && isInside(config.rootDir, path))
    }
    const watched = [folder, ...outsideFolders(folder, built)]
    const watchers = watched.map(at => watch(at, { recursive: true }, (_event, name) => {
        if (name && relevant(resolve(at, name.toString()))) schedule()
    }))

    const close = (): void => {
        closed = true
        clearTimeout(timer)
        for (const watcher of watchers) watcher.close()
        server.close()
        forgetConnection(folder, token)
    }
    const stop = (): void => {
        close()
        process.exit(0)
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
    return { publish, close }
}

/** The folders a `$path` reads outside the project's. */
function outsideFolders(folder: string, built: BuiltProject): string[] {
    const outside = built.paths.filter(path => !isInside(folder, path) && existsSync(path))
    return [...new Set(outside.map(path => (/\.\w+$/.test(path) ? dirname(path) : path)))]
}

async function listen(server: SyncServer, wanted: number | undefined): Promise<number> {
    const ports = wanted !== undefined ? [wanted] : Array.from({ length: PORT_COUNT }, (_, i) => FIRST_PORT + i)
    for (const port of ports) {
        try {
            await server.listen(port)
            return port
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error
        }
    }
    throw new Error(`${wanted !== undefined ? `Port ${wanted} is` : `Ports ${ports[0]}-${ports.at(-1)} are`} in use`)
}

/** The newest change under `paths`: a file written, or one added or removed
 *  in a folder. `node_modules`, `.git` and what the sync writes itself are
 *  not looked at. */
function newestChange(paths: readonly string[], skip: ReadonlySet<string>): number {
    let newest = 0
    const seen = new Set<string>()
    const visit = (path: string): void => {
        if (seen.has(path) || skip.has(path)) return
        seen.add(path)
        let stat
        try {
            stat = statSync(path)
        } catch {
            return
        }
        newest = Math.max(newest, stat.mtimeMs)
        if (!stat.isDirectory()) return
        for (const name of readdirSync(path)) {
            if (name !== "node_modules" && name !== ".git" && name !== ".tilua") visit(join(path, name))
        }
    }
    for (const path of paths) visit(path)
    return newest
}
