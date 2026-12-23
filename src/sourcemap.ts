/**
 * The sourcemap tilua types the game from: the project's tree, with what Studio
 * sent merged in, so instances the project does not map are typed as well.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import type { InstanceNode } from "./project.js"

/** Where the generated files go, out of the way, from the project's folder. */
export const SOURCE_MAP = ".tilua/sourcemap.json"

export interface MapNode {
    name: string
    className: string
    filePaths?: string[]
    children?: MapNode[]
}

/** What is inside these is never reached from code and far too much to type: a
 *  KeyframeSequence the animation editor saves holds thousands of nested Poses,
 *  and a few of them run tilua out of memory. The instance itself stays. */
const OPAQUE = new Set(["KeyframeSequence"])

export function prune(node: MapNode): MapNode {
    if (OPAQUE.has(node.className)) delete node.children
    else node.children?.forEach(prune)
    return node
}

/** `place` says where a file counts as being: tilua finds each file's `script`
 *  in the sourcemap by its path under `outDir`, whether or not that is on disk. */
export function toMapNode(node: InstanceNode, folder: string, place: (path: string) => string = path => path): MapNode {
    const map: MapNode = { name: node.name, className: node.className }
    if (node.filePaths.length) {
        map.filePaths = node.filePaths.map(path => relative(folder, place(path)).replace(/\\/g, "/"))
    }
    if (node.children.length) map.children = node.children.map(child => toMapNode(child, folder, place))
    return map
}

/** Studio's tree has everything; the project's says which files it came from,
 *  and has what Studio has not been sent yet. */
export function merge(project: MapNode | undefined, studio: MapNode | undefined): MapNode | undefined {
    if (!project) return studio
    if (!studio) return project
    const node: MapNode = { name: project.name, className: studio.className }
    if (project.filePaths) node.filePaths = project.filePaths
    const theirs = project.children ?? []
    const used = new Set<number>()
    const children: MapNode[] = []
    for (const child of studio.children ?? []) {
        const index = theirs.findIndex((other, i) => !used.has(i) && other.name === child.name && other.className === child.className)
        if (index === -1) children.push(child)
        else {
            used.add(index)
            children.push(merge(theirs[index], child)!)
        }
    }
    theirs.forEach((child, i) => {
        if (!used.has(i)) children.push(child)
    })
    if (children.length) node.children = children
    return node
}

/** The merged sourcemap on disk, written only when it changed; and the last
 *  tree Studio sent, kept beside it so types survive Studio being closed. */
export class SourceMap {
    private studio: MapNode | undefined
    private project: MapNode | undefined
    private written: string | undefined
    private readonly cache: string

    constructor(private readonly target: string) {
        this.cache = join(dirname(target), "sourcemap.studio.json")
        mkdirSync(dirname(target), { recursive: true })
        if (existsSync(this.cache)) {
            try {
                this.studio = prune(JSON.parse(readFileSync(this.cache, "utf8").trimStart()) as MapNode)
            } catch {
                this.studio = undefined
            }
        }
    }

    setProject(project: MapNode): void {
        this.project = project
        this.write()
    }

    /** Did the sourcemap change? */
    setStudio(text: string): boolean {
        this.studio = prune(JSON.parse(text) as MapNode)
        writeFileSync(this.cache, text)
        return this.write()
    }

    private write(): boolean {
        const text = JSON.stringify(merge(this.project, this.studio))
        if (text === this.written) return false
        this.written = text
        writeFileSync(resolve(this.target), text)
        return true
    }
}
