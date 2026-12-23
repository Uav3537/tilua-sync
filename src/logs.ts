/**
 * `tilua-sync logs`: what Studio's output said, without copying it out of the
 * Output window.
 *
 * The plugin listens to `LogService.MessageOut` in every DataModel it runs in
 * — the edit one, and in a play test the server's and each client's — and
 * sends it to `connect`, which keeps the last lines. Each says which
 * DataModel it came from. A place in a compiled file
 * (`ReplicatedStorage.Shared.Shop:12`) is named as the line of the `.tilua`
 * it came from (`src/shared/Shop.tilua:9`); `--json` has Studio's own text
 * too, as `raw`.
 */
import { ask, clock } from "./client.js"
import { present } from "./output.js"
import type { LogEntry, LogLevel } from "./server.js"

export interface LogsOptions {
    json: boolean
    /** `30s`, `5m`, `1h`, `12:03`, `12:03:04`, or a date. */
    since?: string
    level?: LogLevel
    /** `edit`, `server` or `client`. */
    context?: string
    follow: boolean
    /** Print all of it, however long. */
    full: boolean
}

/** When `text` says, in milliseconds since the epoch. */
export function parseSince(text: string, now = Date.now()): number | undefined {
    const ago = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(text)
    if (ago) return now - Number(ago[1]) * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[ago[2] as "ms" | "s" | "m" | "h"]
    const time = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
    if (time) {
        const at = new Date(now)
        at.setHours(Number(time[1]), Number(time[2]), Number(time[3] ?? 0), 0)
        // A time later than now is yesterday's.
        if (at.getTime() > now) at.setDate(at.getDate() - 1)
        return at.getTime()
    }
    const date = Date.parse(text)
    return Number.isNaN(date) ? undefined : date
}

export async function logs(folder: string, options: LogsOptions): Promise<number> {
    let since = 0
    if (options.since !== undefined) {
        const parsed = parseSince(options.since)
        if (parsed === undefined) {
            console.error(`--since: not a time: ${options.since} (30s, 5m, 1h, 12:03, 12:03:04, or a date)`)
            return 2
        }
        since = parsed
    }
    const query = (after: number, follow: boolean): string => {
        const params = new URLSearchParams()
        if (since) params.set("since", String(since))
        if (after) params.set("after", String(after))
        if (options.level) params.set("level", options.level)
        if (options.context) params.set("context", options.context)
        if (follow) params.set("follow", "1")
        return `/api/logs?${params}`
    }
    let after = 0
    let follow = false
    for (;;) {
        const answer = await ask<{ entries: LogEntry[]; last: number; dropped?: number }>(folder, query(after, follow), { method: "GET", seconds: 60 })
        if (answer.dropped && !after) console.error(`${answer.dropped} earlier lines were not kept`)
        present(folder, answer.entries.map(entry => ({ to: "stdout", text: `${options.json ? asJson(entry) : asText(entry)}\n` })), {
            command: "logs", full: options.full || options.json || options.follow, preview: "end",
        })
        after = answer.last
        if (!options.follow) return 0
        follow = true
    }
}

function asText(entry: LogEntry): string {
    const from = entry.player ? `${entry.context}:${entry.player}` : entry.context
    const level = entry.level === "error" ? "error: " : entry.level === "warn" ? "warning: " : ""
    const [first, ...rest] = entry.text.replace(/\n+$/, "").split("\n")
    return [`${clock(entry.time)} [${from}] ${level}${first}`, ...rest.map(line => `    ${line}`)].join("\n")
}

function asJson(entry: LogEntry): string {
    return JSON.stringify({
        time: new Date(entry.time).toISOString(),
        place: entry.place,
        context: entry.context,
        ...(entry.player && { player: entry.player }),
        level: entry.level,
        text: entry.text,
        raw: entry.raw,
    })
}
