import { ownOf, type InstanceNode } from "./project.js"

/** Instances from the root down, each by name and class. */
export type NodePath = [name: string, className: string][]

/** Make what is at `path` be `node`, and everything under it. */
export interface Patch {
    path: NodePath
    node: WireNode
}

/** A node as it goes to the plugin. */
export interface WireNode {
    name: string
    className: string
    properties?: Record<string, unknown>
    attributes?: Record<string, unknown>
    tags?: string[]
    ignoreUnknown?: true
    model?: string
    hash: string
    children?: WireNode[]
}

export function toWire(node: InstanceNode): WireNode {
    const wire: WireNode = { name: node.name, className: node.className, hash: node.hash }
    if (Object.keys(node.properties).length) wire.properties = node.properties
    if (Object.keys(node.attributes).length) wire.attributes = node.attributes
    if (node.tags.length) wire.tags = node.tags
    if (node.ignoreUnknown) wire.ignoreUnknown = true
    if (node.model !== undefined) wire.model = node.model
    if (node.children.length) wire.children = node.children.map(toWire)
    return wire
}

const childKeys = (node: InstanceNode): string => JSON.stringify(node.children.map(child => [child.name, child.className]))

/** The fewest subtrees to send to turn `before` into `after`: an instance
 *  whose own content or set of children changed goes whole, with all under it. */
export function diff(before: InstanceNode, after: InstanceNode, path: NodePath = []): Patch[] {
    if (before.hash === after.hash) return []
    if (JSON.stringify(ownOf(before)) !== JSON.stringify(ownOf(after)) || childKeys(before) !== childKeys(after)) {
        return [{ path, node: toWire(after) }]
    }
    // The children are in the same order on both sides: the keys are equal.
    return after.children.flatMap((child, index) => diff(before.children[index], child, [...path, [child.name, child.className]]))
}
