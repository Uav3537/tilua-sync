/**
 * `tilua-sync play` and `tilua-sync stop`: a play test, started and ended from
 * here, as Studio's Play (or Run) button and its Stop do.
 *
 * `play` waits until Studio has the files as they are on disk, asks the edit
 * DataModel's plugin to start it (`StudioTestService`), and returns once the test's server, and in `play` mode a client, have found
 * `connect` and take scripts: `tilua-sync run --context server` (or `client`)
 * then runs in them. `stop` asks the test's server to end it, and returns once
 * its DataModels are gone.
 */
import { ask } from "./client.js"
import type { PlayRequest } from "./server.js"

export interface PlayOptions {
    mode: "play" | "run"
    /** Seconds to wait for the files to be in Studio and then for the test's DataModels
     *  (`play`), or for its end (`stop`). */
    timeout: number
    json: boolean
}

export async function play(folder: string, options: PlayOptions): Promise<number> {
    const body: PlayRequest = { mode: options.mode, timeout: options.timeout }
    const answer = await ask<{ ok: boolean; mode: string; contexts: string[] }>(folder, "/api/play", {
        method: "POST",
        body: JSON.stringify(body),
        seconds: options.timeout * 2 + 30,
    })
    if (options.json) process.stdout.write(`${JSON.stringify(answer)}\n`)
    else process.stdout.write(`Play test started (${answer.mode}): ${answer.contexts.join(", ")} take scripts\n`)
    return 0
}

export async function stop(folder: string, options: Omit<PlayOptions, "mode">): Promise<number> {
    const answer = await ask<{ ok: boolean }>(folder, "/api/stop", {
        method: "POST",
        body: JSON.stringify({ timeout: options.timeout }),
        seconds: options.timeout + 30,
    })
    if (options.json) process.stdout.write(`${JSON.stringify(answer)}\n`)
    else process.stdout.write("Play test ended\n")
    return 0
}
