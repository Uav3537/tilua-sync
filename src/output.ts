/**
 * What a command prints, when it is too much to print.
 *
 * A terminal, and an agent reading one, cut long output wherever their own
 * limit falls. Past `LIMIT` the whole of it goes to a file in `.tilua/output`
 * instead, and what is printed says so, names the file and shows a part.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** How many characters are printed as they are. Low, as an agent pays for each
 *  one it reads: about a thousand tokens. */
export const LIMIT = 4_000
const PREVIEW = 1_000
/** How many of these files are kept: the oldest go first. */
const KEPT_FILES = 20
const FOLDER = join(".tilua", "output")
const FILE = /^(?:run|logs|status)-\d{4}-\d{2}-\d{2}T[\d-]+Z(?:-\d+)?\.(?:txt|json)$/

export interface Piece {
    to: "stdout" | "stderr"
    text: string
}

export interface PresentOptions {
    /** What it is of, which names the file. */
    command: "run" | "logs" | "status"
    /** Print all of it, however long. */
    full: boolean
    /** Which end the part shown is from. */
    preview: "start" | "end"
}

/** Print `pieces` in order, or save them and say where. */
export function present(folder: string, pieces: readonly Piece[], options: PresentOptions): void {
    const text = pieces.map(piece => piece.text).join("")
    const file = options.full || text.length <= LIMIT ? undefined : save(folder, options.command, text)
    if (file === undefined) {
        for (const piece of pieces) process[piece.to].write(piece.text)
        return
    }
    const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0)
    const shown = options.preview === "start" ? text.slice(0, PREVIEW) : text.slice(-PREVIEW)
    process.stdout.write([
        `Output too long (${text.length} characters, ${lines} lines), so it was saved to a file. Read this file for all of it:`,
        file,
        "Search it, or read it in parts. To print everything here instead, run the command again with --full.",
        "",
        `${options.preview === "start" ? "First" : "Last"} ${PREVIEW} characters:`,
        shown.replace(/\n+$/, ""),
        "",
    ].join("\n"))
}

/** The file it is in, or nothing when it could not be written: then it is printed. */
export function save(folder: string, command: PresentOptions["command"], text: string, extension: "txt" | "json" = "txt"): string | undefined {
    try {
        const at = join(folder, FOLDER)
        mkdirSync(at, { recursive: true })
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        for (let n = 1; ; n++) {
            const name = `${command}-${stamp}${n > 1 ? `-${n}` : ""}.${extension}`
            try {
                writeFileSync(join(at, name), text, { flag: "wx" })
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") continue
                throw error
            }
            prune(at)
            return join(at, name)
        }
    } catch {
        return undefined
    }
}

function prune(at: string): void {
    const when = (name: string): string => name.slice(name.indexOf("-") + 1)
    const files = readdirSync(at).filter(name => FILE.test(name)).sort((a, b) => (when(a) < when(b) ? 1 : -1))
    for (const name of files.slice(KEPT_FILES)) rmSync(join(at, name), { force: true })
}
