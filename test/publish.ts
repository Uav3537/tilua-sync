/** `npm run test:publish`: `tilua-sync publish`, with a stand-in for Studio's
 *  window: no key is pressed. Its ports are not the other tests'. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect, type Serving } from "../src/connect.js"
import { publishOutcome, studioLogs, type StudioControl } from "../src/studio-window.js"
import { VERSION } from "../src/version.js"

const scratch = mkdtempSync(join(tmpdir(), "tilua-sync-publish-"))
// `connect` installs the plugin there.
process.env.LOCALAPPDATA = process.env.HOME = join(scratch, "home")
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown): void => {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}`)
    if (!ok) {
        failed++
        if (detail !== undefined) console.log(detail)
    }
}
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))
setTimeout(() => {
    console.log("FAIL test/publish.ts did not end in 60s")
    process.exit(1)
}, 60_000).unref()
const until = async (ready: () => boolean): Promise<boolean> => {
    for (let i = 0; i < 200 && !ready(); i++) await pause(50)
    return ready()
}

// Studio's log
{
    const started = "[FLog::StudioKeyEvents] publish request routing through state machine (publishType=1)\n[FLog::PublishSessionStateController] Go to PublishInProgress\n"
    const succeeded = "[FLog::StudioPublishStatusLabel] Publish succeeded for placeId 75; marking as published\n"
    check("log: begun, and then published", publishOutcome("", "75").state === "waiting" && publishOutcome(started, "75").state === "started"
        && publishOutcome(started + succeeded, "75").state === "published")
    check("log: another place's publish is not this one's", publishOutcome(started + succeeded, "7").state === "started")
    check("log: failed, and refused", publishOutcome(`${started}[FLog::PublishSessionStateController] Go to PublishFailed\n`, "75").state === "failed"
        && publishOutcome("[FLog::LocalPlacePublishRequestMediator] canPublish: refused, place is not dirty\r\n", "75").state === "refused")
    const logs = join(scratch, "logs")
    mkdirSync(logs)
    for (const name of ["0.7_20261223T131530Z_Studio_A_last.log", "0.7_20261223T141530Z_Studio_B_last.log", "0.7_20261223T131530Z_Player_C_last.log"]) writeFileSync(join(logs, name), "")
    const found = studioLogs(Date.UTC(2026, 11, 23, 13, 15, 29), logs)
    check("log: the one Studio began as it started", found.length === 1 && found[0].includes("Studio_A"), found)
}

/** A project whose compiler says what it was asked to build. */
function project(name: string): string {
    const folder = join(scratch, name)
    const compiler = join(folder, "node_modules", "@tilua", "compiler")
    mkdirSync(compiler, { recursive: true })
    mkdirSync(join(folder, "src"))
    writeFileSync(join(folder, "package.json"), "{}")
    writeFileSync(join(folder, "default.project.json"), JSON.stringify({ name, tree: { $className: "DataModel", ReplicatedStorage: { Shared: { $path: "src" } } } }))
    writeFileSync(join(folder, "tilua.config.json"), JSON.stringify({ rootDir: "src", sourceMap: ".tilua/sourcemap.json" }))
    writeFileSync(join(folder, "src", "Main.tilua"), "first")
    writeFileSync(join(compiler, "package.json"), JSON.stringify({ name: "@tilua/compiler", type: "module", main: "index.js" }))
    writeFileSync(join(compiler, "index.js"), `
import { readFileSync } from "node:fs"
import { join } from "node:path"
export const WRITTEN_BY_TILUA = "-- tilua"
export async function bundle({ root, type }) {
    const file = join(root, "src", "Main.tilua")
    const text = readFileSync(file, "utf8")
    return { code: "", type, files: [{ path: "Main.luau", code: "return '" + type + " " + text + "'" }],
        diagnostics: text.includes("wrong") ? [{ file, line: 1, column: 1, message: "a type error" }] : [] }
}`)
    return folder
}

/** A Studio window's plugin: what it has, as of the last change. */
function plugin(port: number, place: string, window: string) {
    const headers = { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION }
    const at = `place=${place}&window=${window}&name=Test`
    const gone = new AbortController()
    const studio = { has: "", seen: [] as string[], close: () => gone.abort() }
    void (async () => {
        const info = await (await fetch(`http://127.0.0.1:${port}/api/info?${at}`, { headers })).json() as { session: string }
        await fetch(`http://127.0.0.1:${port}/api/connect?${at}&session=${info.session}`, { method: "POST", headers })
        for (let cursor = 0; ;) {
            const answer = await (await fetch(`http://127.0.0.1:${port}/api/changes?cursor=${cursor}&${at}`, { headers, signal: gone.signal })).json() as { cursor: number; patches: unknown[] }
            cursor = answer.cursor
            const source = /return '([^']*)'/.exec(JSON.stringify(answer.patches))?.[1]
            if (source !== undefined) studio.seen.push(studio.has = source)
        }
    })().catch(() => {})
    return studio
}

const token = (folder: string) => (JSON.parse(readFileSync(join(folder, ".tilua", "connect.json"), "utf8")) as { token: string }).token
const failure = (serving: Serving, typeCheck = true, timeout = 5) =>
    serving.publish({ typeCheck, timeout }).then(() => "", error => (error as Error).message)

const folder = project("game")
const main = join(folder, "src", "Main.tilua")
let log = ""
let pressed: string[] = []
let onPress = async (): Promise<void> => {}
let foundPort = 0
let finds = 0
const control: StudioControl = {
    find: async from => {
        foundPort = from
        if (++finds === 1) throw new Error("the plugin's connection was not found")
        return { pid: 1, startedAt: 0, title: "Test - Roblox Studio" }
    },
    follow: () => {
        log = ""
        return () => log
    },
    press: async () => {
        pressed.push(studio.has)
        await onPress()
    },
}
const serving = await connect(folder, 34875, "developing", control)
check("publish: nothing connected, nothing published", /No Studio place is connected/.test(await failure(serving)) && !pressed.length)
const studio = plugin(34875, "75", "a")
await until(() => studio.has !== "")
check("publish: connect syncs a developing build", studio.has === "developing first", studio)

const published = "publish request routing through state machine\n[FLog::StudioPublishStatusLabel] Publish succeeded for placeId 75; x\n"
let duringPress = ""
onPress = async () => {
    // An edit while it publishes waits, and so does `run`.
    writeFileSync(main, "second")
    const ran = await fetch("http://127.0.0.1:34875/api/run", { method: "POST", headers: { Authorization: `Bearer ${token(folder)}` }, body: "{}" })
    await pause(600)
    duringPress = `${ran.status} ${studio.has}`
    log = published
}
const answer = await (await fetch("http://127.0.0.1:34875/api/publish", {
    method: "POST", headers: { Authorization: `Bearer ${token(folder)}` }, body: JSON.stringify({ typeCheck: true, timeout: 5 }),
})).json() as { place?: string; left?: string }
check("publish: the production build is in Studio when the key is pressed", pressed.join() === "production first" && foundPort > 0, pressed)
check("publish: a connection that ended while it was looked up is looked up again", finds === 2, finds)
check("publish: nothing else reaches Studio until it is published", duringPress === "409 production first", duringPress)
check("publish: answered with the place", answer.place === "75" && answer.left === "developing", answer)
check("publish: then the developing build is back, with the edit made meanwhile", await until(() => studio.has === "developing second"), studio)
check("publish: only with the token", (await fetch("http://127.0.0.1:34875/api/publish", { method: "POST", body: "{}" })).status === 401)

pressed = []
onPress = async () => { log = published }
writeFileSync(main, "wrong")
await until(() => studio.has === "developing wrong")
const typed = await failure(serving)
check("publish: type errors stop it before Studio gets it", /a type error/.test(typed) && !pressed.length && !studio.seen.includes("production wrong"), typed)
check("publish: unless --noCheck", await failure(serving, false) === "" && pressed.join() === "production wrong", pressed)
await until(() => studio.has === "developing wrong")
writeFileSync(main, "third")
await until(() => studio.has === "developing third")

onPress = async () => { throw new Error("a dialog is open in Studio") }
check("publish: a key not pressed is said, and developing goes on", /a dialog is open/.test(await failure(serving)) && await until(() => studio.has === "developing third"), studio)

const other = plugin(34875, "75", "b")
await until(() => other.has !== "")
pressed = []
check("publish: two windows of the place, neither is guessed", /2 Studio windows/.test(await failure(serving)) && !pressed.length)
other.close()
await pause(200)

onPress = async () => { log = "publish request routing through state machine\n" }
const slow = await failure(serving, true, 1)
await pause(800)
check("publish: when Studio may still be publishing, it keeps the production build", /keeps the production build/.test(slow) && studio.has === "production third", { slow, studio })
onPress = async () => { log = published }
check("publish: and the next one that ends goes back to developing", await failure(serving) === "" && await until(() => studio.has === "developing third"), studio)

studio.close()
serving.close()
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
