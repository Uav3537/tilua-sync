/**
 * Studio's names for the project's files, back to the files.
 *
 * What Studio prints names a script by where it is in the game, and a line of
 * what was synced: `ReplicatedStorage.Shared.Shop:12: attempt to index nil`.
 * For a `.tilua` that line is one of the compiled Luau, and the compiler says
 * where each of those was written (its line map). So the message can say
 * `src/shared/Shop.tilua:9: attempt to index nil`.
 *
 * A play test runs some scripts somewhere else than where the project puts
 * them: Studio copies `StarterPlayerScripts` into each player's
 * `PlayerScripts`, `StarterGui` into `PlayerGui`, `StarterPack` into the
 * `Backpack` and `StarterCharacterScripts` into the character. Those places
 * are read as the ones they came from.
 */
import type { InstanceNode } from "./project.js"

/** Where a line of a compiled file was written. */
export interface Origin {
    file: string
    line: number
}

export type LineMaps = ReadonlyMap<string, ReadonlyMap<number, Origin>>

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** What Studio's name for the instance at `names` (from the DataModel down) may look like, as a pattern. */
function namesOf(names: readonly string[]): string[] {
    const exact = names.map(escape).join("\\.")
    const player = "[^.:\\s'\"]+"
    const rest = (from: number): string => names.slice(from).map(escape).join("\\.")
    const [service, folder] = names
    const more: string[] = []
    if (service === "StarterPlayer" && folder === "StarterPlayerScripts" && names.length > 2) {
        more.push(`Players\\.${player}\\.PlayerScripts\\.${rest(2)}`)
    } else if (service === "StarterPlayer" && folder === "StarterCharacterScripts" && names.length > 2) {
        more.push(`Workspace\\.${player}\\.${rest(2)}`)
    } else if (service === "StarterGui" && names.length > 1) {
        more.push(`Players\\.${player}\\.PlayerGui\\.${rest(1)}`)
    } else if (service === "StarterPack" && names.length > 1) {
        more.push(`Players\\.${player}\\.Backpack\\.${rest(1)}`)
    }
    return [exact, ...more]
}

/**
 * A function that names, in `text`, each line of a compiled file Studio has
 * by the place in the project it came from. What it does not know is left
 * as it is.
 */
export function placeMapper(root: InstanceNode, lines: LineMaps): (text: string) => string {
    const patterns: string[] = []
    const maps: ReadonlyMap<number, Origin>[] = []
    const walk = (node: InstanceNode, names: string[]): void => {
        const map = node.filePaths.map(path => lines.get(path)).find(found => found !== undefined)
        if (map && names.length) {
            for (const pattern of namesOf(names)) {
                patterns.push(pattern)
                maps.push(map)
            }
        }
        for (const child of node.children) walk(child, [...names, child.name])
    }
    walk(root, [])
    if (!patterns.length) return text => text
    // One group a name; then the line, as an error (`:12`) or a traceback
    // (`, line 12`, `', Line 12`) says it.
    const pattern = new RegExp(`(?<![\\w.])(?:${patterns.map(p => `(${p})`).join("|")})(:|, line |', Line )(\\d+)`, "g")
    return text => text.replace(pattern, (whole: string, ...groups: unknown[]) => {
        const at = groups.findIndex((group, i) => i < patterns.length && group !== undefined)
        const separator = groups[patterns.length] as string
        const line = Number(groups[patterns.length + 1])
        const origin = maps[at]?.get(line)
        if (!origin) return whole
        if (separator === ":") return `${origin.file}:${origin.line}`
        if (separator === ", line ") return `${origin.file}, line ${origin.line}`
        return `${origin.file}', Line ${origin.line}`
    })
}
