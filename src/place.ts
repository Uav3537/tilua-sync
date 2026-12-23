/**
 * Which Studio place this folder's project syncs into: the last one its
 * Connect button was clicked for, in `.tilua/place.json`. Only that place
 * connects by itself. It is this computer's; `servePlaceIds` in the project
 * file says it for everyone, and then this is not used.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const PLACE = join(".tilua", "place.json")

export interface SavedPlace {
    placeId: string
    name: string
}

export function readPlace(folder: string): SavedPlace | undefined {
    try {
        const value = JSON.parse(readFileSync(join(folder, PLACE), "utf8")) as Partial<SavedPlace> | null
        // An unpublished place has no id of its own: 0 is every one of them.
        if (typeof value?.placeId !== "string" || !/^[1-9]\d*$/.test(value.placeId)) return undefined
        return { placeId: value.placeId, name: typeof value.name === "string" ? value.name : "" }
    } catch {
        // None, or not one: it takes a click.
        return undefined
    }
}

export function writePlace(folder: string, place: SavedPlace | undefined): void {
    if (!place) return rmSync(join(folder, PLACE), { force: true })
    mkdirSync(join(folder, ".tilua"), { recursive: true })
    writeFileSync(join(folder, PLACE), `${JSON.stringify(place, null, 2)}\n`)
}
