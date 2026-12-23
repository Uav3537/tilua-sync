/**
 * A Rojo project as the tree of instances it builds, by Rojo's own rules.
 *
 * The project's nodes come first: `$className`, `$path`, `$properties`,
 * `$attributes`, `$ignoreUnknownInstances`. Below a `$path` each file becomes
 * what Rojo makes of it (`rules.ts`), with the `.meta.json` beside it.
 *
 * `ignoreUnknown` is what decides what the sync overwrites. A node with a
 * `$path`, and everything a file makes, is the project's: what else is under it
 * in Studio goes. A node without one only names a place, so what else is there
 * stays — it is Studio's, and comes back as types.
 */
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import JSON5 from "json5"
import picomatch from "picomatch"
import { parse as parseToml } from "smol-toml"
import { parse as parseYaml } from "yaml"
import { fileKind, kindOfRule, parseCsv, toLuauModule, type FileKind } from "./rules.js"

export interface InstanceNode {
    name: string
    className: string
    properties: Record<string, unknown>
    attributes: Record<string, unknown>
    tags: string[]
    /** What else Studio has under this instance stays. */
    ignoreUnknown: boolean
    children: InstanceNode[]
    /** Absolute: what this instance was read from. */
    filePaths: string[]
    /** A `.rbxm`, in base64: the instance as it is, in place of everything above. */
    model?: string
    /** Of this instance and everything under it. */
    hash: string
}

interface SyncRule {
    pattern: string
    use: string
    exclude?: string
    suffix?: string
}

interface ProjectFile {
    name?: string
    tree?: Record<string, unknown>
    servePort?: number
    servePlaceIds?: (number | string)[]
    emitLegacyScripts?: boolean
    globIgnorePaths?: string[]
    syncRules?: SyncRule[]
}

export interface BuiltProject {
    root: InstanceNode
    name: string
    file: string
    placeIds: string[] | undefined
    port: number | undefined
    /** Every folder or file a `$path` reads: what to watch. */
    paths: string[]
    /** Every project file read: the root's and any nested one. */
    projects: string[]
    warnings: string[]
}

/** What one project's files are read with. */
interface Scope {
    folder: string
    emitLegacyScripts: boolean
    ignored: ((path: string) => boolean)[]
    rules: { kind: FileKind; suffix: string; matches: (path: string) => boolean }[]
}

interface Build {
    /** Where a `$path` is really read from. */
    redirect: (path: string) => string
    /** Files that exist only in memory, by the path they would have. */
    overlay: ReadonlyMap<string, string>
    paths: Set<string>
    projects: Set<string>
    warnings: string[]
}

const readJson = (path: string): unknown => JSON5.parse(readFileSync(path, "utf8"))

export function readProject(path: string): ProjectFile {
    return readJson(path) as ProjectFile
}

/** Every `$path` the project at `file` names, absolute, as written: no folder
 *  is read, and a nested project's own are not followed. */
export function projectPaths(file: string): string[] {
    const folder = dirname(file)
    const found: string[] = []
    const walk = (raw: unknown): void => {
        if (!raw || typeof raw !== "object") return
        const value = (raw as Record<string, unknown>).$path as string | { optional?: string } | undefined
        const path = typeof value === "string" ? value : value?.optional
        if (typeof path === "string") found.push(resolve(folder, path))
        for (const [key, child] of Object.entries(raw)) if (!key.startsWith("$")) walk(child)
    }
    walk(readProject(file).tree)
    return found
}

function scopeOf(project: ProjectFile, file: string, inherited?: Scope): Scope {
    const folder = dirname(file)
    const matcher = (glob: string) => {
        const matches = picomatch(glob, { dot: true })
        return (path: string) => matches(relative(folder, path).replace(/\\/g, "/"))
    }
    return {
        folder,
        emitLegacyScripts: project.emitLegacyScripts ?? inherited?.emitLegacyScripts ?? true,
        ignored: [...(inherited?.ignored ?? []), ...(project.globIgnorePaths ?? []).map(matcher)],
        rules: [
            ...(project.syncRules ?? []).map(rule => {
                const kind = kindOfRule(rule.use)
                if (!kind) throw new Error(`${file}: syncRules: unknown 'use' value '${rule.use}'`)
                const matches = matcher(rule.pattern)
                const excluded = rule.exclude !== undefined ? matcher(rule.exclude) : () => false
                return { kind, suffix: rule.suffix ?? "", matches: (path: string) => matches(path) && !excluded(path) }
            }),
            ...(inherited?.rules ?? []),
        ],
    }
}

export interface BuildOptions {
    redirect?: (path: string) => string
    overlay?: ReadonlyMap<string, string>
}

/** The tree the project at `file` builds. Throws when a file in it cannot be
 *  read as what it says it is: half a tree must never reach Studio. */
export function buildProject(file: string, options: BuildOptions = {}): BuiltProject {
    const build: Build = {
        redirect: options.redirect ?? (path => path), overlay: options.overlay ?? new Map(),
        paths: new Set(), projects: new Set([file]), warnings: [],
    }
    const project = readProject(file)
    if (!project.tree || typeof project.tree !== "object") throw new Error(`${file}: the project has no 'tree'`)
    const scope = scopeOf(project, file)
    const name = project.name ?? basename(dirname(file))
    const root = projectNode(name, project.tree, scope, build, undefined)
    if (!root) throw new Error(`${file}: the project's tree is empty`)
    root.filePaths.push(file)
    seal(root)
    return {
        root, name, file,
        placeIds: project.servePlaceIds?.map(String),
        port: project.servePort,
        paths: [...build.paths],
        projects: [...build.projects],
        warnings: build.warnings,
    }
}

const blank = (name: string, className: string): InstanceNode => ({
    name, className, properties: {}, attributes: {}, tags: [], ignoreUnknown: false, children: [], filePaths: [], hash: "",
})

/** Rojo keeps `Attributes` and `Tags` among the properties; here they are their own. */
function setProperties(node: InstanceNode, properties: unknown): void {
    for (const [key, value] of Object.entries((properties ?? {}) as Record<string, unknown>)) {
        const typed = value as { Attributes?: Record<string, unknown>; Tags?: string[] } | undefined
        if (key === "Attributes") Object.assign(node.attributes, typed?.Attributes ?? value)
        else if (key === "Tags") node.tags.push(...(typed?.Tags ?? (value as string[])))
        else node.properties[key] = value
    }
}

function projectNode(name: string, raw: Record<string, unknown>, scope: Scope, build: Build, parentClass: string | undefined): InstanceNode | undefined {
    const pathValue = raw.$path as string | { optional?: string } | undefined
    const path = typeof pathValue === "string" ? pathValue : pathValue?.optional
    const optional = typeof pathValue === "object"
    let className = raw.$className as string | undefined
    // What Rojo infers: a service by its name, and the two folders of StarterPlayer.
    const inferred = parentClass === "DataModel" ? name
        : parentClass === "StarterPlayer" && (name === "StarterPlayerScripts" || name === "StarterCharacterScripts") ? name
        : undefined

    let node: InstanceNode | undefined
    if (path !== undefined) {
        const full = build.redirect(resolve(scope.folder, path))
        build.paths.add(full)
        if (existsSync(full) || build.overlay.has(full)) node = snapshot(full, scope, build, name)
        else if (optional) {
            if (className === undefined && inferred === undefined && !Object.keys(raw).some(key => !key.startsWith("$"))) return undefined
        } else build.warnings.push(`$path ${path} does not exist yet: '${name}' is empty`)
    }
    if (node) {
        if (className !== undefined || inferred !== undefined) {
            const wanted = className ?? inferred!
            if (node.className !== "Folder" && node.className !== wanted) {
                if (className !== undefined) throw new Error(`'${name}': $className ${wanted} does not match the ${node.className} its $path makes`)
            } else node.className = wanted
        }
    } else node = blank(name, className ?? inferred ?? "Folder")

    setProperties(node, raw.$properties)
    Object.assign(node.attributes, raw.$attributes as object | undefined)
    node.tags.push(...((raw.$tags as string[] | undefined) ?? []))
    node.ignoreUnknown = (raw.$ignoreUnknownInstances as boolean | undefined) ?? (path === undefined)
    for (const [key, child] of Object.entries(raw)) {
        if (key.startsWith("$") || !child || typeof child !== "object") continue
        const made = projectNode(key, child as Record<string, unknown>, scope, build, node.className)
        if (made) node.children.push(made)
    }
    return node
}

function snapshot(path: string, scope: Scope, build: Build, name?: string): InstanceNode | undefined {
    if (scope.ignored.some(ignored => ignored(path))) return undefined
    if (build.overlay.has(path)) return fileNode(path, scope, build, name)
    return statSync(path).isDirectory() ? folderNode(path, scope, build, name) : fileNode(path, scope, build, name)
}

const META = /\.meta\.jsonc?$/

function folderNode(path: string, scope: Scope, build: Build, forced?: string): InstanceNode | undefined {
    const project = join(path, "default.project.json")
    if (existsSync(project)) return nestedProject(project, scope, build, forced, basename(path))
    const name = forced ?? basename(path)
    const inMemory = [...build.overlay.keys()].filter(file => dirname(file) === path).map(file => basename(file))
    const entries = [...new Set([...readdirSync(path), ...inMemory])].sort()
    const isInit = (entry: string): boolean => {
        const kind = fileKind(entry, join(path, entry), scope.rules)
        return /^init\./.test(entry) && kind !== undefined && (kind.kind === "script" || kind.kind === "csv")
    }
    const init = entries.find(isInit)
    let node: InstanceNode
    if (init !== undefined) {
        node = fileNode(join(path, init), scope, build, name, join(path, "init"))!
    } else {
        node = blank(name, "Folder")
        applyMeta(node, join(path, "init"))
    }
    for (const entry of entries) {
        if (entry === init || META.test(entry) || entry === ".git" || entry === "node_modules") continue
        if (scope.ignored.some(ignored => ignored(join(path, entry)))) continue
        const child = snapshot(join(path, entry), scope, build)
        if (child) node.children.push(child)
    }
    return node
}

/** The `.meta.json` of a file or of a folder (`init`), by the path it shares. */
function applyMeta(node: InstanceNode, stem: string): void {
    const file = [`${stem}.meta.json`, `${stem}.meta.jsonc`].find(existsSync)
    if (!file) return
    const meta = readJson(file) as Record<string, unknown>
    if (typeof meta.className === "string") node.className = meta.className
    setProperties(node, meta.properties)
    Object.assign(node.attributes, meta.attributes as object | undefined)
    node.tags.push(...((meta.tags as string[] | undefined) ?? []))
    if (typeof meta.ignoreUnknownInstances === "boolean") node.ignoreUnknown = meta.ignoreUnknownInstances
    node.filePaths.push(file)
}

function fileNode(path: string, scope: Scope, build: Build, name?: string, metaStem?: string): InstanceNode | undefined {
    const file = basename(path)
    const found = fileKind(file, path, scope.rules)
    if (!found || found.kind === "ignore") return undefined
    const stem = file.slice(0, file.length - found.suffix.length)
    const named = name ?? stem
    const metaAt = metaStem ?? join(dirname(path), stem)
    const text = (): string => build.overlay.get(path) ?? readFileSync(path, "utf8")
    const parsed = <T>(read: () => T): T => {
        try {
            return read()
        } catch (error) {
            throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
    }

    let node: InstanceNode
    switch (found.kind) {
        case "script": {
            const { className, runContext } = scriptClass(found.script, scope.emitLegacyScripts)
            node = blank(named, className)
            node.properties.Source = text()
            if (runContext !== undefined) node.properties.RunContext = runContext
            break
        }
        case "text":
            node = blank(named, "StringValue")
            node.properties.Value = text()
            break
        case "csv":
            node = blank(named, "LocalizationTable")
            node.properties.__entries = parseCsv(text())
            break
        case "json":
        case "toml":
        case "yaml": {
            node = blank(named, "ModuleScript")
            node.properties.Source = toLuauModule(parsed(() => (found.kind === "json" ? JSON5.parse(text()) : found.kind === "toml" ? parseToml(text()) : parseYaml(text()))))
            break
        }
        case "jsonModel":
            node = parsed(() => modelNode(named, readJson(path) as Record<string, unknown>))
            node.filePaths.push(path)
            return node
        case "rbxm":
            node = blank(named, "Model")
            node.model = readFileSync(path).toString("base64")
            node.filePaths.push(path)
            return node
        case "project":
            return nestedProject(path, scope, build, name, stem)
    }
    node.filePaths.push(path)
    applyMeta(node, metaAt)
    return node
}

function scriptClass(script: string, legacy: boolean): { className: string; runContext?: string } {
    switch (script) {
        case "server": return legacy ? { className: "Script" } : { className: "Script", runContext: "Server" }
        case "client": return legacy ? { className: "LocalScript" } : { className: "Script", runContext: "Client" }
        case "plugin": return { className: "Script", runContext: "Plugin" }
        case "legacy": return legacy ? { className: "Script" } : { className: "Script", runContext: "Legacy" }
        case "local": return { className: "LocalScript" }
        default: return { className: "ModuleScript" }
    }
}

function modelNode(name: string, model: Record<string, unknown>): InstanceNode {
    const className = model.className ?? model.ClassName
    if (typeof className !== "string") throw new Error(`'${name}' has no className`)
    const node = blank(name, className)
    setProperties(node, model.properties ?? model.Properties)
    Object.assign(node.attributes, model.attributes as object | undefined)
    node.tags.push(...((model.tags as string[] | undefined) ?? []))
    if (typeof model.ignoreUnknownInstances === "boolean") node.ignoreUnknown = model.ignoreUnknownInstances
    const children = (model.children ?? model.Children ?? []) as Record<string, unknown>[]
    for (const child of children) {
        const childName = child.name ?? child.Name
        if (typeof childName !== "string") throw new Error(`a child of '${name}' has no name`)
        node.children.push(modelNode(childName, child))
    }
    return node
}

/** A `$path`'s key names a nested project; else its own `name`, then its file. */
function nestedProject(file: string, scope: Scope, build: Build, forced: string | undefined, fallback: string): InstanceNode | undefined {
    build.projects.add(file)
    const project = readProject(file)
    if (!project.tree) throw new Error(`${file}: the project has no 'tree'`)
    const node = projectNode(forced ?? project.name ?? fallback, project.tree, scopeOf(project, file, scope), build, undefined)
    node?.filePaths.push(file)
    return node
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Children in a fixed order, and the hashes, once the tree is whole. */
function seal(node: InstanceNode): void {
    node.children.sort((a, b) => compare(a.name, b.name) || compare(a.className, b.className))
    for (const child of node.children) seal(child)
    node.hash = createHash("sha1")
        .update(JSON.stringify([ownOf(node), node.children.map(child => child.hash)]))
        .digest("base64")
}

/** What this instance itself is, children aside. */
export function ownOf(node: InstanceNode): unknown {
    const properties = Object.keys(node.properties).sort().map(key => [key, node.properties[key]])
    const attributes = Object.keys(node.attributes).sort().map(key => [key, node.attributes[key]])
    return [node.className, properties, attributes, node.tags, node.ignoreUnknown, node.model ?? null]
}
