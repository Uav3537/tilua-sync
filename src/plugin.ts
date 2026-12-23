import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { VERSION } from "./version.js"

function pluginsFolder(): string {
    if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Roblox", "Plugins")
    return join(homedir(), "Documents", "Roblox", "Plugins")
}

/** The plugin's source, stamped with this package's version: the server refuses another's. */
export function pluginSource(): string {
    const source = join(dirname(fileURLToPath(import.meta.url)), "..", "plugin", "TiluaSync.lua")
    return readFileSync(source, "utf8").replace("__VERSION__", () => VERSION)
}

/** Copy the plugin into Studio's plugins folder, unless it is there already. */
export function installPlugin(): "updated" | "current" {
    const source = pluginSource()
    const folder = pluginsFolder()
    const target = join(folder, "TiluaSync.lua")
    if (existsSync(target) && readFileSync(target, "utf8") === source) return "current"
    mkdirSync(folder, { recursive: true })
    writeFileSync(target, source)
    return "updated"
}
