/**
 * What the Studio plugin talks to, on localhost.
 *
 *   GET  /api/info?place=&window=   the project: what the window shows of it, and whether this place may sync
 *   POST /api/connect?place=&window=&name=&session=  Connect was clicked for this place
 *   POST /api/disconnect?place=&window=  Disconnect was, or another project was chosen
 *   GET  /api/changes?cursor=&place=&window=&name=  what changed since `cursor`, held until something does
 *   POST /api/tree?place=           Studio's instance tree
 *   GET  /api/jobs?place=&context=&player=  a script to run in that DataModel, held until there is one
 *   POST /api/jobs/result?place=    what running it did; in parts (`id`, `part`, `parts`) when it is long
 *   POST /api/logs?place=           what a DataModel's output said
 *
 * And what the commands ask, with the token:
 *
 *   POST /api/run                   `tilua-sync run`: a script, answered with what it did
 *   POST /api/play                  `tilua-sync play`: start a play test, answered once its DataModels take scripts
 *   POST /api/stop                  `tilua-sync stop`: end it, answered once its server is gone
 *   POST /api/publish               `tilua-sync publish`: a production build, published; answered once Studio says it is
 *   GET  /api/status?wait=&timeout= `tilua-sync status`: whether Studio has the files as they are
 *   GET  /api/logs?since=&after=&level=&context=&follow=  `tilua-sync logs`
 *
 * A place syncs only once it is approved: listed in `servePlaceIds`, or else the
 * one Connect was last clicked for. `window` tells Studio windows apart, as every
 * unpublished place has the id 0.
 *
 * A script goes to one DataModel: the edit one (the default), or a play test's
 * server, or one of its clients. Each polls for its own.
 *
 * The token is the one `connect` wrote to `.tilua/connect.json`, so only what
 * can read the project's folder has Studio run code, or reads what it logged.
 * The plugin cannot read files: it reaches the rest by the header alone, which
 * a web page cannot send without asking first. A plugin of another version than
 * this server's gets `/api/info`, to say so in its window, and nothing else.
 */
import { randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { diff, toWire, type Patch } from "./diff.js"
import type { SavedPlace } from "./place.js"
import type { InstanceNode } from "./project.js"
import { VERSION } from "./version.js"

export const PROTOCOL = 1
/** The ports the plugin looks at: one project on each. */
export const FIRST_PORT = 34880
export const PORT_COUNT = 5

/** How long a poll is held. Studio gives up on a request at some point of its own. */
const HOLD_MS = 20_000
const KEPT_REVISIONS = 64
/** How long a script waits for Studio to come and take it. */
const RUNNER_WAIT_MS = 3_000
/** How much longer a script waits for a place that syncs, but has not asked for one lately. */
const SYNCING_RUNNER_FACTOR = 4
/** How long past its own timeout a script waits for Studio's answer. */
const ANSWER_GRACE_MS = 10_000
/** How many log entries are kept. */
const KEPT_LOGS = 50_000
/** A place that asked in this long, and is not asking now, is still connected: its next poll is on the way. */
const SEEN_MS = HOLD_MS + 5_000
/** A window not asking for changes this long is not one to publish: it is applying a change, or gone. */
const WINDOW_SEEN_MS = 5_000
/** A play test's DataModel that has not asked for this long, and is not asking, has ended. */
const GONE_MS = 2_000
/** A plugin of another version that asked in this long is still there: it looks every 2 s. */
const MISMATCH_MS = 10_000
/** How long `play` waits for the test's DataModels, and `stop` for its end, by default. */
const PLAY_WAIT_S = 60

/** Which DataModel a script runs in: the edit one, or a play test's server or client. */
export type RunContext = "edit" | "server" | "client"

/** What `tilua-sync run` sends. */
export interface RunRequest {
    /** Where it runs: `edit` when not said. */
    context?: RunContext
    /** A client's player, when there are several. */
    player?: string
    /** What the script is called in its errors: its path, or `-e`. */
    name: string
    /** Luau: the body of a function of `print, warn, T, require, ...`. */
    source: string
    args: string[]
    /** Seconds the script may run. */
    timeout: number
    /** A bundle that maps its own errors to the project's files: they are
     *  left as they are, and its traceback is in its message already. */
    mapped?: boolean
}

interface Job extends RunRequest {
    id: string
    context: RunContext
    /** Not a script: `play` (in the edit DataModel) starts a play test, `stop` (in its server) ends it. */
    action?: "play" | "stop"
    /** `play`'s: `play` (a server and a client) or `run` (a server only). */
    mode?: "play" | "run"
}

/** What `tilua-sync play` sends. */
export interface PlayRequest {
    mode: "play" | "run"
    /** Seconds to wait for the files to be in Studio, and then for the test's DataModels. */
    timeout?: number
}

/** A DataModel that takes scripts: the edit one, a play test's server, or a client. */
interface Runner {
    context: RunContext
    player?: string
    /** Its polls held now. */
    held: number
    /** When it last asked. */
    seen: number
    /** Its poll was cut off: the DataModel ended. */
    gone: boolean
    /** Scripts it took and is running: it takes the next one only when it has
     *  answered them, so its next poll ends them all. */
    taken: Map<string, { name: string; at: number }>
}

/** What a script or an action came to: the HTTP status and body to answer with. */
interface Dispatched {
    status: number
    body: string
}

/** What `connect` knows of its last build. */
export interface BuildState {
    /** When it ended; 0 before the first. */
    at: number
    /** Whether Studio was sent what it read. */
    ok: boolean
    /** Why not: a file that does not parse, a `$path` that is missing, a module that does not compile. */
    problems: string[]
    /** What the compiler said: its errors, type errors among them, and its warnings. */
    diagnostics: string[]
    /** A change it has not read yet, or is reading now. */
    pending: boolean
    /** What it was built as, when there is anything to compile. */
    type?: "developing" | "production"
}

/** A Studio place syncing, or that did. */
interface Studio {
    place: string
    name: string
    /** Its polls held now. */
    held: number
    lastSeen: number
    connectedAt: number
    /** The revision it has: the one it asks for changes since. */
    revision: number
    /** When it got that revision. */
    syncedAt: number | undefined
}

/** One Studio window syncing, and the build it has. */
interface StudioWindow {
    place: string
    window: string
    /** Its last poll for changes, while it is held. */
    poll: IncomingMessage | undefined
    lastSeen: number
    revision: number
}

/** The window `publish` publishes from. */
export interface PublishTarget {
    place: string
    name: string
    window: string
}

export type LogLevel = "info" | "warn" | "error"

/** A line of a DataModel's output. */
export interface LogEntry {
    seq: number
    /** Milliseconds since the epoch, as the DataModel said it. */
    time: number
    place: string
    /** `edit`, `server` or `client`: which DataModel of a play test it is. */
    context: string
    /** A client's player. */
    player?: string
    level: LogLevel
    /** With Studio's places in it named as the project's files, where they are. */
    text: string
    /** As Studio said it. */
    raw: string
}

export interface SyncServerOptions {
    name: string
    placeIds: string[] | undefined
    /** The project's folder, as the window shows it. */
    folder?: string
    /** The place that connects by itself, when there are no `placeIds`. */
    savedPlace?: SavedPlace
    /** Told when that is another, or none. */
    onPlace?: (place: SavedPlace | undefined) => void
    root: InstanceNode
    onTree: (text: string, place: string) => void
    log: (message: string) => void
    /** What the commands' routes ask for. Without one, none of them answers. */
    token?: string
    /** How long a script waits for Studio to come and take it, in ms. */
    runnerWait?: number
    /** What `connect` knows of its last build. */
    build?: () => BuildState
    /** Resolves when what was on disk when it is called has been read and
     *  built, or with false at `deadline`. */
    settle?: (deadline: number) => Promise<boolean>
    /** `POST /api/publish`: resolves with the answer. `cancelled` says the command is gone. */
    publish?: (request: { typeCheck: boolean; timeout: number }, cancelled: () => boolean) => Promise<object>
    /** Positions in Studio's terms (`ReplicatedStorage.Shared.Shop:12`) in
     *  the project's (`src/shared/Shop.tilua:9`). */
    mapText?: (text: string) => string
}

/** The `PlaceId` of every place that was never published. */
const UNPUBLISHED = "0"

const LEVELS: Record<LogLevel, number> = { info: 0, warn: 1, error: 2 }

export class SyncServer {
    private root: InstanceNode
    private revision = 1
    private readonly history: { revision: number; patches: Patch[] }[] = []
    private readonly waiting = new Set<() => void>()
    private readonly http: Server
    private readonly seen = new Set<string>()
    /** This run of the server: a click is for the one the window showed. */
    private readonly session = randomUUID()
    /** The one place that may sync without `placeIds`; an unpublished one, in one window. */
    private approved: { place: string; name: string; window?: string } | undefined
    /** What is kept of it for the next run: never an unpublished place. */
    private saved: SavedPlace | undefined
    /** Windows (`place:window`) that disconnected: a poll they left behind takes nothing. */
    private readonly left = new Set<string>()
    /** Results coming in parts, by the script's id. */
    private readonly parts = new Map<string, Map<number, string>>()
    private lastPlace: string | undefined
    /** The plugin of another version that asked last: which (none from a plugin
     *  from before it said), and when. */
    private otherPlugin: { version: string | undefined; seen: number } | undefined
    /** Scripts Studio has not taken yet. */
    private readonly jobs: Job[] = []
    /** Studio's polls for a script, held: each woken by a new script. */
    private readonly polls = new Set<() => void>()
    /** The DataModels that take scripts, by `context` or `context:player`. */
    private readonly runners = new Map<string, Runner>()
    /** How each script taken or waiting is answered, by its id. */
    private readonly answers = new Map<string, (body: string | undefined) => void>()
    /** Told when Studio takes the script, by its id. */
    private readonly onTaken = new Map<string, () => void>()
    private readonly studios = new Map<string, Studio>()
    /** Every window syncing: two of one place are one in `studios`. */
    private readonly windows = new Map<string, StudioWindow>()
    /** While it publishes, nothing else may change the place. */
    publishing = false
    /** `status --wait`, woken when a place gets a revision. */
    private readonly statusWaiters = new Set<() => void>()
    private readonly logs: LogEntry[] = []
    private logSeq = 0
    /** Lines let go for newer ones. */
    private logsDropped = 0
    /** `logs --follow`, woken by a line. */
    private readonly logWaiters = new Set<() => void>()

    constructor(private readonly options: SyncServerOptions) {
        this.root = options.root
        this.saved = options.savedPlace
        this.approved = this.saved && { place: this.saved.placeId, name: this.saved.name }
        this.http = createServer((request, response) => {
            this.handle(request, response).catch(error => {
                options.log(`request failed: ${error instanceof Error ? error.message : String(error)}`)
                if (!response.headersSent) response.writeHead(500)
                response.end()
            })
        })
    }

    /** Listen on `port`. */
    listen(port: number): Promise<void> {
        return new Promise((done, fail) => {
            this.http.once("error", fail)
            this.http.listen(port, "127.0.0.1", () => {
                this.http.off("error", fail)
                done()
            })
        })
    }

    close(): void {
        for (const set of [this.waiting, this.polls, this.statusWaiters, this.logWaiters]) for (const wake of [...set]) wake()
        for (const answer of [...this.answers.values()]) answer(undefined)
        this.http.closeAllConnections()
        this.http.close()
    }

    /** A new tree: tell whoever is connected what differs. */
    update(root: InstanceNode): number {
        const patches = diff(this.root, root)
        this.root = root
        if (!patches.length) return 0
        this.revision++
        this.history.push({ revision: this.revision, patches })
        if (this.history.length > KEPT_REVISIONS) this.history.shift()
        for (const wake of [...this.waiting]) wake()
        return patches.length
    }

    /** Does `servePlaceIds` leave this place out? */
    private shutOut(place: string): boolean {
        const { placeIds } = this.options
        if (!placeIds?.length || placeIds.includes(place)) return false
        if (!this.seen.has(place)) {
            this.seen.add(place)
            this.options.log(`ignoring Studio place ${place}: not in servePlaceIds`)
        }
        return true
    }

    /** May this place be overwritten? */
    private maySync(place: string, window: string | null): boolean {
        if (this.left.has(`${place}:${window}`)) return false
        if (this.options.placeIds?.length) return this.options.placeIds.includes(place)
        const { approved } = this
        return approved !== undefined && approved.place === place && (place !== UNPUBLISHED || approved.window === window)
    }

    /** `next` is the place that may sync now, in place of the one before. */
    private approve(next: { place: string; name: string; window?: string } | undefined, saved: SavedPlace | undefined): void {
        this.approved = next
        if (saved?.placeId !== this.saved?.placeId || saved?.name !== this.saved?.name) {
            this.saved = saved
            this.options.onPlace?.(saved)
        }
        // A poll held for a place that may not sync any more ends now.
        for (const set of [this.waiting, this.polls]) for (const wake of [...set]) wake()
    }

    /** Is the plugin asking this server's version? One that is not is said here,
     *  once for as long as it keeps asking. */
    private sameVersion(version: string | undefined): boolean {
        if (version === VERSION) return true
        const before = this.mismatch()
        this.otherPlugin = { version, seen: Date.now() }
        const now = this.mismatch()!
        if (now !== before) this.options.log(`error: ${now}`)
        return false
    }

    /** What is wrong with the Studio plugin asking now, if it is another version's. */
    private mismatch(): string | undefined {
        const other = this.otherPlugin
        if (!other || Date.now() - other.seen > MISMATCH_MS) return undefined
        return `The Studio plugin is ${other.version ?? "an older version"} and this tilua-sync is ${VERSION}, so they do not connect: `
            + "restart Studio to load the plugin `tilua-sync connect` installed; if this stays, restart `tilua-sync connect`"
    }

    private connected(studio: Studio): boolean {
        return studio.held > 0 || Date.now() - studio.lastSeen < SEEN_MS
    }

    /** The places syncing now. */
    private connectedStudios(): Studio[] {
        return [...this.studios.values()].filter(studio => this.connected(studio))
    }

    private windowConnected(window: StudioWindow): boolean {
        return window.poll !== undefined || Date.now() - window.lastSeen < WINDOW_SEEN_MS
    }

    /** The one published place syncing, or why there is none to publish. */
    publishTarget(): PublishTarget {
        const windows = [...this.windows.values()].filter(window => this.windowConnected(window) && this.maySync(window.place, window.window))
        if (!windows.length) throw new Error(this.mismatch() ?? "No Studio place is connected: open the place in Studio, and press Connect in the tilua-sync window")
        if (windows.length > 1) {
            throw new Error(`${windows.length} Studio windows are connected (places ${windows.map(window => window.place).join(", ")}), so which to publish is not known: `
                + "close the others, or press Disconnect in them")
        }
        const [{ place, window }] = windows
        if (place === UNPUBLISHED) throw new Error("The connected place was never published: publish it from Studio once, to say where it goes")
        if ([...this.runners.values()].some(runner => runner.context !== "edit" && this.playing(runner))) {
            throw new Error("A play test is running: `tilua-sync stop` ends it")
        }
        const running = this.running()
        if (running.length) throw new Error(`Studio is running ${running.map(job => job.name).join(", ")}: wait for it to end`)
        return { place, window, name: this.studios.get(place)?.name ?? "" }
    }

    /** The port that window's connection comes from: its poll's, held now. */
    async portOf(target: PublishTarget, deadline: number): Promise<number> {
        for (;;) {
            const port = this.windows.get(`${target.place}:${target.window}`)?.poll?.socket.remotePort
            if (port !== undefined) return port
            if (Date.now() >= deadline) throw new Error("The Studio place stopped asking for changes")
            await new Promise(done => setTimeout(done, 50))
        }
    }

    /** Has that window applied the last revision? It asks for what comes after one only then. */
    async applied(target: PublishTarget, deadline: number): Promise<boolean> {
        for (;;) {
            const window = this.windows.get(`${target.place}:${target.window}`)
            if (window?.poll && window.revision === this.revision) return true
            if (Date.now() >= deadline) return false
            await new Promise(done => setTimeout(done, 50))
        }
    }

    private runnerOf(context: RunContext, player: string | undefined): Runner {
        const key = player ? `${context}:${player}` : context
        let runner = this.runners.get(key)
        if (!runner) {
            runner = { context, ...(player && { player }), held: 0, seen: 0, gone: false, taken: new Map() }
            this.runners.set(key, runner)
        }
        return runner
    }

    /** The DataModels a script of `context` (for `player`) may go to. */
    private runnersFor(context: RunContext, player?: string): Runner[] {
        return [...this.runners.values()].filter(runner => runner.context === context && (!player || runner.player === player))
    }

    private matches(job: Job, runner: Runner): boolean {
        return job.context === runner.context && (!job.player || job.player === runner.player)
    }

    /** Is a play test's DataModel still there? It is while it asks, asked a moment
     *  ago, or runs a script whose command still waits for it. One that took a
     *  script and then ended with the test is not: that command gave up on it. */
    private playing(runner: Runner): boolean {
        return !runner.gone && (runner.held > 0 || Date.now() - runner.seen < GONE_MS || this.awaited(runner))
    }

    /** Is a command still waiting for a script `runner` took? */
    private awaited(runner: Runner): boolean {
        return [...runner.taken.keys()].some(id => this.answers.has(id))
    }

    /** Is it running a script it took? The edit one only while its place still syncs;
     *  a play test's only while it is still there. */
    private busyRunner(runner: Runner): boolean {
        if (!runner.taken.size) return false
        return runner.context === "edit" ? this.connectedStudios().length > 0 : this.playing(runner)
    }

    /** Scripts being run now, in any DataModel. */
    private running(): { name: string; at: number }[] {
        return [...this.runners.values()].filter(runner => this.busyRunner(runner)).flatMap(runner => [...runner.taken.values()])
    }

    /** Does a place syncing have the last revision? */
    private inSync(): boolean {
        return this.connectedStudios().some(studio => studio.revision === this.revision)
    }

    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", "http://localhost")
        const place = url.searchParams.get("place") ?? ""
        const window = url.searchParams.get("window")
        const json = (status: number, value: unknown): void => {
            response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value))
        }
        // The commands', with the token.
        const command = (request.method === "POST" && (url.pathname === "/api/run" || url.pathname === "/api/play" || url.pathname === "/api/stop" || url.pathname === "/api/publish"))
            || (request.method === "GET" && (url.pathname === "/api/status" || url.pathname === "/api/logs"))
        if (command) {
            const { token } = this.options
            if (token === undefined) return json(404, { error: "no such route" })
            if (!sameToken(request.headers.authorization, `Bearer ${token}`)) {
                return json(401, { error: "not this server's token: run the command in the folder `tilua-sync connect` serves" })
            }
            if (this.publishing && (url.pathname === "/api/run" || url.pathname === "/api/play")) {
                return json(409, { error: "`tilua-sync publish` is running: try again once it ends" })
            }
            if (url.pathname === "/api/publish") return this.publish(request, response)
            if (url.pathname === "/api/run") return this.run(request, response)
            if (url.pathname === "/api/play") return this.play(request, response)
            if (url.pathname === "/api/stop") return this.stop(request, response)
            if (url.pathname === "/api/status") return this.status(url, request, response)
            return this.readLogs(url, request, response)
        }
        // A web page cannot send this header without asking first, and nothing answers it.
        if (request.headers["x-tilua-sync"] !== String(PROTOCOL)) return json(400, { error: "not the tilua-sync plugin, or another version of it" })
        const version = request.headers["x-tilua-sync-version"]
        const same = this.sameVersion(typeof version === "string" ? version : undefined)
        // A plugin that says its version shows both in its window; one from before that shows this error.
        if (!same && (version === undefined || url.pathname !== "/api/info")) return json(409, { error: this.mismatch() })
        if (request.method === "GET" && url.pathname === "/api/info") {
            const build = this.options.build?.()
            return json(200, {
                name: this.options.name,
                protocol: PROTOCOL,
                version: VERSION,
                session: this.session,
                folder: this.options.folder ?? "",
                build: { ok: build?.ok ?? true, ...(build?.type && { type: build.type }) },
                placeIds: this.options.placeIds ?? [],
                saved: this.saved ? { place: this.saved.placeId, name: this.saved.name } : undefined,
                approved: this.maySync(place, window),
                places: this.connectedStudios().map(studio => studio.place),
            })
        }
        if (this.shutOut(place)) return json(403, { error: "place not in servePlaceIds" })
        if (request.method === "POST" && url.pathname === "/api/connect") {
            if (!place) return json(400, { error: "no place" })
            if (url.searchParams.get("session") !== this.session) {
                return json(409, { error: "this is not the project the window showed: look again, and click again" })
            }
            this.left.delete(`${place}:${window}`)
            if (!this.maySync(place, window)) {
                const name = url.searchParams.get("name") ?? ""
                const before = this.approved
                const published = place !== UNPUBLISHED
                this.approve({ place, name, ...(window && { window }) }, published ? { placeId: place, name } : this.saved)
                this.options.log(`Connect was clicked in Studio place ${place}${before ? `: it syncs instead of place ${before.place}` : ""}`
                    + (published ? "; from now on it connects by itself" : ""))
            }
            return json(200, {})
        }
        if (request.method === "POST" && url.pathname === "/api/disconnect") {
            if (this.maySync(place, window)) {
                this.left.add(`${place}:${window}`)
                this.approve(undefined, this.saved?.placeId === place ? undefined : this.saved)
                this.studios.delete(place)
                this.options.log(`Studio place ${place} disconnected`)
            }
            return json(200, {})
        }
        const refused = (): void => json(403, { error: "this place is not the one this project syncs into: press Connect in the tilua-sync window" })
        if ((url.pathname === "/api/changes" || url.pathname === "/api/tree") && !this.maySync(place, window)) return refused()
        if (request.method === "GET" && url.pathname === "/api/changes") {
            const cursor = Number(url.searchParams.get("cursor") ?? 0)
            // `resync`: the plugin putting back what Studio changed, not connecting.
            const resync = url.searchParams.has("resync")
            const studio = resync ? undefined : this.studioOf(place, url.searchParams.get("name"), cursor)
            const from = resync ? undefined : { place, window: window ?? "", poll: undefined, lastSeen: Date.now(), revision: cursor } as StudioWindow
            if (from) this.windows.set(`${place}:${from.window}`, from)
            if (cursor === 0 && !resync) {
                this.options.log(`Studio place ${place} connected`)
                if (this.lastPlace !== undefined && this.lastPlace !== place) {
                    this.options.log(`warning: places ${this.lastPlace} and ${place} are both connected — list the right one in "servePlaceIds"`)
                }
                this.lastPlace = place
            }
            if (cursor === this.revision) {
                if (studio) studio.held++
                if (from) from.poll = request
                await this.hold(this.waiting, request)
                if (from) {
                    from.poll = undefined
                    // Cut off while it was held: the window closed.
                    from.lastSeen = response.destroyed ? 0 : Date.now()
                }
                if (studio) {
                    studio.held--
                    studio.lastSeen = Date.now()
                }
                if (!this.maySync(place, window)) {
                    if (this.studios.get(place) === studio) this.studios.delete(place)
                    return refused()
                }
            }
            return json(200, this.changesSince(cursor))
        }
        if (request.method === "POST" && url.pathname === "/api/tree") {
            this.options.onTree(await readBody(request), place)
            return json(200, {})
        }
        if (request.method === "GET" && url.pathname === "/api/jobs") {
            // A plugin from before play tests took scripts says nothing: it is the edit one.
            const asked = url.searchParams.get("context")
            const context: RunContext = asked === "server" || asked === "client" ? asked : "edit"
            const mayRun = (): boolean => context !== "edit" || this.maySync(place, window)
            if (!mayRun()) return refused()
            const runner = this.runnerOf(context, url.searchParams.get("player") || undefined)
            runner.seen = Date.now()
            runner.gone = false
            // It runs one script at a time: asking again, it is done with the last.
            runner.taken.clear()
            const deadline = Date.now() + HOLD_MS
            let index = this.jobs.findIndex(job => this.matches(job, runner))
            runner.held++
            while (index < 0 && Date.now() < deadline && !response.destroyed) {
                await this.until(this.polls, request, deadline - Date.now())
                if (!mayRun()) {
                    runner.held--
                    runner.seen = 0
                    return refused()
                }
                index = this.jobs.findIndex(job => this.matches(job, runner))
            }
            runner.held--
            runner.seen = Date.now()
            // Gone while it was held: what it would have taken stays for the next. A play
            // test's DataModel cut off so has ended.
            if (response.destroyed) {
                if (context !== "edit") runner.gone = true
                return
            }
            const [job] = index < 0 ? [] : this.jobs.splice(index, 1)
            if (job) {
                runner.taken.set(job.id, { name: job.name, at: Date.now() })
                this.onTaken.get(job.id)?.()
            }
            return json(200, { jobs: job ? [job] : [] })
        }
        if (request.method === "POST" && url.pathname === "/api/jobs/result") {
            const body = this.whole(url, await readBody(request))
            if (body === undefined) return json(200, {})
            const { id, result } = JSON.parse(body) as { id?: unknown; result?: unknown }
            if (typeof id === "string") {
                for (const runner of this.runners.values()) runner.taken.delete(id)
                this.answers.get(id)?.(JSON.stringify(this.mapResult(result ?? null)))
            }
            return json(200, {})
        }
        if (request.method === "POST" && url.pathname === "/api/logs") {
            this.addLogs(place, JSON.parse(await readBody(request)))
            return json(200, {})
        }
        json(404, { error: "no such route" })
    }

    /** A result's text, once every part of it is here: `undefined` until then. */
    private whole(url: URL, text: string): string | undefined {
        const id = url.searchParams.get("id")
        const count = Number(url.searchParams.get("parts"))
        const part = Number(url.searchParams.get("part"))
        if (id === null || !Number.isInteger(count) || count < 1) return text
        // Given up on, or never sent.
        if (!this.answers.has(id) || !Number.isInteger(part) || part < 1 || part > count) return undefined
        let parts = this.parts.get(id)
        if (!parts) this.parts.set(id, parts = new Map())
        parts.set(part, text)
        // It is answering: it has as long again for the rest.
        this.onTaken.get(id)?.()
        if (parts.size < count) return undefined
        this.parts.delete(id)
        return Array.from({ length: count }, (_, i) => parts.get(i + 1)).join("")
    }

    /** The place that polled, noted: which revision it has, and since when. */
    private studioOf(place: string, name: string | null, cursor: number): Studio {
        const now = Date.now()
        let studio = this.studios.get(place)
        if (!studio || !this.connected(studio)) {
            studio = { place, name: name ?? "", held: studio?.held ?? 0, lastSeen: now, connectedAt: now, revision: 0, syncedAt: undefined }
            this.studios.set(place, studio)
        }
        if (name) studio.name = name
        studio.lastSeen = now
        // It asks for what changed since the revision it has.
        if (cursor !== studio.revision) {
            studio.revision = cursor
            studio.syncedAt = cursor > 0 ? now : undefined
            for (const wake of [...this.statusWaiters]) wake()
        }
        return studio
    }

    /** Waits until what is on disk is in Studio, or `deadline`. False when it was not even read by then. */
    private async untilSynced(deadline: number, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
        const settled = (await this.options.settle?.(deadline)) ?? true
        // A build that failed sends nothing to wait for.
        while (settled && this.options.build?.().ok !== false && !this.inSync() && Date.now() < deadline && !response.destroyed) {
            await this.until(this.statusWaiters, request, Math.min(1_000, deadline - Date.now()))
        }
        return settled
    }

    /** `GET /api/status`: what Studio has, and what the last build said. With
     *  `wait`, first until what is on disk is in Studio, or `timeout` seconds. */
    private async status(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
        const waited = url.searchParams.has("wait")
        const timeout = Number(url.searchParams.get("timeout") ?? 30)
        const deadline = Date.now() + (Number.isFinite(timeout) && timeout > 0 ? timeout : 30) * 1000
        let settled = true
        if (waited) settled = await this.untilSynced(deadline, request, response)
        const build = this.options.build?.() ?? { at: 0, ok: true, problems: [], diagnostics: [], pending: false }
        const places = [...this.studios.values()]
            .map(studio => ({
                place: studio.place,
                name: studio.name,
                connected: this.connected(studio),
                connectedAt: studio.connectedAt,
                revision: studio.revision,
                syncedAt: studio.syncedAt ?? null,
                upToDate: studio.revision === this.revision,
            }))
            .sort((a, b) => Number(b.connected) - Number(a.connected) || b.connectedAt - a.connectedAt)
        const upToDate = build.ok && !build.pending && this.inSync()
        const running = this.running()
        // A play test's DataModels taking scripts now.
        const play = [...this.runners.values()]
            .filter(runner => runner.context !== "edit" && this.playing(runner))
            .map(runner => (runner.player ? `${runner.context}:${runner.player}` : runner.context))
        if (response.destroyed) return
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            project: this.options.name,
            revision: this.revision,
            upToDate,
            // With `wait`: whether it read the files as they were, in time.
            settled,
            build,
            places,
            // What `tilua-sync run` sent: being run, and waiting for it.
            running,
            queued: this.jobs.length,
            play,
            mismatch: this.mismatch() ?? null,
            publishing: this.publishing,
        }))
    }

    /** `POST /api/publish`. Answered with 200 at once, and spaces until it is done:
     *  a build and a publish can outlast how long a client waits for headers. */
    private async publish(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const { publish } = this.options
        if (!publish) return answer(response, 404, { error: "no such route" })
        let sent: { typeCheck?: unknown; timeout?: unknown }
        try {
            sent = JSON.parse((await readBody(request)) || "{}") as typeof sent
        } catch {
            return answer(response, 400, { error: "not a publish request" })
        }
        const timeout = typeof sent.timeout === "number" && sent.timeout > 0 ? sent.timeout : 120
        response.writeHead(200, { "Content-Type": "application/json" })
        response.write(" ")
        const alive = setInterval(() => response.write(" "), 10_000)
        let body: object
        try {
            body = await publish({ typeCheck: sent.typeCheck !== false, timeout }, () => response.destroyed)
        } catch (error) {
            body = { error: error instanceof Error ? error.message : String(error) }
        } finally {
            clearInterval(alive)
        }
        if (!response.destroyed) response.end(JSON.stringify(body))
    }

    private addLogs(place: string, sent: unknown): void {
        const body = sent as { context?: unknown; player?: unknown; entries?: unknown }
        const context = typeof body.context === "string" ? body.context : "edit"
        const player = typeof body.player === "string" && body.player ? body.player : undefined
        const entries = Array.isArray(body.entries) ? body.entries : []
        for (const entry of entries as { time?: unknown; level?: unknown; text?: unknown }[]) {
            if (typeof entry?.text !== "string") continue
            const level: LogLevel = entry.level === "warn" || entry.level === "error" ? entry.level : "info"
            const raw = entry.text
            this.logs.push({
                seq: ++this.logSeq,
                time: typeof entry.time === "number" ? entry.time : Date.now(),
                place, context, ...(player && { player }), level,
                text: this.options.mapText?.(raw) ?? raw,
                raw,
            })
        }
        if (this.logs.length > KEPT_LOGS) this.logsDropped += this.logs.splice(0, this.logs.length - KEPT_LOGS).length
        if (entries.length) for (const wake of [...this.logWaiters]) wake()
    }

    /** `GET /api/logs`: the lines kept, from `since` (ms) or after `after`
     *  (a `seq`), at `level` or above, of one `context`. With `follow`, held
     *  until there is one. */
    private async readLogs(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
        const since = Number(url.searchParams.get("since") ?? 0) || 0
        const after = Number(url.searchParams.get("after") ?? 0) || 0
        const level = LEVELS[(url.searchParams.get("level") ?? "info") as LogLevel] ?? 0
        const context = url.searchParams.get("context")
        const matching = (): LogEntry[] => this.logs.filter(entry => entry.seq > after && entry.time >= since
            && LEVELS[entry.level] >= level && (!context || entry.context === context))
        let entries = matching()
        if (!entries.length && url.searchParams.has("follow")) {
            await this.hold(this.logWaiters, request)
            entries = matching()
        }
        if (response.destroyed) return
        const last = this.logs.at(-1)?.seq ?? 0
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            entries,
            last: Math.max(last, after),
            // Lines from before the first one kept, which this may have asked for.
            dropped: this.logs.length && since < this.logs[0].time ? this.logsDropped : 0,
        }))
    }

    /** What a script did, with Studio's places named as the project's files. */
    private mapResult(result: unknown): unknown {
        const map = this.options.mapText
        if (!map || !result || typeof result !== "object") return result
        const ran = result as { output?: { text?: unknown }[]; error?: { message?: unknown; traceback?: unknown } }
        for (const record of Array.isArray(ran.output) ? ran.output : []) {
            if (typeof record?.text === "string") record.text = map(record.text)
        }
        if (ran.error && typeof ran.error === "object") {
            if (typeof ran.error.message === "string") ran.error.message = map(ran.error.message)
            if (typeof ran.error.traceback === "string") ran.error.traceback = map(ran.error.traceback)
        }
        return result
    }

    /** `POST /api/run`: hand the script to Studio, and answer with what it did. */
    private async run(request: IncomingMessage, response: ServerResponse): Promise<void> {
        let job: Job
        try {
            const sent = JSON.parse(await readBody(request)) as Partial<RunRequest>
            if (typeof sent.source !== "string" || typeof sent.name !== "string") throw new Error("it has no source")
            const args = Array.isArray(sent.args) ? sent.args.map(String) : []
            const timeout = typeof sent.timeout === "number" && sent.timeout > 0 ? sent.timeout : 30
            const context = sent.context ?? "edit"
            if (context !== "edit" && context !== "server" && context !== "client") throw new Error(`no context ${String(context)}`)
            const player = typeof sent.player === "string" && sent.player ? sent.player : undefined
            job = { id: randomUUID(), name: sent.name, source: sent.source, args, timeout, mapped: sent.mapped === true, context, ...(player && { player }) }
        } catch (error) {
            return answer(response, 400, { error: `not a script to run: ${error instanceof Error ? error.message : String(error)}` })
        }
        const done = await this.dispatch(job, response)
        if (response.writableEnded || response.destroyed) return
        response.writeHead(done.status, { "Content-Type": "application/json" }).end(done.body)
    }

    /** Hand `job` to the DataModel it is for, and what it came to: what the
     *  plugin answered, or why it did not. Given up on when `response` closes. */
    private async dispatch(job: Job, response: ServerResponse): Promise<Dispatched> {
        const error = (status: number, message: string): Dispatched => ({ status, body: JSON.stringify({ error: message }) })
        const where = (): Runner[] => this.runnersFor(job.context, job.player)

        // Studio asks for scripts only while it is syncing: one that asked a
        // moment ago, is asking now, or is running one it took, is. A place
        // that syncs is given longer: it may be between two polls. A play
        // test's DataModel is there while it asks.
        const wait = this.options.runnerWait ?? RUNNER_WAIT_MS
        const ready = (): boolean => where().some(runner => (runner.held > 0 && !runner.gone) || this.busyRunner(runner))
        const lastSeen = Math.max(0, ...where().filter(runner => !runner.gone).map(runner => runner.seen))
        if (!ready() && Date.now() - lastSeen > wait) {
            const syncing = this.connectedStudios()
            const deadline = Date.now() + (job.context === "edit" && syncing.length ? wait * SYNCING_RUNNER_FACTOR : wait)
            while (!ready() && Date.now() < deadline) await new Promise(done => setTimeout(done, 50))
            if (!ready()) {
                const mismatch = this.mismatch()
                if (mismatch && !syncing.length) return error(503, mismatch)
                if (job.context !== "edit") {
                    const named = job.player ? `${job.context} of ${job.player}` : job.context
                    const others = this.runnersFor(job.context).filter(runner => this.playing(runner) && runner.player).map(runner => runner.player)
                    return error(503, `No play test ${named} is taking scripts: start one with \`tilua-sync play\``
                        + (job.player && others.length ? ` (the clients are ${others.join(", ")})` : ""))
                }
                return error(503, syncing.length
                    ? `Studio place ${syncing.map(studio => studio.place).join(", ")} is syncing, but its plugin is not taking scripts: `
                        + "it may be an older plugin. Run `tilua-sync connect` again (it reinstalls the plugin), then reopen the place in Studio"
                    : "No Studio place is connected to run it: press Connect in the tilua-sync window")
            }
        }
        const busyBefore = (): string[] => where().filter(runner => this.busyRunner(runner))
            .flatMap(runner => [...runner.taken.values()].map(running => running.name))
        const before = busyBefore()

        const answered = new Promise<string | undefined>(done => {
            // Until Studio takes it, then for as long as it may run.
            let timer = setTimeout(() => finish(undefined), job.timeout * 1000 + ANSWER_GRACE_MS)
            this.onTaken.set(job.id, () => {
                clearTimeout(timer)
                timer = setTimeout(() => finish(undefined), job.timeout * 1000 + ANSWER_GRACE_MS)
            })
            const finish = (body: string | undefined): void => {
                clearTimeout(timer)
                this.answers.delete(job.id)
                this.parts.delete(job.id)
                this.onTaken.delete(job.id)
                const waiting = this.jobs.indexOf(job)
                if (waiting >= 0) this.jobs.splice(waiting, 1)
                done(body)
            }
            this.answers.set(job.id, finish)
            // Gone before Studio took it: it is not run.
            response.once("close", () => finish(undefined))
        })
        this.jobs.push(job)
        for (const wake of [...this.polls]) wake()
        const label = job.context === "edit" ? job.name : `${job.name} (${job.player ? `client ${job.player}` : job.context})`
        this.options.log(before.length ? `running ${label}, after ${before.join(", ")}` : `running ${label}`)
        const body = await answered
        if (body !== undefined) return { status: 200, body }
        const stillRunning = busyBefore()
        const taken = where().some(runner => runner.taken.has(job.id))
        return error(504, taken || !stillRunning.length
            ? "Studio did not answer: it may have stopped, or still be in the script"
            : `Not run: Studio was still running ${stillRunning.join(", ")}, sent before it. Wait for that to end (\`tilua-sync status\` says what is running), or try a longer --timeout`)
    }

    /** `POST /api/play`: start a play test from the edit DataModel, and answer
     *  once its server (and, in `play` mode, a client) takes scripts. */
    private async play(request: IncomingMessage, response: ServerResponse): Promise<void> {
        let sent: Partial<PlayRequest>
        try {
            sent = JSON.parse((await readBody(request)) || "{}") as Partial<PlayRequest>
        } catch {
            return answer(response, 400, { error: "not a play request" })
        }
        const mode = sent.mode === "run" ? "run" : "play"
        const timeout = typeof sent.timeout === "number" && sent.timeout > 0 ? sent.timeout : PLAY_WAIT_S
        if (this.runnersFor("server").some(runner => this.playing(runner))) {
            return answer(response, 409, { error: "A play test is running already: `tilua-sync stop` ends it" })
        }

        // The test copies the place as it starts: what was just saved has to be there.
        // A build that failed sends nothing to wait for, and the last one is tested.
        if (this.connectedStudios().length) {
            const until = Date.now() + timeout * 1000
            const settled = await this.untilSynced(until, request, response)
            if (response.destroyed) return
            if (!settled || (this.options.build?.().ok !== false && !this.inSync())) {
                return answer(response, 504, { error: `Not started: Studio did not have the files as they are in ${timeout}s. \`tilua-sync status\` says why, or try a longer --timeout` })
            }
        }

        const startedAt = Date.now()
        const job: Job = { id: randomUUID(), name: `play (${mode})`, source: "", args: [], timeout: 10, context: "edit", action: "play", mode }
        const done = await this.dispatch(job, response)
        if (response.writableEnded || response.destroyed) return
        if (done.status !== 200) return void response.writeHead(done.status, { "Content-Type": "application/json" }).end(done.body)
        const ran = JSON.parse(done.body) as { ok?: boolean; error?: { message?: string } }
        if (!ran.ok) return answer(response, 500, { error: `Studio could not start a play test: ${ran.error?.message ?? "it did not say why"}` })

        // Its DataModels have to load the plugin, find this server, and ask.
        const up = (context: RunContext): Runner[] =>
            this.runnersFor(context).filter(runner => runner.seen >= startedAt && this.playing(runner))
        const wanted: RunContext[] = mode === "play" ? ["server", "client"] : ["server"]
        const deadline = startedAt + timeout * 1000
        while (wanted.some(context => !up(context).length) && Date.now() < deadline && !response.destroyed) {
            await new Promise(wake => setTimeout(wake, 100))
        }
        if (response.destroyed) return
        const missing = wanted.filter(context => !up(context).length)
        const contexts = wanted.flatMap(context => up(context).map(runner => (runner.player ? `${context}:${runner.player}` : context)))
        if (missing.length) {
            return answer(response, 504, {
                error: `The play test started, but its ${missing.join(" and ")} did not take scripts in ${timeout}s: `
                    + (missing.includes("server")
                        ? "is the tilua-sync plugin installed, and its HTTP allowed there? "
                        : "a client's scripts come through the server's plugin: is it one from before it relayed them? "
                            + "`tilua-sync connect` reinstalls it, for the next test. ")
                    + "`tilua-sync stop` ends the test",
                contexts,
            })
        }
        this.options.log(`play test started: ${contexts.join(", ")}`)
        answer(response, 200, { ok: true, mode, contexts })
    }

    /** `POST /api/stop`: end the play test from its server, and answer once
     *  its DataModels are gone. */
    private async stop(request: IncomingMessage, response: ServerResponse): Promise<void> {
        let timeout = PLAY_WAIT_S
        try {
            const sent = JSON.parse((await readBody(request)) || "{}") as { timeout?: unknown }
            if (typeof sent.timeout === "number" && sent.timeout > 0) timeout = sent.timeout
        } catch {
            return answer(response, 400, { error: "not a stop request" })
        }
        if (!this.runnersFor("server").some(runner => this.playing(runner))) {
            return answer(response, 409, { error: "No play test is running" })
        }
        const job: Job = { id: randomUUID(), name: "stop", source: "", args: [], timeout: 10, context: "server", action: "stop" }
        const done = await this.dispatch(job, response)
        if (response.writableEnded || response.destroyed) return
        if (done.status !== 200) return void response.writeHead(done.status, { "Content-Type": "application/json" }).end(done.body)

        const play = (): Runner[] => [...this.runners.values()].filter(runner => runner.context !== "edit")
        const deadline = Date.now() + timeout * 1000
        while (play().some(runner => this.playing(runner)) && Date.now() < deadline && !response.destroyed) {
            await new Promise(wake => setTimeout(wake, 100))
        }
        if (response.destroyed) return
        const left = play().filter(runner => this.playing(runner)).map(runner => (runner.player ? `${runner.context}:${runner.player}` : runner.context))
        if (left.length) return answer(response, 504, { error: `Asked the play test to end, but ${left.join(", ")} still asks for scripts after ${timeout}s` })
        this.options.log("play test ended")
        answer(response, 200, { ok: true })
    }

    private changesSince(cursor: number): { cursor: number; patches: Patch[] } {
        const missed = this.history.filter(entry => entry.revision > cursor)
        const complete = cursor > 0 && (cursor === this.revision || missed[0]?.revision === cursor + 1)
        if (complete) return { cursor: this.revision, patches: missed.flatMap(entry => entry.patches) }
        return { cursor: this.revision, patches: [{ path: [], node: toWire(this.root) }] }
    }

    /** Hold a poll in `set` until it is woken, it ends, or `HOLD_MS` passes. */
    private hold(set: Set<() => void>, request: IncomingMessage): Promise<void> {
        return this.until(set, request, HOLD_MS)
    }

    private until(set: Set<() => void>, request: IncomingMessage, ms: number): Promise<void> {
        return new Promise(done => {
            const wake = (): void => {
                clearTimeout(timer)
                set.delete(wake)
                request.off("close", wake)
                done()
            }
            const timer = setTimeout(wake, Math.max(0, ms))
            set.add(wake)
            request.once("close", wake)
        })
    }
}

function answer(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value))
}

async function readBody(request: IncomingMessage): Promise<string> {
    let body = ""
    request.setEncoding("utf8")
    for await (const chunk of request) body += chunk
    return body
}

/** `given` is `expected`, compared in a time that says nothing of how much of it matched. */
function sameToken(given: string | undefined, expected: string): boolean {
    if (given === undefined) return false
    const a = Buffer.from(given)
    const b = Buffer.from(expected)
    return a.length === b.length && timingSafeEqual(a, b)
}
