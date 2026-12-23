/**
 * `tilua-sync status`: whether Studio has the files as they are — which place
 * is connected, when it last got a change, and what the last build said when
 * Studio did not get it (a file that does not parse, a `$path` that is
 * missing, a module that does not compile).
 *
 * `--wait` first waits until what is on disk now is in Studio: the build
 * that reads it has ended, and the place has what it sent. After an edit,
 * `status --wait && tilua-sync run check.luau` runs against the new code.
 *
 * Exits with 0 when Studio is up to date, and 1 when it is not.
 */
import { ask, clock } from "./client.js"
import { present } from "./output.js"
import type { BuildState } from "./server.js"

export interface StatusOptions {
    json: boolean
    wait: boolean
    /** Print all of it, however long. */
    full: boolean
    /** Seconds. */
    timeout: number
}

interface Place {
    place: string
    name: string
    connected: boolean
    connectedAt: number
    revision: number
    syncedAt: number | null
    upToDate: boolean
}

interface Status {
    project: string
    revision: number
    upToDate: boolean
    settled: boolean
    build: BuildState
    places: Place[]
    /** Scripts `tilua-sync run` sent that Studio is running; older servers send none. */
    running?: { name: string; at: number }[]
    /** Scripts waiting for those to end. */
    queued?: number
    /** A Studio plugin of another version, refused; older servers send none. */
    mismatch?: string | null
    /** A play test's DataModels taking scripts (`server`, `client:Player1`); older servers send none. */
    play?: string[]
    /** `tilua-sync publish` is running; older servers send none. */
    publishing?: boolean
}

export async function status(folder: string, options: StatusOptions): Promise<number> {
    const query = options.wait ? `?wait=1&timeout=${options.timeout}` : ""
    const answer = await ask<Status>(folder, `/api/status${query}`, { method: "GET", seconds: options.timeout + 20 })
    if (options.json) {
        process.stdout.write(`${JSON.stringify(answer)}\n`)
        return answer.upToDate ? 0 : 1
    }
    const lines: string[] = []
    const { build } = answer
    const connected = answer.places.filter(place => place.connected)
    let summary: string
    if (answer.upToDate) summary = "Studio is up to date"
    else if (!build.ok) summary = "Studio is not up to date: the last build was not sent"
    else if (build.pending) summary = "Studio is not up to date: a change is being built"
    else if (!connected.length) summary = "No Studio place is connected"
    else summary = "Studio is not up to date: it has not got the last change yet"
    if (options.wait && !answer.settled) summary += ` (gave up waiting after ${options.timeout}s)`
    lines.push(`${answer.project}: ${summary}`)

    for (const place of answer.places) {
        const named = place.name ? ` "${place.name}"` : ""
        const state = place.connected ? `connected since ${clock(place.connectedAt)}` : "disconnected"
        const synced = place.syncedAt !== null
            ? `, synced ${clock(place.syncedAt)} (revision ${place.revision}${place.upToDate ? ", the last" : ` of ${answer.revision}`})`
            : ", not synced yet"
        lines.push(`  place ${place.place}${named}: ${state}${synced}`)
    }
    if (answer.mismatch) lines.push(`  ${answer.mismatch}`)
    else if (!answer.places.length) lines.push("  no place has connected: press Connect in the tilua-sync window in Studio")

    const when = `${build.at ? clock(build.at) : "never"}${build.type ? ` (${build.type})` : ""}`
    if (build.ok) lines.push(`Last build: ${when}, sent to Studio${build.diagnostics.length ? `, with ${build.diagnostics.length} diagnostic${build.diagnostics.length === 1 ? "" : "s"}:` : ""}`)
    else lines.push(`Last build: ${when}, not sent to Studio, which still has the build before it:`)
    for (const problem of build.ok ? build.diagnostics : unique([...build.problems, ...build.diagnostics])) lines.push(`  ${problem}`)
    if (answer.publishing) lines.push("`tilua-sync publish` is running: changes are sent once it ends.")
    else if (build.pending) lines.push("A change is being built now.")
    for (const job of answer.running ?? []) lines.push(`Studio is running ${job.name}, since ${clock(job.at)}: the next \`tilua-sync run\` waits for it`)
    if (answer.play?.length) lines.push(`Play test running: ${answer.play.join(", ")} take scripts (\`tilua-sync run --context server|client\`)`)
    if (answer.queued) lines.push(`${answer.queued} more script${answer.queued === 1 ? "" : "s"} waiting to run`)
    present(folder, [{ to: "stdout", text: `${lines.join("\n")}\n` }], { command: "status", full: options.full, preview: "start" })
    return answer.upToDate ? 0 : 1
}

function unique(lines: string[]): string[] {
    return [...new Set(lines)]
}
