/** `npm run test:places`: which place a project syncs into, the window that
 *  picks between projects, and output too long to print. Its ports are not
 *  test/run.ts's, so the two can run at the same time. */
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { writeConnection } from "../src/client.js"
import { LIMIT } from "../src/output.js"
import { readPlace, writePlace, type SavedPlace } from "../src/place.js"
import { pluginSource } from "../src/plugin.js"
import type { InstanceNode } from "../src/project.js"
import { toLuauModule } from "../src/rules.js"
import { SyncServer, type SyncServerOptions } from "../src/server.js"
import { VERSION } from "../src/version.js"

const here = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), "tilua-sync-places-"))
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown): void => {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}`)
    if (!ok) {
        failed++
        if (detail !== undefined) console.log(detail)
    }
}
const root: InstanceNode = {
    name: "game", className: "DataModel", properties: {}, attributes: {}, tags: [], ignoreUnknown: true, children: [], filePaths: [], hash: "",
}
const asPlugin = { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION }
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))

async function serve(port: number, options: Partial<SyncServerOptions> = {}) {
    const server = new SyncServer({ name: "x", placeIds: undefined, root, onTree: () => {}, log: () => {}, token: "k", ...options })
    await server.listen(port)
    const base = `http://127.0.0.1:${port}`
    const get = (route: string) => fetch(`${base}${route}`, { headers: asPlugin })
    const post = (route: string, body?: string) => fetch(`${base}${route}`, { method: "POST", headers: asPlugin, body })
    const info = async (query: string) => await (await get(`/api/info?${query}`)).json() as { session: string; approved: boolean; saved?: { place: string } }
    const connect = async (query: string) => post(`/api/connect?${query}&session=${(await info(query)).session}`)
    const run = (body: object) => fetch(`${base}/api/run`, { method: "POST", headers: { Authorization: "Bearer k" }, body: JSON.stringify(body) })
    return { server, get, post, info, connect, run, base }
}

// The server: only the place Connect was last clicked for syncs
{
    const saved: (SavedPlace | undefined)[] = []
    const { server, get, post, info, connect } = await serve(34870, { onPlace: place => saved.push(place) })
    check("place: none may sync before a click", (await get("/api/changes?cursor=0&place=5&window=a")).status === 403 && !(await info("place=5&window=a")).approved)
    check("place: nor send its tree, nor take scripts", (await post("/api/tree?place=5&window=a", "{}")).status === 403 && (await get("/api/jobs?place=5&window=a&context=edit")).status === 403)
    check("place: a click meant for another run of connect is refused", (await post("/api/connect?place=5&window=a&session=old")).status === 409 && !saved.length)
    await connect("place=5&window=a&name=Five")
    check("place: the click is saved", JSON.stringify(saved) === JSON.stringify([{ placeId: "5", name: "Five" }]), saved)
    const first = await (await get("/api/changes?cursor=0&place=5&window=a")).json() as { cursor: number }
    check("place: then it syncs, in any window of it", (await info("place=5&window=other")).approved && !(await info("place=6&window=b")).approved)
    const held = get(`/api/changes?cursor=${first.cursor}&place=5&window=a`)
    const heldJobs = get("/api/jobs?place=5&window=a&context=edit")
    await pause(50)
    await connect("place=6&window=b&name=Six")
    check("place: another's click takes over, and the one before is let go at once", (await held).status === 403 && (await heldJobs).status === 403 && saved.at(-1)?.placeId === "6")
    await connect("place=0&window=c&name=Draft")
    check("place: an unpublished one syncs in its own window alone", (await info("place=0&window=c")).approved && !(await info("place=0&window=d")).approved && !(await info("place=6&window=b")).approved)
    check("place: and is never saved", saved.at(-1)?.placeId === "6" && (await info("place=0&window=c")).saved?.place === "6", saved)
    await connect("place=6&window=b&name=Six")
    await post("/api/disconnect?place=6&window=b")
    check("place: Disconnect forgets it", saved.at(-1) === undefined && !(await info("place=6&window=b")).approved)
    server.close()

    const listed = await serve(34871, { placeIds: ["7", "8"], onPlace: place => saved.push(place) })
    const count = saved.length
    check("servePlaceIds: every place in it may sync, and no other", (await listed.info("place=7&window=a")).approved && (await listed.info("place=8&window=b")).approved && !(await listed.info("place=9&window=c")).approved)
    check("servePlaceIds: a click does not get past it", (await listed.connect("place=9&window=c")).status === 403)
    await listed.post("/api/disconnect?place=7&window=a")
    check("servePlaceIds: a window that disconnected takes nothing until its next click", !(await listed.info("place=7&window=a")).approved && (await listed.info("place=8&window=b")).approved)
    await listed.connect("place=7&window=a")
    check("servePlaceIds: and nothing is saved", (await listed.info("place=7&window=a")).approved && saved.length === count)
    listed.server.close()

    const folder = join(scratch, "saved")
    check("place.json: none is no place", readPlace(folder) === undefined)
    writePlace(folder, { placeId: "5", name: "Five" })
    check("place.json: read back", JSON.stringify(readPlace(folder)) === '{"placeId":"5","name":"Five"}')
    writeFileSync(join(folder, ".tilua", "place.json"), '{ "placeId": "0" }')
    check("place.json: an unpublished place in it is no place", readPlace(folder) === undefined)
    writeFileSync(join(folder, ".tilua", "place.json"), "{ nope")
    check("place.json: a broken one is no place", readPlace(folder) === undefined)
    writePlace(folder, undefined)
    check("place.json: taken away", !existsSync(join(folder, ".tilua", "place.json")))
}

// A long result comes in parts, in any order
{
    const { server, get, post, run } = await serve(34872, { savedPlace: { placeId: "1", name: "" }, runnerWait: 100 })
    const polled = get("/api/jobs?place=1&context=edit")
    await pause(50)
    const ran = run({ name: "-e", source: "", args: [], timeout: 5 })
    const { jobs: [job] } = await (await polled).json() as { jobs: { id: string }[] }
    const result = { ok: true, output: [], values: [], texts: ["é".repeat(1000)] }
    const body = JSON.stringify({ id: job.id, result })
    const pieces = [body.slice(0, 300), body.slice(300, 700), body.slice(700)]
    for (const n of [3, 1, 2]) await post(`/api/jobs/result?place=1&id=${job.id}&part=${n}&parts=3`, pieces[n - 1])
    check("parts: a result sent in parts is whole", JSON.stringify(await (await ran).json()) === JSON.stringify(result))
    await post("/api/logs?place=1", JSON.stringify({ context: "edit", entries: Array.from({ length: 50_010 }, (_, i) => ({ time: i + 1, level: "info", text: String(i) })) }))
    const logs = await (await fetch("http://127.0.0.1:34872/api/logs", { headers: { Authorization: "Bearer k" } })).json() as { entries: unknown[]; dropped: number }
    check("logs: says how many lines were not kept", logs.entries.length === 50_000 && logs.dropped === 10, logs.dropped)
    server.close()
}

// The window, under Luau
const mock = `SERVER_VERSION = "${VERSION}"\n${readFileSync(join(here, "mock.luau"), "utf8")}`
const plugin = pluginSource()
const empty = "{ cursor = 1, patches = {} }"
function inStudio(name: string, projects: string, assertions: string, setup = ""): void {
    const file = join(scratch, `${name.replace(/\W+/g, "-")}.luau`)
    writeFileSync(file, [
        mock, `RESPONSES = { [0] = ${empty} }`, `PROJECTS = ${projects}`, setup, plugin,
        `local function assertThat(ok, what) if not ok then error("FAILED: " .. what, 0) end end
local status, detail = ui[4], ui[5]
local function asked(port) return table.find(changesAsked, port) ~= nil end`,
        assertions,
    ].join("\n"))
    const ran = spawnSync("luau", [file], { encoding: "utf8" })
    check(name, ran.status === 0, ran.stdout + ran.stderr)
}
const project = (session: string, more = ""): string => `{ name = "shop", session = "${session}", folder = "code/${session}", placeIds = {}, places = {}, approved = false, ${more} }`
const own = 'approved = true, saved = { place = "123", name = "Place" }'
const others = 'saved = { place = "999", name = "Live" }'

inStudio("window: every project served is shown, and a click picks one", `{ [34880] = ${project("a")}, [34882] = ${project("b")} }`, `
runToEnd(20)
assertThat(status.Text == "Choose a project", status.Text)
assertThat(cardButton(34880).Parent.Visible and not cardButton(34881).Parent.Visible and cardButton(34882).Parent.Visible, "a card for each")
assertThat(#changesAsked == 0, "nothing connects by itself")
clickAction(34882)
runToEnd(20)
assertThat(status.Text == "Connected" and asked(34882) and not asked(34880), "the one clicked connects")
assertThat(cardButton(34882).Text == "Disconnect" and cardButton(34880).Text == "Switch to this", cardButton(34880).Text)
`)
inStudio("window: the project that syncs into this place connects by itself, on any port", `{ [34880] = ${project("a")}, [34883] = ${project("b", own)} }`, `
runToEnd(20)
assertThat(status.Text == "Connected" and asked(34883) and not asked(34880), status.Text)
`)
inStudio("window: of two that sync into this place, neither connects by itself", `{ [34880] = ${project("a", own)}, [34881] = ${project("b", own)} }`, `
runToEnd(20)
assertThat(status.Text == "Choose a project" and #changesAsked == 0, status.Text)
assertThat(#warnings == 1 and string.find(warnings[1], "several projects", 1, true) ~= nil, "said once")
`)
inStudio("window: a project of another place takes two clicks", `{ [34880] = ${project("a", others)} }`, `
runToEnd(20)
assertThat(status.Text == "Project found" and #changesAsked == 0, "it does not connect by itself")
clickAction()
runToEnd(20)
assertThat(#requested == 0 and #changesAsked == 0, "one click only asks")
assertThat(cardButton(34880).Text == "Overwrite this place", cardButton(34880).Text)
clickAction()
runToEnd(20)
assertThat(status.Text == "Connected", status.Text)
`)
inStudio("window: a click is for the project shown, not another that took its port", `{ [34880] = ${project("a")} }`, `
runToEnd(20)
PROJECTS[34880].session = "b"
clickAction()
assertThat(#changesAsked == 0 and status.Text ~= "Connected", "refused")
assertThat(#warnings == 1, table.concat(warnings, "; "))
`)
inStudio("window: a project started later on the port is not connected by the click before", `{ [34880] = ${project("a")} }`, `
runToEnd(20)
clickAction()
runToEnd(20)
assertThat(status.Text == "Connected", status.Text)
clickAction()
PROJECTS[34880] = ${project("b")}
local before = #changesAsked
runToEnd(20)
assertThat(status.Text == "Project found" and #changesAsked == before, status.Text)
`)
inStudio("window: switching lets the project before go", `{ [34880] = ${project("a", own)}, [34881] = ${project("b")} }`, `
runToEnd(20)
assertThat(asked(34880), "the first connected")
clickAction(34881)
runToEnd(20)
assertThat(status.Text == "Connected" and string.find(detail.Text, "34881", 1, true) ~= nil, detail.Text)
assertThat(PROJECTS[34880].approved == false and PROJECTS[34881].approved == true, "the first is told")
`)
inStudio("window: one of another version does not stop the rest", `{ [34880] = ${project("a", 'version = "0.0.1"')}, [34881] = ${project("b", own)} }`, `
runToEnd(20)
assertThat(status.Text == "Connected" and asked(34881) and not asked(34880), status.Text)
assertThat(cardButton(34880).Text == "Not available", cardButton(34880).Text)
`)

// Nothing is cut in the plugin, and what is long is sent in parts
inStudio("output: a table is shown whole, and a long result is sent in parts", `{ [34880] = ${project("a", own)} }`, `
runToEnd(60)
local result
local parts = {}
for i, body in posted do
	if type(body) == "table" and body.id == "t" then
		result = body.result
	elseif type(body) == "string" and string.find(requested[i], "&id=long&part=", 1, true) then
		parts[tonumber(string.match(requested[i], "&part=(%d+)"))] = body
	end
end
assertThat(result and result.ok, "it ran: " .. tostring(result and result.error and result.error.message))
assertThat(#result.values[1] == 1000 and result.values[1][1000] == 1000, "every entry, as data")
assertThat(string.find(result.texts[1], ", 999, 1000}", 1, true) ~= nil, "every entry, as text")
assertThat(not string.find(result.texts[2], "not shown", 1, true), "twenty tables deep")
assertThat(string.find(result.texts[3], "more, not shown>", 1, true) ~= nil and #result.values[3] < 300000, "one past any reading says what it leaves out")
assertThat(string.find(result.texts[4], "{<deeper than 64 tables, not shown>}", 1, true) ~= nil, "and one too deep")
assertThat(#parts == 3 and table.concat(parts) == LONG, "in parts: " .. #parts)
for _, part in parts do
	assertThat(#part <= 200000 and utf8.len(part) ~= nil, "no part ends inside a character")
end
`, `
LONG = "x" .. string.rep("\\u{e9}", 250000)
JOBS = ${toLuauModule([
    { id: "t", name: "t.luau", args: [], timeout: 5, source: [
        "local many, deep, huge, deeper = {}, {}, {}, {}",
        "for i = 1, 1000 do many[i] = i end",
        "local at = deep for _ = 1, 20 do at.n = {} at = at.n end",
        "for i = 1, 300000 do huge[i] = i end",
        "at = deeper for _ = 1, 100 do at.n = {} at = at.n end",
        "return many, deep, huge, deeper",
    ].join("\n") },
    { id: "long", name: "long.luau", args: [], timeout: 5, source: "return 1" },
]).replace("return ", "")}
game:GetService("HttpService").JSONEncode = function(_, value)
	return if type(value) == "table" and value.id == "long" then LONG else value
end`)

// The commands: what is too long goes to a file, and what is printed says where
{
    const folder = join(scratch, "cli")
    mkdirSync(folder)
    const { server, get, post } = await serve(34873, { savedPlace: { placeId: "1", name: "" } })
    writeConnection(folder, { port: 34873, token: "k", pid: process.pid })
    const long = Array.from({ length: 5000 }, (_, i) => `line ${i}`)
    const table = { list: Array.from({ length: 1000 }, (_, i) => i), at: { $type: "Vector3", value: [1, 2, 3] } }
    let serving = true
    const studio = (async () => {
        while (serving) {
            const { jobs } = await get("/api/jobs?place=1&context=edit").then(r => r.json()).catch(() => ({ jobs: [] })) as { jobs?: { id: string; source: string }[] }
            for (const job of jobs ?? []) {
                const fails = job.source === "fail"
                if (job.source === "table") {
                    await post("/api/jobs/result?place=1", JSON.stringify({ id: job.id, result: { ok: true, output: [], values: [table], texts: ["t"] } }))
                    continue
                }
                await post("/api/jobs/result?place=1", JSON.stringify({ id: job.id, result: {
                    ok: !fails, output: long.map(text => ({ kind: "print", text })), values: [1], texts: ["1"],
                    ...(fails && { error: { message: "-e:1: boom", traceback: "" } }),
                } }))
            }
        }
    })()
    const cli = join(here, "..", "src", "cli.ts")
    const tsx = import.meta.resolve("tsx")
    const command = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>(done => {
        const child = spawn(process.execPath, ["--import", tsx, cli, ...args], { cwd: folder })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", chunk => { stdout += chunk })
        child.stderr.on("data", chunk => { stderr += chunk })
        child.on("close", status => done({ status, stdout, stderr }))
    })
    const whole = `${long.join("\n")}\n1\n`
    const saved = (stdout: string): string => readFileSync(stdout.split("\n")[1], "utf8")
    const [short, full, json, failing] = await Promise.all([
        command("run", "-e", "x"), command("run", "-e", "x", "--full"), command("run", "-e", "x", "--json"), command("run", "-e", "fail"),
    ])
    check("output: too long is said, with the file it is in", short.status === 0 && short.stdout.startsWith("Output too long (") && short.stdout.length < LIMIT, short.stdout.slice(0, 500))
    check("output: the file has all of it", saved(short.stdout) === whole)
    check("output: --full prints it all", full.stdout === whole)
    check("output: --json is one whole line of JSON", (JSON.parse(json.stdout) as { output: unknown[] }).output.length === 5000)
    type Json = { values: { list: number[]; at: unknown }[]; fullOutput?: string }
    const [cut, uncut] = (await Promise.all([command("run", "-e", "table", "--json"), command("run", "-e", "table", "--json", "--full")])).map(ran => JSON.parse(ran.stdout) as Json)
    check("output: --json has the first 200 entries, and the file with the rest", cut.values[0].list.length === 200 && JSON.stringify(cut.values[0].at) === JSON.stringify(table.at)
        && JSON.stringify((JSON.parse(readFileSync(cut.fullOutput!, "utf8")) as Json).values[0]) === JSON.stringify(table), cut)
    check("output: --json --full has them all", uncut.values[0].list.length === 1000 && uncut.fullOutput === undefined)
    check("output: an error is printed beside a long output", failing.status === 1 && failing.stderr === "-e:1: boom\n" && failing.stdout.startsWith("Output too long ("), failing.stderr)
    await post("/api/logs?place=1", JSON.stringify({ context: "edit", entries: long.map(text => ({ time: 1000, level: "info", text })) }))
    const logs = await command("logs")
    check("output: logs too, showing the latest", logs.stdout.startsWith("Output too long (") && logs.stdout.trimEnd().endsWith("line 4999") && saved(logs.stdout).split("\n").length === 5001)
    check("output: the files are in .tilua", readdirSync(join(folder, ".tilua", "output")).length === 4)
    serving = false
    server.close()
    await studio
}

console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
