/** `npm test`: the tree against `rojo sourcemap` itself, the server over HTTP,
 *  and the plugin run under Luau against a mock of Studio. */
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { diff, toWire } from "../src/diff.js"
import { buildProject, projectPaths, type InstanceNode } from "../src/project.js"
import { toLuauModule } from "../src/rules.js"
import { forgetConnection, writeConnection } from "../src/client.js"
import { SyncServer } from "../src/server.js"
import { merge, toMapNode } from "../src/sourcemap.js"
import { placeMapper } from "../src/places.js"
import { pluginSource } from "../src/plugin.js"
import { VERSION } from "../src/version.js"

const here = dirname(fileURLToPath(import.meta.url))
const fixture = join(here, "fixture")
const scratch = mkdtempSync(join(tmpdir(), "tilua-sync-"))
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown): void => {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}`)
    if (!ok) {
        failed++
        if (detail !== undefined) console.log(detail)
    }
}

interface Shape { name: string; className: string; children?: Shape[] }
const shape = (node: Shape): string[] => {
    const lines: string[] = []
    const walk = (at: Shape, path: string): void => {
        const line = `${path}/${at.name}:${at.className}`
        lines.push(line)
        for (const child of at.children ?? []) walk(child, line)
    }
    walk(node, "")
    return lines.sort()
}

function againstRojo(folder: string, label: string): void {
    const text = execFileSync("rojo", ["sourcemap", "--include-non-scripts"], { cwd: folder, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] })
    const theirs = shape(JSON.parse(text) as Shape)
    const ours = shape(buildProject(join(folder, "default.project.json")).root)
    const missing = theirs.filter(line => !ours.includes(line))
    const extra = ours.filter(line => !theirs.includes(line))
    check(`${label}: the same tree as rojo sourcemap (${ours.length} instances)`, !missing.length && !extra.length, { missing, extra })
}

againstRojo(fixture, "fixture")
const abr = join(here, "..", "..", "..", "ABR")
if (existsSync(abr)) againstRojo(abr, "ABR")

const built = buildProject(join(fixture, "default.project.json"))
const find = (node: InstanceNode, ...names: string[]): InstanceNode =>
    names.reduce((at, name) => at.children.find(child => child.name === name)!, node)
// What a compile is told the files' folder is: whether the project reads outDir
check("projectPaths lists every $path the tree names",
    built.paths.every(path => !path.startsWith(join(fixture, "src")) || projectPaths(join(fixture, "default.project.json")).some(named => path.startsWith(named))),
    projectPaths(join(fixture, "default.project.json")))
check("$path node owns its contents", !find(built.root, "ReplicatedStorage", "Shared").ignoreUnknown)
check("a node without $path leaves the rest", find(built.root, "ReplicatedStorage").ignoreUnknown && built.root.ignoreUnknown)
check("meta: ignoreUnknownInstances", find(built.root, "ReplicatedStorage", "Shared", "Mod").ignoreUnknown)
check("meta: className on a folder", find(built.root, "ReplicatedStorage", "Shared", "Meta").className === "Configuration")
const luau = String(find(built.root, "ReplicatedStorage", "Shared", "Data").properties.Source)
const data = join(scratch, "data.luau")
writeFileSync(data, luau)
const parsed = spawnSync("luau", [data], { encoding: "utf8" })
check(".json is a Luau module that runs", parsed.status === 0 && luau.includes('["if"] = "x\\ny"'), { luau, stderr: parsed.stderr })

// Changing one file sends that file, not the tree
const copy = join(scratch, "copy")
cpSync(fixture, copy, { recursive: true })
const before = buildProject(join(copy, "default.project.json")).root
writeFileSync(join(copy, "src/shared/Mod.luau"), "return 100\n")
const edited = buildProject(join(copy, "default.project.json")).root
const patches = diff(before, edited)
check("one file changed is one patch", patches.length === 1 && patches[0].node.name === "Mod", patches)
writeFileSync(join(copy, "src/shared/New.luau"), "return 5\n")
const added = buildProject(join(copy, "default.project.json")).root
const addedPatches = diff(edited, added)
check("a new file patches its folder", addedPatches.length === 1 && addedPatches[0].node.name === "Shared", addedPatches)

// A file that does not parse stops the build rather than dropping the instance
writeFileSync(join(copy, "src/shared/Tree.model.json"), "{ nope")
let threw = false
try {
    buildProject(join(copy, "default.project.json"))
} catch {
    threw = true
}
check("a broken model.json stops the build", threw)

// Merge: what the project does not map comes from Studio
const map = merge(
    toMapNode(built.root, fixture),
    { name: "Place", className: "DataModel", children: [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [{ name: "Assets", className: "Folder" }] }] },
)!
const replicated = map.children!.find(child => child.name === "ReplicatedStorage")!
check("merge keeps both sides", replicated.children!.some(c => c.name === "Assets") && replicated.children!.some(c => c.name === "Shared"))

// What the compiler made exists only in memory
const memory = new Map([
    [join(copy, "src/shared/Compiled.luau"), "return 'compiled'\n"],
    [join(copy, "src/server/Run.server.luau"), "print('run')\n"],
    [join(copy, "src/shared/Net/init.luau"), "return 'from memory'\n"],
])
writeFileSync(join(copy, "src/shared/Tree.model.json"), '{ "className": "Folder" }')
const overlaid = buildProject(join(copy, "default.project.json"), { overlay: memory }).root
check("a file in memory is an instance", find(overlaid, "ReplicatedStorage", "Shared", "Compiled").properties.Source === "return 'compiled'\n")
check("a script in memory has its class", find(overlaid, "ServerScriptService", "Run").className === "Script")
check("memory wins over the disk", find(overlaid, "ReplicatedStorage", "Shared", "Net").properties.Source === "return 'from memory'\n")
const redirected = buildProject(join(copy, "default.project.json"), {
    redirect: path => path.replace(`${join(copy, "src")}`, join(copy, "src")),
    overlay: memory,
})
check("a sourcemap names a memory file by its own path", JSON.stringify(toMapNode(redirected.root, copy)).includes('"src/shared/Compiled.luau"'))

// The server over HTTP
let tree = ""
const server = new SyncServer({ name: "x", placeIds: ["123"], root: before, onTree: text => { tree = text }, log: () => {} })
await server.listen(34899)
const call = (route: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:34899${route}`, { ...init, headers: { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION } })
check("a request without the header is refused", (await fetch("http://127.0.0.1:34899/api/info")).status === 400)
check("a place not in servePlaceIds is refused", (await call("/api/changes?cursor=0&place=9")).status === 403)
const first = await (await call("/api/changes?cursor=0&place=123")).json() as { cursor: number; patches: { path: unknown[] }[] }
check("the first poll gets the whole tree", first.patches.length === 1 && first.patches[0].path.length === 0)
const held = call(`/api/changes?cursor=${first.cursor}&place=123`)
await new Promise(done => setTimeout(done, 50))
server.update(edited)
const second = await (await held).json() as { cursor: number; patches: { node: { name: string } }[] }
check("a held poll wakes with the change", second.patches.length === 1 && second.patches[0].node.name === "Mod")
await call("/api/tree?place=123", { method: "POST", body: "{}" })
check("Studio's tree reaches the project", tree === "{}")
server.close()

// The plugin, under Luau, against the mock
const mock = `SERVER_VERSION = "${VERSION}"\n${readFileSync(join(here, "mock.luau"), "utf8")}`
const plugin = pluginSource()
check("the plugin installed is stamped with this version", plugin.includes(`local VERSION = "${VERSION}"`) && !plugin.includes("__VERSION__"))
const whole = { cursor: 1, patches: [{ path: [], node: toWire(built.root) }] }
const change = {
    cursor: 2,
    patches: [{
        path: [["ReplicatedStorage", "ReplicatedStorage"], ["Shared", "Folder"], ["Mod", "ModuleScript"]],
        node: { name: "Mod", className: "ModuleScript", properties: { Source: "return 100\n" }, hash: "h", ignoreUnknown: true },
    }],
}
const responses = toLuauModule([whole, change]).replace("return ", "")
const assertions = `
runToEnd()
local function assertThat(ok, what)
	if not ok then
		error("FAILED: " .. what, 0)
	end
end
local RS = child(game, "ReplicatedStorage")
assertThat(child(RS, "Assets") ~= nil, "an unmapped instance stays")
assertThat(child(RS, "Shared", "Stale") == nil, "what a $path does not have goes")
assertThat(child(RS, "Shared", "Mod").Source == "return 100\\n", "a patch changes the source")
assertThat(child(RS, "Shared", "Net").ClassName == "ModuleScript", "init.luau is the folder")
assertThat(child(RS, "Shared", "Net", "Remote").ClassName == "RemoteEvent", "model.json")
assertThat(child(RS, "Shared", "Tree", "V").Value == 5, "model.json children and properties")
assertThat(child(RS, "Shared", "Strings").Entries[1].Key == "Hello", "csv")
assertThat(child(RS, "Named").Archivable == false, "$properties on a named instance")
local base = child(game, "Workspace", "Base")
assertThat(base.Anchored == true, "bool")
assertThat(base.Size.args[1] == 4, "implicit Vector3")
assertThat(base.Color.args[1] == 1, "implicit Color3")
assertThat(base.Material.Name == "Neon", "implicit enum")
assertThat(base.Position.args[2] == 5, "explicit Vector3")
assertThat(base:GetAttribute("Health") == 10, "attribute")
assertThat(child(game, "Workspace", "Mine") ~= nil, "Workspace keeps what it had")
assertThat(child(game, "Workspace", "Terrain") ~= nil, "Terrain stays")
assertThat(child(game, "StarterPlayer").NameDisplayDistance == 0, "a service's own property")
assertThat(child(game, "StarterPlayer", "StarterPlayerScripts", "Client", "Main").ClassName == "LocalScript", "client script")
assertThat(child(game, "ServerScriptService", "Main").ClassName == "Script", "$path on a service")
assertThat(#warnings == 0, "warnings: " .. table.concat(warnings, "; "))
`
// The responses are by revision: index 0 is the first poll.
const script = join(scratch, "plugin-test.luau")
writeFileSync(script, `${mock}\nlocal list = ${responses}\nRESPONSES = { [0] = list[1], [1] = list[2] }\nPLACE_IDS = { 123 }\n${plugin}\n${assertions}`)
const run = spawnSync("luau", [script], { encoding: "utf8" })
check("the plugin applies the project to Studio", run.status === 0, run.stdout + run.stderr)

// A build goes into Studio in one step: whenever a play test starts, every script is of
// one build, one too long to assign among them
{
    const shared = [["ReplicatedStorage", "ReplicatedStorage"], ["Shared", "Folder"]]
    const names = ["Mod", "Long", "Last"]
    const build = (n: number) => names.map(name => ({
        name, className: "ModuleScript", hash: `${name}${n}`,
        properties: { Source: `return ${n} --${name === "Long" ? "x".repeat(250_000) : ""}` },
        ...(name === "Long" && { ignoreUnknown: true, children: [{ name: "Inner", className: "Folder", hash: "i" }] }),
    }))
    const atOnce = toLuauModule([
        whole,
        { cursor: 2, patches: [{ path: shared, node: { name: "Shared", className: "Folder", hash: "a", children: build(1) } }] },
        { cursor: 3, patches: build(2).map(node => ({ path: [...shared, [node.name, node.className]], node })) },
        // One of these has nowhere to go: none is applied, and the whole tree is asked for
        { cursor: 4, patches: build(3).map(node => ({ path: [...shared, [node.name === "Last" ? "Gone" : node.name, node.className]], node })) },
    ]).replace("return ", "")
    const file = join(scratch, "plugin-at-once-test.luau")
    writeFileSync(file, `${mock}
local list = ${atOnce}
RESPONSES = { [0] = list[1], [1] = list[2], [2] = list[3], [3] = list[4] }
PLACE_IDS = { 123 }
${plugin}
local shared = child(game, "ReplicatedStorage", "Shared")
local seen, order, mixed = {}, {}, nil
openDocuments = {}
local kept
for _ = 1, 200 do
	runToEnd(1)
	local builds = {}
	for _, name in { "Mod", "Long", "Last" } do
		local script = child(shared, name)
		table.insert(builds, script and string.match(script.Source, "^return (%d) %-%-") or "none")
	end
	local state = table.concat(builds, ",")
	if not seen[state] then
		seen[state] = true
		table.insert(order, state)
	end
	if state == "1,1,1" and not kept then
		openDocuments[child(shared, "Mod")] = true
		kept = Instance.new("Folder")
		kept.Name = "Kept"
		kept.Parent = child(shared, "Long")
		child(shared, "Long"):SetAttribute("mine", 7)
	end
end
order = table.concat(order, " ")
assert(string.find(order, "none,none,none 1,1,1 2,2,2", 1, true) == 1, "builds seen (Mod,Long,Last): " .. order)
assert(not string.find(order, "3", 1, true), "a patch with nowhere to go holds back the others: " .. order)
assert(kept and kept.Parent and kept.Parent.Name == "Long" and kept.Parent:GetAttribute("mine") == 7, "a script replaced keeps what is Studio's")
`)
    const ran = spawnSync("luau", [file], { encoding: "utf8" })
    check("the plugin puts a build in Studio in one step", ran.status === 0, (ran.stdout + ran.stderr).slice(-2000))
}

// The window: without servePlaceIds nothing happens until its button is clicked
const clicks = `
local function assertThat(ok, what)
	if not ok then
		error("FAILED: " .. what, 0)
	end
end
local status = ui[4]
local button = cardButton(34880)
local shared = child(game, "ReplicatedStorage", "Shared")
runToEnd(10)
assertThat(status.Text == "Project found", "the project is shown: " .. status.Text)
assertThat(button.Text == "Connect", "the button offers to connect")
assertThat(child(shared, "Stale") ~= nil, "nothing is overwritten before the click")
clickAction()
runToEnd()
assertThat(status.Text == "Connected", "connected: " .. status.Text)
assertThat(button.Text == "Disconnect", "the button offers to disconnect")
assertThat(child(shared, "Stale") == nil, "the click syncs")
clickAction()
assertThat(button.Text == "Connect" and status.Text ~= "Connected", "disconnected: " .. status.Text)
`
const clickScript = join(scratch, "plugin-click-test.luau")
writeFileSync(clickScript, `${mock}\nlocal list = ${responses}\nRESPONSES = { [0] = list[1], [1] = list[2] }\nPLACE_IDS = {}\n${plugin}\n${clicks}`)
const clickRun = spawnSync("luau", [clickScript], { encoding: "utf8" })
check("the window connects and disconnects", clickRun.status === 0, clickRun.stdout + clickRun.stderr)

const shut = `
runToEnd(10)
local status = ui[4]
assert(status.Text == "Not available", status.Text)
assert(child(game, "ReplicatedStorage", "Shared", "Stale") ~= nil, "a place not listed is left alone")
clickAction()
runToEnd(10)
assert(child(game, "ReplicatedStorage", "Shared", "Stale") ~= nil, "a click does not get past servePlaceIds")
`
const shutScript = join(scratch, "plugin-shut-test.luau")
writeFileSync(shutScript, `${mock}\nRESPONSES = {}\nPLACE_IDS = { 999 }\n${plugin}\n${shut}`)
const shutRun = spawnSync("luau", [shutScript], { encoding: "utf8" })
check("a place not in servePlaceIds cannot connect", shutRun.status === 0, shutRun.stdout + shutRun.stderr)

// A server of another version: said in the window and once in Output, and nothing connects
const mismatched = (version: string, shown: string) => `
SERVER_VERSION = ${version}
runToEnd(10)
local status, detail = ui[4], ui[5]
assert(status.Text == "Version mismatch", status.Text)
assert(string.find(detail.Text, "This plugin is ${VERSION}, tilua-sync is ${shown}.", 1, true) == 1, detail.Text)
assert(#warnings == 1 and string.find(warnings[1], "[tilua-sync]: version mismatch", 1, true) == 1, table.concat(warnings, "; "))
clickAction()
runToEnd(10)
assert(status.Text == "Version mismatch", "a click does not get past it: " .. status.Text)
assert(child(game, "ReplicatedStorage", "Shared", "Stale") ~= nil, "nothing is overwritten")
SERVER_VERSION = "${VERSION}"
runToEnd()
assert(status.Text == "Connected", "connects once they are the same: " .. status.Text)
`
for (const [label, version, shown] of [["another version", '"0.0.1"', "0.0.1"], ["one from before versions", "nil", "an older version"]]) {
    const file = join(scratch, "plugin-mismatch-test.luau")
    writeFileSync(file, `${mock}\nlocal list = ${responses}\nRESPONSES = { [0] = list[1], [1] = list[2] }\nPLACE_IDS = { 123 }\n${plugin}\n${mismatched(version, shown)}`)
    const ran = spawnSync("luau", [file], { encoding: "utf8" })
    check(`a server of ${label}: the window says so, and nothing connects`, ran.status === 0, ran.stdout + ran.stderr)
}

// The other way round: the server refuses a plugin of another version
{
    const said: string[] = []
    const versioned = new SyncServer({ name: "x", placeIds: undefined, root: before, savedPlace: { placeId: "1", name: "P" }, onTree: () => {}, log: line => said.push(line), token: "secret", runnerWait: 50 })
    await versioned.listen(34893)
    const base = "http://127.0.0.1:34893"
    const as = (route: string, version?: string) => fetch(`${base}${route}`, {
        headers: { "X-Tilua-Sync": "1", ...(version !== undefined && { "X-Tilua-Sync-Version": version }) },
    })
    const commands = { Authorization: "Bearer secret" }
    const info = await as("/api/info", "0.0.1")
    check("version: another version's plugin is told this one's", info.status === 200 && (await info.json() as { version: string }).version === VERSION)
    check("version: and gets nothing else", (await as("/api/changes?cursor=0&place=1", "0.0.1")).status === 409 && (await as("/api/jobs?place=1", "0.0.1")).status === 409)
    check("version: connect says so once", said.length === 1 && said[0].startsWith(`error: The Studio plugin is 0.0.1 and this tilua-sync is ${VERSION}`), said)
    const ran = await fetch(`${base}/api/run`, { method: "POST", headers: commands, body: JSON.stringify({ name: "-e", source: "return 1", args: [], timeout: 5 }) })
    check("version: run says why nothing takes the script", ran.status === 503 && /The Studio plugin is 0\.0\.1/.test(await ran.text()))
    const shown = await (await fetch(`${base}/api/status`, { headers: commands })).json() as { mismatch: string | null }
    check("version: status says so", /0\.0\.1/.test(shown.mismatch ?? ""), shown)
    const old = await as("/api/info")
    check("version: a plugin from before versions is refused, with the reason", old.status === 409 && /an older version/.test(await old.text()))
    check("version: this version's plugin connects", (await as("/api/changes?cursor=0&place=1", VERSION)).status === 200)
    versioned.close()
}

// A request Studio blocks is said in the window: every place the plugin loads in looks
const blocked = `
local status = ui[4]
runToEnd(10)
assert(#warnings == 0, "nothing said in Output before a connection: " .. table.concat(warnings, "; "))
assert(string.find(ui[5].Text, "private/reserved", 1, true) ~= nil, "the window has Studio's reason: " .. ui[5].Text)
BLOCKED = nil
runToEnd()
assert(status.Text == "Connected", "connects once it may: " .. status.Text)
`
const blockedScript = join(scratch, "plugin-blocked-test.luau")
writeFileSync(blockedScript, `${mock}\nlocal list = ${responses}\nRESPONSES = { [0] = list[1], [1] = list[2] }\nPLACE_IDS = { 123 }\nBLOCKED = "Request to private/reserved IP addresses is not allowed"\n${plugin}\n${blocked}`)
const blockedRun = spawnSync("luau", [blockedScript], { encoding: "utf8" })
check("a request Studio blocks is said in the window, with its reason", blockedRun.status === 0, blockedRun.stdout + blockedRun.stderr)

// Ownership: what is added under a `$path` goes; anywhere else it stays
const ownership = `
runToEnd()
local RS = child(game, "ReplicatedStorage")
local shared = child(RS, "Shared")
local held = function(name)
	return child(game, "ServerStorage", "TiluaSyncHeld", name)
end
assert(held("Stale") ~= nil, "what was already there is held, not destroyed")
local stray = makeInstance("Part", "Stray", shared)
fireMoved(stray)
local nested = makeInstance("Part", "Deep", child(shared, "Net"))
fireMoved(nested)
local dragged = makeInstance("Part", "Dragged", child(RS, "Assets"))
fireEvent("added", dragged)
dragged.Parent = shared
fireMoved(dragged)
local mine = makeInstance("Part", "Kept", child(game, "Workspace"))
fireEvent("added", mine)
local mod = child(shared, "Mod")
mod.__props.Source = "edited in Studio"
fireEvent("changed", mod, "Source")
runToEnd(10)
assert(child(shared, "Stray") == nil and held("Stray") ~= nil, "what is made there is held")
assert(child(shared, "Net", "Deep") == nil and held("Deep") ~= nil, "at any depth")
assert(child(RS, "Assets", "Dragged") ~= nil and child(shared, "Dragged") == nil, "what was dragged in goes back")
assert(held("Dragged") == nil, "and is not held")
assert(child(game, "Workspace", "Kept") ~= nil, "what is added anywhere else stays")
assert(child(shared, "Mod").Source ~= "edited in Studio", "an edit in Studio does not stay")
assert(created.TextButton ~= nil, "the window has its buttons")
local shown = ui[7]
assert(shown.Text == "Show 3 held items" and shown.Visible == true, "the window counts them: " .. tostring(shown.Text))
`
const ownScript = join(scratch, "plugin-own-test.luau")
writeFileSync(ownScript, `${mock}\nlocal list = ${responses}\nRESPONSES = { [0] = list[1], [1] = list[2] }\nPLACE_IDS = { 123 }\n${plugin}\n${ownership}`)
const ownRun = spawnSync("luau", [ownScript], { encoding: "utf8" })
check("what the project owns is put back at once", ownRun.status === 0, ownRun.stdout + ownRun.stderr)

// `tilua-sync run`, over HTTP: only the token runs a script, and the plugin's
// answer is what it gets
{
    const runner = new SyncServer({ name: "x", placeIds: undefined, savedPlace: { placeId: "1", name: "P" }, root: before, onTree: () => {}, log: () => {}, token: "secret", runnerWait: 100 })
    await runner.listen(34898)
    const base = "http://127.0.0.1:34898"
    const script = JSON.stringify({ name: "-e", source: "return 1", args: ["a"], timeout: 5 })
    const post = (token: string | undefined) => fetch(`${base}/api/run`, {
        method: "POST",
        body: script,
        headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
    })
    check("run: without the token, refused", (await post(undefined)).status === 401)
    check("run: another token, refused", (await post("secreT")).status === 401)
    const nobody = await post("secret")
    check("run: with no Studio to take it, said so", nobody.status === 503 && /No Studio place/.test(await nobody.text()))

    const plugin = { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION }
    const polled = fetch(`${base}/api/jobs?place=1`, { headers: plugin })
    await new Promise(done => setTimeout(done, 50))
    const ran = post("secret")
    const { jobs } = await (await polled).json() as { jobs: { id: string; name: string; source: string; args: string[] }[] }
    check("run: Studio's poll takes the script", jobs.length === 1 && jobs[0].source === "return 1" && jobs[0].args[0] === "a", jobs)
    const answer = { ok: true, output: [{ kind: "print", text: "hi" }], values: [1], texts: ["1"] }
    await fetch(`${base}/api/jobs/result?place=1`, { method: "POST", headers: plugin, body: JSON.stringify({ id: jobs[0].id, result: answer }) })
    const got = await ran
    check("run: what Studio answered is the answer", got.status === 200 && JSON.stringify(await got.json()) === JSON.stringify(answer))
    const untokened = new SyncServer({ name: "x", placeIds: undefined, root: before, onTree: () => {}, log: () => {} })
    await untokened.listen(34897)
    check("run: a server without a token runs nothing",
        (await fetch("http://127.0.0.1:34897/api/run", { method: "POST", body: script, headers: { Authorization: "Bearer " } })).status === 404)
    untokened.close()
    runner.close()
}

// `tilua-sync run` while Studio is running the script before it: it waits its
// turn, instead of saying no place is connected; and a place that syncs but
// takes no scripts is named as such
{
    const runner = new SyncServer({ name: "x", placeIds: undefined, savedPlace: { placeId: "1", name: "P" }, root: before, onTree: () => {}, log: () => {}, token: "secret", runnerWait: 50 })
    await runner.listen(34895)
    const base = "http://127.0.0.1:34895"
    const plugin = { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION }
    const post = (source: string) => fetch(`${base}/api/run`, {
        method: "POST",
        body: JSON.stringify({ name: "-e", source, args: [], timeout: 5 }),
        headers: { Authorization: "Bearer secret" },
    })
    const answer = (id: string, text: string) => fetch(`${base}/api/jobs/result?place=1`, {
        method: "POST", headers: plugin, body: JSON.stringify({ id, result: { ok: true, output: [], values: [], texts: [text] } }),
    })
    // The place syncs: it asked for changes
    await fetch(`${base}/api/changes?cursor=0&place=1&name=P`, { headers: plugin })
    const silent = await post("return 0")
    check("run: a place that syncs but takes no scripts is named", silent.status === 503 && /place 1 is syncing, but its plugin is not taking scripts/.test(await silent.text()))

    const first = fetch(`${base}/api/jobs?place=1`, { headers: plugin })
    await new Promise(done => setTimeout(done, 30))
    const a = post("return 'a'")
    const [jobA] = (await (await first).json() as { jobs: { id: string }[] }).jobs
    // Studio is in A, not polling, for longer than `runnerWait`
    await new Promise(done => setTimeout(done, 200))
    const b = post("return 'b'")
    await new Promise(done => setTimeout(done, 200))
    const busy = await (await fetch(`${base}/api/status`, { headers: { Authorization: "Bearer secret" } })).json() as { running: { name: string }[]; queued: number }
    check("status: says what Studio is running, and what waits", busy.running.length === 1 && busy.queued === 1, busy)
    await answer(jobA.id, "a")
    const gotA = await a
    const second = await (await fetch(`${base}/api/jobs?place=1`, { headers: plugin })).json() as { jobs: { id: string }[] }
    check("run: the script sent while Studio was busy is taken next", second.jobs.length === 1)
    await answer(second.jobs[0].id, "b")
    const gotB = await b
    check("run: both are answered", gotA.status === 200 && gotB.status === 200
        && (await gotB.json() as { texts: string[] }).texts[0] === "b")
    runner.close()
}

// A play test: `play` asks the edit DataModel to start it and waits for its
// server and client; a script goes only to the DataModel it is for; `stop`
// asks the server to end it and waits for the DataModels to go
{
    const runner = new SyncServer({ name: "x", placeIds: undefined, savedPlace: { placeId: "1", name: "P" }, root: before, onTree: () => {}, log: () => {}, token: "secret", runnerWait: 100 })
    await runner.listen(34894)
    const base = "http://127.0.0.1:34894"
    const plugin = { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION }
    const command = (route: string, body: unknown) => fetch(`${base}${route}`, {
        method: "POST", body: JSON.stringify(body), headers: { Authorization: "Bearer secret" },
    })
    type Taken = { jobs: { id: string; name: string; action?: string; mode?: string; context: string }[] }
    const poll = (query: string, signal?: AbortSignal) => fetch(`${base}/api/jobs?place=1&${query}`, { headers: plugin, signal })
    const answer = (id: string, texts: string[]) => fetch(`${base}/api/jobs/result?place=1`, {
        method: "POST", headers: plugin, body: JSON.stringify({ id, result: { ok: true, output: [], values: texts, texts } }),
    })
    const statusOf = async () => (await (await fetch(`${base}/api/status`, { headers: { Authorization: "Bearer secret" } })).json()) as { play: string[] }

    const none = await command("/api/run", { name: "-e", source: "return 1", args: [], timeout: 5, context: "server" })
    check("play: a script for the server with no play test, said so", none.status === 503 && /No play test server/.test(await none.text()))
    const noStop = await command("/api/stop", {})
    check("play: stop with no play test, said so", noStop.status === 409)

    // The edit DataModel takes the play action
    const edit = poll("context=edit")
    await new Promise(done => setTimeout(done, 30))
    const started = command("/api/play", { mode: "play", timeout: 5 })
    const editJobs = await (await edit).json() as Taken
    check("play: the edit DataModel is asked to start it", editJobs.jobs.length === 1 && editJobs.jobs[0].action === "play" && editJobs.jobs[0].mode === "play", editJobs)
    await answer(editJobs.jobs[0].id, ["ExecutePlayModeAsync"])
    // The test's DataModels come up and ask
    const serverAbort = new AbortController()
    const clientAbort = new AbortController()
    let serverPoll = poll("context=server", serverAbort.signal)
    const clientPoll = poll("context=client&player=Player1", clientAbort.signal)
    serverPoll.catch(() => {})
    clientPoll.catch(() => {})
    const startedAnswer = await started
    const startedBody = await startedAnswer.json() as { contexts: string[] }
    check("play: answered once the server and the client take scripts", startedAnswer.status === 200
        && startedBody.contexts.join(",") === "server,client:Player1", startedBody)
    check("status: names the play test's DataModels", (await statusOf()).play.join(",") === "server,client:Player1")
    const again = await command("/api/play", { mode: "play", timeout: 5 })
    check("play: a second play test while one runs, refused", again.status === 409)

    // A script for the client goes to the client, not the server
    const ranClient = command("/api/run", { name: "-e", source: "return 2", args: [], timeout: 5, context: "client" })
    const clientJobs = await (await clientPoll).json() as Taken
    // The server's poll, held all along, did not take it
    check("run --context client: the client takes it, not the server", clientJobs.jobs.length === 1 && clientJobs.jobs[0].context === "client")
    await answer(clientJobs.jobs[0].id, ["2"])
    check("run --context client: its answer comes back", ((await (await ranClient).json()) as { texts: string[] }).texts[0] === "2")
    const wrongPlayer = await command("/api/run", { name: "-e", source: "return 3", args: [], timeout: 5, context: "client", player: "Nobody" })
    check("run --player: one that is not in the test, said so", wrongPlayer.status === 503 && /client of Nobody/.test(await wrongPlayer.text()))

    // Stop: the server takes it, then the test's DataModels go
    const stopped = command("/api/stop", { timeout: 5 })
    const serverJobs = await (await serverPoll).json() as Taken
    check("stop: the server is asked to end it", serverJobs.jobs.length === 1 && serverJobs.jobs[0].action === "stop", serverJobs)
    await answer(serverJobs.jobs[0].id, ["EndTest"])
    serverPoll = poll("context=server", serverAbort.signal)
    serverPoll.catch(() => {})
    const clientAgain = poll("context=client&player=Player1", clientAbort.signal)
    clientAgain.catch(() => {})
    await new Promise(done => setTimeout(done, 100))
    serverAbort.abort()
    clientAbort.abort()
    const stoppedAnswer = await stopped
    check("stop: answered once the test's DataModels are gone", stoppedAnswer.status === 200, await stoppedAnswer.text())
    check("status: no play test after", (await statusOf()).play.length === 0)
    const after = await command("/api/run", { name: "-e", source: "return 1", args: [], timeout: 5, context: "server" })
    check("run --context server: after the test, said so", after.status === 503)
    runner.close()
}

// `play` first waits for what is on disk to be in Studio
{
    const runner = new SyncServer({
        name: "x", placeIds: undefined, savedPlace: { placeId: "1", name: "P" }, root: before, onTree: () => {}, log: () => {}, token: "secret", runnerWait: 100,
        settle: async () => {
            await new Promise(done => setTimeout(done, 50))
            runner.update(edited)
            return true
        },
    })
    await runner.listen(34892)
    const base = "http://127.0.0.1:34892"
    const plugin = { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION }
    const play = (timeout: number) => fetch(`${base}/api/play`, {
        method: "POST", body: JSON.stringify({ mode: "run", timeout }), headers: { Authorization: "Bearer secret" },
    })
    const changes = (cursor: number) => fetch(`${base}/api/changes?cursor=${cursor}&place=1&window=w`, { headers: plugin })
    await changes(0)
    const applying = changes(1)
    let asked = false
    const edit = fetch(`${base}/api/jobs?place=1&context=edit`, { headers: plugin }).then(async response => {
        const { jobs } = await response.json() as { jobs: { action?: string }[] }
        asked = jobs[0]?.action === "play"
    })
    await new Promise(done => setTimeout(done, 30))
    const late = await play(0.3)
    check("play: not started when Studio does not get the files in time", late.status === 504 && !asked && /Not started/.test(await late.text()))
    const started = play(1)
    await applying
    await new Promise(done => setTimeout(done, 200))
    check("play: waits while Studio is applying a change", !asked)
    const synced = changes(2)
    await edit
    check("play: starts once Studio has it", asked)
    runner.close()
    await Promise.allSettled([started, synced])
}

// A play test's server that takes a script and then ends with the test (its
// answer never comes) is not left "running" once the command gives up on it
{
    const runner = new SyncServer({ name: "x", placeIds: undefined, savedPlace: { placeId: "1", name: "P" }, root: before, onTree: () => {}, log: () => {}, token: "secret", runnerWait: 100 })
    await runner.listen(34895)
    const base = "http://127.0.0.1:34895"
    const plugin = { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION }
    const command = (route: string, body: unknown) => fetch(`${base}${route}`, {
        method: "POST", body: JSON.stringify(body), headers: { Authorization: "Bearer secret" },
    })
    const statusOf = async () => (await (await fetch(`${base}/api/status`, { headers: { Authorization: "Bearer secret" } })).json()) as { play: string[] }

    const serverPoll = fetch(`${base}/api/jobs?place=1&context=server`, { headers: plugin })
    await new Promise(done => setTimeout(done, 30))
    const ran = await command("/api/run", { name: "-e", source: "return time()", args: [], timeout: 0.1, context: "server" })
    const taken = await (await serverPoll).json() as { jobs: unknown[] }
    check("dead server: it took the script", taken.jobs.length === 1)
    check("dead server: the command gives up on it", ran.status === 504, await ran.text())
    await new Promise(done => setTimeout(done, 2_100))
    check("dead server: no play test after", (await statusOf()).play.length === 0)
    const play = command("/api/play", { mode: "run", timeout: 0.2 })
    const refused = await Promise.race([play.then(answered => answered.status), new Promise(done => setTimeout(() => done("pending"), 150))])
    check("dead server: a new play test is not refused as running already", refused !== 409, refused)
    runner.close()
    await play.catch(() => {})
}

// The plugin runs what it is sent: its prints, its returns and its errors come back
{
    const jobs = [
        { id: "a", name: "a.luau", args: ["x", "y"], timeout: 5,
            source: 'print("hi", 1, Vector3.new(1, 2, 3), { 1, "two" })\nwarn("careful")\nlocal first, second = ...\nreturn first .. second, { a = Vector3.new(1, 2, 3), b = { nil } }, nil, T.inspect({ k = true })' },
        { id: "b", name: "b.luau", args: [], timeout: 5, source: 'local x = 1\n\nerror("boom")' },
        { id: "c", name: "c.luau", args: [], timeout: 5, source: "local = 1" },
        { id: "d", name: "d.luau", args: [], timeout: 5, source: "error({ code = 7 })" },
        { id: "e", name: "e.luau", args: [], timeout: 5,
            source: 'local lib = require(game:GetService("ReplicatedStorage").Lib)\nlocal again = require("@game/ReplicatedStorage/Lib")\nprint("same", lib == again)\nreturn lib.value, lib.sibling' },
        { id: "f", name: "f.luau", args: [], timeout: 5, source: 'return require(game:GetService("ReplicatedStorage").Bad)' },
        // What it sets going: a connection, and a thread that would run forever
        { id: "g", name: "g.luau", args: [], timeout: 5, source: [
            'local signal = game:GetService("ReplicatedStorage").Signal',
            'signal.Event:Connect(function(n) signal:SetAttribute("heard", (signal:GetAttribute("heard") or 0) + n) end)',
            'task.spawn(function() while true do task.wait() signal:SetAttribute("ticks", (signal:GetAttribute("ticks") or 0) + 1) end end)',
            "signal:Fire(1)",
            'return typeof(signal), typeof(signal.Event), type(signal), signal == game:GetService("ReplicatedStorage").Signal',
        ].join("\n") },
    ]
    // Modules in the place, to require
    const modules = [
        ["Lib", "RS", 'export type T = number\nlocal helper = require(script.Helper)\nlocal sibling = require("./Sib")\nprint("lib loaded")\nreturn { value = helper + 1, sibling = sibling }'],
        ["Helper", "child(RS, \"Lib\")", "return 41"],
        ["Sib", "RS", 'return "sib"'],
        ["Bad", "RS", 'local x = 1\nerror("bad module")\nreturn x'],
    ]
    const world = [
        'local RS = game:GetService("ReplicatedStorage")',
        ...modules.map(([name, parent, source]) => `makeInstance("ModuleScript", ${JSON.stringify(name)}, ${parent}).Source = ${JSON.stringify(source)}`),
        'makeInstance("BindableEvent", "Signal", RS).__props.Event = makeSignal()',
    ].join("\n")
    const ranAssertions = `
runToEnd()
runToEnd(80)
local function assertThat(ok, what)
	if not ok then
		error("FAILED: " .. what, 0)
	end
end
local results = {}
for _, body in posted do
	if type(body) == "table" and body.id then
		results[body.id] = body.result
	end
end
local a, b, c, d = results.a, results.b, results.c, results.d
assertThat(a and a.ok, "a ran")
assertThat(a.output[1].kind == "print" and a.output[1].text == 'hi 1 Vector3 {1, 2, 3} {1, "two"}', "print, normalized: " .. tostring(a.output[1].text))
assertThat(a.output[2].kind == "warn" and a.output[2].text == "careful", "warn")
assertThat(a.texts[1] == "xy", "what it got as ...: " .. tostring(a.texts[1]))
assertThat(a.texts[2] == "{a = Vector3 {1, 2, 3}, b = {}}", "a table returned, as text: " .. tostring(a.texts[2]))
assertThat(a.texts[3] == "nil" and a.values[3]["$type"] == "nil", "nil returned")
assertThat(a.texts[4] == "{k = true}", "T.inspect")
assertThat(a.values[2].a["$type"] == "Vector3" and a.values[2].a.value[3] == 3, "a Vector3 as data")
assertThat(b and not b.ok and b.error.message == "b.luau:3: boom", "an error names the script's line: " .. tostring(b and b.error.message))
assertThat(string.find(b.error.traceback, "b.luau:3", 1, true) ~= nil, "and its traceback: " .. tostring(b.error.traceback))
assertThat(c and not c.ok and string.find(c.error.message, "c.luau:1:", 1, true) == 1, "one that does not parse says why: " .. tostring(c and c.error.message))
assertThat(d and not d.ok and d.error.message == "{code = 7}", "an error that is not a string: " .. tostring(d and d.error.message))
assertThat(child(game, "ServerStorage", "tilua-cli") == nil, "the module is gone after")
local e, f = results.e, results.f
assertThat(e and e.ok, "e ran: " .. tostring(e and e.error and e.error.message))
assertThat(e.output[1].text == "lib loaded" and e.output[2].text == "same true", "a module required is run once, and prints to the run: " .. tostring(e.output[1] and e.output[1].text))
assertThat(e.texts[1] == "42" and e.texts[2] == "sib", "what it requires, by instance and by path: " .. tostring(e.texts[1]) .. " " .. tostring(e.texts[2]))
for _, name in realRequired do
	assertThat(string.find(name, "tilua-cli", 1, true) == 1, "only copies are required, not " .. name)
end
assertThat(f and not f.ok and f.error.message == "ReplicatedStorage.Bad:2: bad module", "an error in a module names the module: " .. tostring(f and f.error.message))
for _, made in child(game, "ServerStorage"):GetChildren() do
	assertThat(string.find(made.Name, "tilua-cli", 1, true) == nil, "every copy is gone: " .. made.Name)
end
local logged = false
for _, body in posted do
	if type(body) == "table" and body.context == "edit" and body.entries and body.entries[1] and body.entries[1].level == "error" then
		logged = true
	end
end
assertThat(logged, "what the output said goes to the project")
local g = results.g
assertThat(g and g.ok, "g ran: " .. tostring(g and g.error and g.error.message))
assertThat(table.concat(g.texts, ",") == "Instance,RBXScriptSignal,userdata,true", "what the code sees is the game: " .. table.concat(g.texts, ","))
local signal = child(game, "ReplicatedStorage", "Signal")
assertThat(signal:GetAttribute("heard") == 1, "the connection heard the run's own fire")
assertThat(#signal.Event.handlers == 0, "the run's connection is gone after it")
signal:Fire(5)
assertThat(signal:GetAttribute("heard") == 1, "and what fires after does not reach it")
local ticks = signal:GetAttribute("ticks")
runToEnd(40)
assertThat(signal:GetAttribute("ticks") == ticks, "the thread it started stopped with it")
`
    const ranScript = join(scratch, "plugin-run-test.luau")
    writeFileSync(ranScript, `${mock}\nlocal list = ${responses}\nRESPONSES = { [0] = list[1], [1] = list[2] }\nPLACE_IDS = { 123 }\nJOBS = ${toLuauModule(jobs).replace("return ", "")}\n${world}\n${plugin}\n${ranAssertions}`)
    const ranRun = spawnSync("luau", [ranScript], { encoding: "utf8" })
    check("the plugin runs a script, and sends back what it did", ranRun.status === 0, ranRun.stdout + ranRun.stderr)
}

// In a play test's DataModels the plugin syncs nothing, but takes the scripts
// sent to it: the server's, and the client's as its player, in a module only
// that client sees; and the edit DataModel starts a test, the server ends it
{
    const inPlay = (context: string | undefined, jobs: unknown[], assertions: string, world = "") => {
        const file = join(scratch, `plugin-play-${context ?? "edit"}.luau`)
        // `script`: the plugin's own Script, whose Source a play test's runner is made from
        const setup = (context ? `PLAY_CONTEXT = "${context}"\n` : "")
            + `script = makeInstance("Script", "TiluaSync.lua")\nscript.Source = ${JSON.stringify(plugin)}`
        // The plugin returns early in a play test: it is run as a function, so the checks still run
        writeFileSync(file, `${mock}\nlocal list = ${responses}\nRESPONSES = { [0] = list[1], [1] = list[2] }\nPLACE_IDS = { 123 }\n${setup}\nJOBS = ${toLuauModule(jobs).replace("return ", "")}\n${world};\n(function()\n${plugin}\nend)()\n${assertions}`)
        return spawnSync("luau", [file], { encoding: "utf8" })
    }
    const header = `
local function assertThat(ok, what)
	if not ok then
		error("FAILED: " .. what, 0)
	end
end
local results = {}
local function collect()
	for _, body in posted do
		if type(body) == "table" and body.id then
			results[body.id] = body.result
		end
	end
end
`
    const server = inPlay("server", [
        { id: "s", name: "s.luau", args: [], timeout: 5, context: "server", source: 'return game:GetService("RunService"):IsServer()' },
        // A module of the game: the one its scripts have, not a copy
        { id: "m", name: "m.luau", args: [], timeout: 5, context: "server", source: [
            'local RS = game:GetService("ReplicatedStorage")',
            "local state = require(RS.State)",
            "state.count += 1",
            'state.items[1] = "run"',
            'table.insert(state.items, "x")',
            "local n = 0",
            "for _ in pairs(state.items) do n += 1 end",
            "for _, item in state.items do n += 1 end",
            'return state.count, n, state.get(RS), #state.items, state == require("@game/ReplicatedStorage/State"), typeof(state.part)',
        ].join("\n") },
        { id: "stop", name: "stop", args: [], timeout: 5, context: "server", source: "", action: "stop" },
    ], `${header}
runToEnd(60)
collect()
assertThat(string.find(jobPolls[1] or "", "context=server", 1, true) ~= nil, "the server asks for its own scripts: " .. tostring(jobPolls[1]))
assertThat(results.s and results.s.ok and results.s.texts[1] == "true", "the server runs its script: " .. tostring(results.s and results.s.error and results.s.error.message))
assertThat(results.m and results.m.ok, "a module of the game is required: " .. tostring(results.m and results.m.error and results.m.error.message))
assertThat(table.concat(results.m.texts, " ") == "2 4 found 2 true Instance", "and is the game's, its functions given the game's instances: " .. table.concat(results.m.texts, " "))
assertThat(gameState.count == 2 and gameState.items[1] == "run" and gameState.items[2] == "x", "what the run changed, the game has")
assertThat(table.concat(realRequired, ", ") == "State, Runner, tilua-cli, tilua-cli", "required once, by the game, and not copied: " .. table.concat(realRequired, ", "))
assertThat(table.concat(startedScripts, ", ") == "ServerScriptService.TiluaSyncRun", "the scripts ran in the game, by one Script it was given once: " .. table.concat(startedScripts, ", "))
local host = child(game, "ServerScriptService", "TiluaSyncRun")
assertThat(host.Archivable == false and host.Runner.Source == script.Source, "not saved with the place, and its runner is the plugin's own source")
assertThat(results.stop and results.stop.ok, "stop is answered")
assertThat(studioTest == "ended", "and the test is ended: " .. tostring(studioTest))
assertThat(runStopped == true, "and, the test still there after, Stop as Studio's button does")
assertThat(created.DockWidgetPluginGui == nil, "no window in a play test")
`, [
            'local RS = game:GetService("ReplicatedStorage")',
            'makeInstance("ModuleScript", "State", RS).Source = "local m = { count = 1, items = {}, seen = {} }\\nfunction m.get(key) return m.seen[key] end\\nreturn m"',
            "gameState = require(RS.State)",
            'gameState.seen[RS] = "found"',
            'gameState.part = makeInstance("Part", "P", RS)',
    ].join("\n"))
    check("play: the plugin in a test's server runs its scripts, and ends the test", server.status === 0, server.stdout + server.stderr)

    // A client may not send HTTP: its scripts, answers and output go through the
    // server's RemoteEvent
    const client = inPlay("client", [], `${header}
runToEnd(20)
local relay = child(game, "ReplicatedStorage", "TiluaSyncRelay")
assertThat(firedServer[1] and firedServer[1][1] == "hello", "the client says hello to the server's relay: " .. tostring(firedServer[1] and firedServer[1][1]))
relay.OnClientEvent:Fire("job", { id = "c", name = "c.luau", args = {}, timeout = 5, context = "client", player = "Player1", source = "return 1 + 1" })
for _, handler in logHandlers do
	handler("said in the client", Enum.MessageType.MessageOutput)
end
runToEnd(20)
local answered, logs
for _, fired in firedServer do
	if fired[1] == "result" then
		answered = fired[2]
	elseif fired[1] == "logs" then
		logs = fired[2]
	end
end
assertThat(answered and answered.id == "c" and answered.result.ok, "the client answers through the relay: " .. tostring(answered and answered.result.error and answered.result.error.message))
assertThat(answered.result.texts[1] == "2", "what it returned: " .. tostring(answered.result.texts[1]))
assertThat(table.concat(startedScripts, ", ") == "Player1.PlayerScripts.TiluaSyncRun", "run in the game by a LocalScript in its PlayerScripts: " .. table.concat(startedScripts, ", "))
assertThat(requiredPaths[2] == "ReplicatedStorage.tilua-cli", "in a module in ReplicatedStorage: " .. tostring(requiredPaths[2]))
assertThat(child(game, "ReplicatedStorage", "tilua-cli") == nil, "taken out after")
assertThat(logs and logs[1] and logs[1].text == "said in the client", "what the client says goes through the relay")
assertThat(#jobPolls == 0 and #posted == 0, "and no HTTP is tried")
`, 'makeInstance("RemoteEvent", "TiluaSyncRelay", game:GetService("ReplicatedStorage"))')
    check("play: the plugin in a test's client runs its scripts, through the server", client.status === 0, client.stdout + client.stderr)

    // The server takes its clients' scripts for them, and sends on what they answer and say
    const relayed = inPlay("server", [], `${header}
CLIENT_JOBS = { { id = "c", name = "c.luau", args = {}, timeout = 5, context = "client", player = "Player1", source = "return 1" } }
runToEnd(20)
local relay = child(game, "ReplicatedStorage", "TiluaSyncRelay")
assertThat(relay ~= nil and relay.Archivable == false, "the server makes the relay, not saved with the place")
for _, url in jobPolls do
	assertThat(string.find(url, "context=client", 1, true) == nil, "no client's scripts are asked for before it says hello")
end
local player1, player2 = { Name = "Player1" }, { Name = "Player2" }
relay.OnServerEvent:Fire(player1, "hello")
runToEnd(20)
local asked = false
for _, url in jobPolls do
	asked = asked or string.find(url, "context=client&player=Player1", 1, true) ~= nil
end
assertThat(asked, "then they are, as its player")
assertThat(firedClient[1] and firedClient[1].player == player1 and firedClient[1].args[1] == "job" and firedClient[1].args[2].id == "c", "and handed to that client")
relay.OnServerEvent:Fire(player1, "result", { id = "other", result = { ok = true, texts = { "no" } } })
relay.OnServerEvent:Fire(player2, "result", { id = "c", result = { ok = true, texts = { "no" } } })
relay.OnServerEvent:Fire(player1, "result", { id = "c", result = { ok = true, output = {}, values = { 1 }, texts = { "1" } } })
relay.OnServerEvent:Fire(player1, "logs", { { time = 1, level = "info", text = "from the client" } })
relay.OnServerEvent:Fire(player2, "logs", { { time = 1, level = "info", text = "never said hello" } })
runToEnd(20)
collect()
assertThat(results.c and results.c.texts[1] == "1", "only its answer to what it was sent is sent on: " .. tostring(results.c and results.c.texts[1]))
assertThat(results.other == nil, "not another")
local sentLogs
for _, body in posted do
	if type(body) == "table" and body.context == "client" then
		assertThat(sentLogs == nil, "one client's lines")
		sentLogs = body
	end
end
assertThat(sentLogs and sentLogs.player == "Player1" and sentLogs.entries[1].text == "from the client", "what the client said is sent on as its")
`)
    check("play: the plugin in a test's server relays its clients' scripts", relayed.status === 0, relayed.stdout + relayed.stderr)

    const edit = inPlay(undefined, [
        { id: "p", name: "play (run)", args: [], timeout: 5, context: "edit", source: "", action: "play", mode: "run" },
    ], `${header}
runToEnd()
runToEnd(40)
collect()
assertThat(string.find(jobPolls[1] or "", "context=edit", 1, true) ~= nil, "the edit DataModel asks as such: " .. tostring(jobPolls[1]))
assertThat(results.p and results.p.ok and results.p.texts[1] == "ExecuteRunModeAsync", "play is answered")
assertThat(studioTest == "run", "and a Run test started: " .. tostring(studioTest))
`)
    check("play: the edit DataModel starts a test", edit.status === 0, edit.stdout + edit.stderr)
}

// The command: it finds the server by `.tilua/connect.json`, and shows the
// answer as text, or as JSON with nil as null
{
    const folder = mkdtempSync(join(tmpdir(), "tilua-sync-run-"))
    const token = "t0ken"
    const runner = new SyncServer({ name: "x", placeIds: undefined, savedPlace: { placeId: "1", name: "P" }, root: before, onTree: () => {}, log: () => {}, token })
    await runner.listen(34896)
    writeConnection(folder, { port: 34896, token, pid: process.pid })
    let serving = true
    const answer = {
        ok: true,
        output: [{ kind: "print", text: "hello" }, { kind: "warn", text: "careful" }],
        values: [{ $type: "Vector3", value: [1, 2, 3] }, { $type: "nil" }, "text"],
        texts: ["Vector3 {1, 2, 3}", "nil", "text"],
    }
    const studio = (async () => {
        while (serving) {
            const polled = await fetch("http://127.0.0.1:34896/api/jobs?place=1", { headers: { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION } }).catch(() => undefined)
            const { jobs } = polled ? await polled.json() as { jobs: { id: string }[] } : { jobs: [] }
            for (const job of jobs) {
                await fetch("http://127.0.0.1:34896/api/jobs/result?place=1", {
                    method: "POST", headers: { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION }, body: JSON.stringify({ id: job.id, result: answer }),
                })
            }
        }
    })()
    const cli = join(here, "..", "src", "cli.ts")
    // From the package, not the folder it runs in
    const tsx = import.meta.resolve("tsx")
    const command = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>(done => {
        const child = spawn(process.execPath, ["--import", tsx, cli, "run", ...args], { cwd: folder })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", chunk => { stdout += chunk })
        child.stderr.on("data", chunk => { stderr += chunk })
        child.on("close", status => done({ status, stdout, stderr }))
    })
    const text = await command("-e", "return 1")
    check("run: text, prints on stdout and warns on stderr", text.status === 0
        && text.stdout === "hello\nVector3 {1, 2, 3}\tnil\ttext\n" && text.stderr === "careful\n", text)
    const json = await command("-e", "return 1", "--json")
    const shown = JSON.parse(json.stdout || "null") as { ok: boolean; values: unknown[]; error: unknown } | null
    check("run: --json, with nil as null", json.status === 0 && shown?.ok === true && shown.values[1] === null
        && JSON.stringify(shown.values[0]) === '{"$type":"Vector3","value":[1,2,3]}' && shown.error === null, json)
    serving = false
    runner.close()
    await studio
    const gone = await command("-e", "return 1")
    forgetConnection(folder, token)
    const none = await command("-e", "return 1")
    check("run: with nothing serving, said so", gone.status === 1 && none.status === 1 && /Nothing is serving/.test(none.stderr), { gone, none })
}

// Studio's names for compiled files, back to the files' lines
{
    const node = (name: string, children: InstanceNode[] = [], filePaths: string[] = []): InstanceNode => ({
        name, className: "Folder", properties: {}, attributes: {}, tags: [], ignoreUnknown: false, children, filePaths, hash: "",
    })
    const tree = node("game", [
        node("ReplicatedStorage", [node("Shared", [node("Shop", [], ["/p/src/shared/Shop.luau"])])]),
        node("StarterPlayer", [node("StarterPlayerScripts", [node("Client", [node("Main", [], ["/p/src/client/Main.client.luau"])])])]),
    ])
    const map = placeMapper(tree, new Map([
        ["/p/src/shared/Shop.luau", new Map([[12, { file: "src/shared/Shop.tilua", line: 9 }]])],
        ["/p/src/client/Main.client.luau", new Map([[3, { file: "src/client/Main.client.tilua", line: 2 }]])],
    ]))
    const text = [
        "ReplicatedStorage.Shared.Shop:12: attempt to index nil",
        "Players.Player1.PlayerScripts.Client.Main:3 function f",
        "Script 'ReplicatedStorage.Shared.Shop', Line 12",
        "ReplicatedStorage.Shared.Shop:99: a line the map does not have",
        "ReplicatedStorage.Shared.ShopX:12: another script",
    ].join("\n")
    check("logs: Studio's places named as the project's lines", map(text) === [
        "src/shared/Shop.tilua:9: attempt to index nil",
        "src/client/Main.client.tilua:2 function f",
        "Script 'src/shared/Shop.tilua', Line 9",
        "ReplicatedStorage.Shared.Shop:99: a line the map does not have",
        "ReplicatedStorage.Shared.ShopX:12: another script",
    ].join("\n"), map(text))
}

// The server: which place has which revision, and what Studio's output said
{
    let settled = 0
    const server = new SyncServer({
        name: "x", placeIds: undefined, savedPlace: { placeId: "7", name: "Arena" }, root: before, onTree: () => {}, log: () => {}, token: "k",
        build: () => ({ at: 1, ok: true, problems: [], diagnostics: [], pending: false }),
        settle: async () => {
            settled++
            return true
        },
        mapText: text => text.replace("ReplicatedStorage.X:1", "src/x.tilua:5"),
    })
    await server.listen(34893)
    const base = "http://127.0.0.1:34893"
    const asCommand = { headers: { Authorization: "Bearer k" } }
    const asPlugin = { headers: { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION } }
    type Status = { upToDate: boolean; revision: number; places: { place: string; name: string; connected: boolean; revision: number }[] }
    const status = async (query = ""): Promise<Status> => await (await fetch(`${base}/api/status${query}`, asCommand)).json() as Status
    check("status: refused without the token", (await fetch(`${base}/api/status`)).status === 401)
    const nobody = await status()
    check("status: nothing connected, not up to date", !nobody.upToDate && nobody.places.length === 0, nobody)
    const first = await (await fetch(`${base}/api/changes?cursor=0&place=7&name=Arena`, asPlugin)).json() as { cursor: number }
    const fetched = await status()
    check("status: a place that has polled but not applied yet", !fetched.upToDate && fetched.places[0]?.name === "Arena" && fetched.places[0].connected, fetched)
    // The plugin, applying each answer and asking again with its cursor
    let cursor = first.cursor
    let polling = true
    const plugin = (async () => {
        while (polling) {
            const answer = await (await fetch(`${base}/api/changes?cursor=${cursor}&place=7&name=Arena`, asPlugin)).json() as { cursor: number }
            cursor = answer.cursor
        }
    })()
    await new Promise(done => setTimeout(done, 50))
    const synced = await status()
    check("status: up to date once the place asks from the last revision", synced.upToDate && synced.places[0].revision === synced.revision, synced)
    server.update(edited)
    const waited = await status("?wait=1&timeout=5")
    check("status --wait: settles, then waits for the place to have the new revision",
        waited.upToDate && waited.revision === 2 && waited.places[0].revision === 2 && settled === 1, waited)
    polling = false
    server.update(before)

    await fetch(`${base}/api/logs?place=7`, {
        method: "POST", ...asPlugin,
        body: JSON.stringify({ context: "server", entries: [{ time: 1000, level: "error", text: "ReplicatedStorage.X:1: e" }, { time: 2000, level: "info", text: "hi" }] }),
    })
    type Logs = { entries: { text: string; raw: string; context: string; level: string }[]; last: number }
    const logs = async (query: string): Promise<Logs> => await (await fetch(`${base}/api/logs?${query}`, asCommand)).json() as Logs
    const errors = await logs("level=error")
    check("logs: by level, named as the project's lines, with Studio's own text",
        errors.entries.length === 1 && errors.entries[0].text === "src/x.tilua:5: e" && errors.entries[0].raw === "ReplicatedStorage.X:1: e"
        && errors.entries[0].context === "server", errors)
    const later = await logs("since=1500")
    check("logs: since a time", later.entries.length === 1 && later.entries[0].text === "hi", later)
    const following = logs(`after=${later.last}&follow=1`)
    await new Promise(done => setTimeout(done, 50))
    await fetch(`${base}/api/logs?place=7`, { method: "POST", ...asPlugin, body: JSON.stringify({ context: "client", player: "P1", entries: [{ time: 3000, level: "warn", text: "late" }] }) })
    const followed = await following
    check("logs --follow: held until a line comes", followed.entries.length === 1 && followed.entries[0].text === "late", followed)
    check("logs: refused without the token", (await fetch(`${base}/api/logs`)).status === 401)
    server.close()
    await plugin.catch(() => {})
}

// `connect` itself: `status --wait` right after an edit sees the edit in Studio,
// and a file that does not parse is what status says
{
    const folder = join(scratch, "connected")
    cpSync(fixture, folder, { recursive: true })
    const plugins = mkdtempSync(join(tmpdir(), "tilua-sync-plugins-"))
    const cli = join(here, "..", "src", "cli.ts")
    const tsx = import.meta.resolve("tsx")
    const served = spawn(process.execPath, ["--import", tsx, cli, "connect", "--port", "34892"], {
        cwd: folder, env: { ...process.env, LOCALAPPDATA: plugins, HOME: plugins },
    })
    let said = ""
    served.stdout.on("data", chunk => { said += chunk })
    served.stderr.on("data", chunk => { said += chunk })
    for (let i = 0; i < 200 && !existsSync(join(folder, ".tilua", "connect.json")); i++) await new Promise(done => setTimeout(done, 50))
    const base = "http://127.0.0.1:34892"
    const asPlugin = { headers: { "X-Tilua-Sync": "1", "X-Tilua-Sync-Version": VERSION } }
    const shown = await (await fetch(`${base}/api/info?place=5`, asPlugin)).json() as { session: string; folder: string; approved: boolean }
    check("connect: the window is told the project's folder, not its whole path", shown.folder.endsWith("/connected") && shown.folder.split("/").length === 2 && !shown.approved, shown)
    await fetch(`${base}/api/connect?place=5&name=Fixture&session=${shown.session}`, { method: "POST", ...asPlugin })
    let cursor = 0
    let polling = true
    let applied: unknown[] = []
    const plugin = (async () => {
        while (polling) {
            const answer = await fetch(`${base}/api/changes?cursor=${cursor}&place=5&name=Fixture`, asPlugin).then(r => r.json()).catch(() => undefined) as
                { cursor: number; patches: unknown[] } | undefined
            if (!answer) break
            applied = answer.patches
            cursor = answer.cursor
        }
    })()
    const command = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>(done => {
        const child = spawn(process.execPath, ["--import", tsx, cli, ...args], { cwd: folder })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", chunk => { stdout += chunk })
        child.stderr.on("data", chunk => { stderr += chunk })
        child.on("close", status => done({ status, stdout, stderr }))
    })
    const place = JSON.parse(readFileSync(join(folder, ".tilua", "place.json"), "utf8")) as { placeId: string }
    check("connect: the place Connect was clicked for is saved in the project", place.placeId === "5", place)
    await new Promise(done => setTimeout(done, 300))
    writeFileSync(join(folder, "src/shared/Mod.luau"), "return 'edited'\n")
    const waited = await command("status", "--wait", "--timeout", "20", "--json")
    const after = JSON.parse(waited.stdout || "null") as { upToDate: boolean; revision: number; places: { revision: number }[] } | null
    check("connect: status --wait right after an edit returns once Studio has it",
        waited.status === 0 && after?.upToDate === true && after.revision === 2 && JSON.stringify(applied).includes("edited"), { waited, said })
    writeFileSync(join(folder, "src/shared/Tree.model.json"), "{ nope")
    const broken = await command("status", "--wait", "--timeout", "20")
    check("connect: status says why Studio did not get the last change",
        broken.status === 1 && /not sent to Studio/.test(broken.stdout) && /Tree\.model\.json/.test(broken.stdout), { broken, said })
    polling = false
    served.kill()
    await plugin
}

console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
