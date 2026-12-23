/**
 * `tilua-sync publish`: a production build in Studio, and that published.
 *
 * With a `connect` serving this folder, it is asked to: it puts its own
 * syncing off, sends the production build, publishes, and goes back to the build
 * it had. Without one, this serves the folder itself for as long as it takes.
 */
import { ask, CommandFailed, isServed } from "./client.js"
import { connect } from "./connect.js"

export interface PublishOptions {
    /** Refuse a project with type errors. */
    typeCheck: boolean
    /** Seconds each step in Studio may take. */
    timeout: number
}

export interface Published {
    place: string
    name: string
    /** What Studio is left with. */
    left: "developing" | "production"
}

export async function publish(folder: string, options: PublishOptions): Promise<number> {
    if (process.platform !== "win32") throw new Error("tilua-sync publish presses Alt+P in Studio's window, which it can do on Windows alone")
    let done: Published
    if (isServed(folder)) {
        console.log("Publishing through the `tilua-sync connect` serving this folder: its output shows each step")
        const answer = await ask<Published | { error: string }>(folder, "/api/publish", {
            method: "POST",
            body: JSON.stringify(options),
            // Two steps in Studio, and the build.
            seconds: options.timeout * 2 + 600,
        })
        if ("error" in answer) {
            console.error(answer.error)
            throw new CommandFailed(answer.error)
        }
        done = answer
    } else {
        const serving = await connect(folder, undefined, "production")
        try {
            done = await serving.publish(options, options.timeout)
        } finally {
            serving.close()
        }
    }
    console.log(`Published place ${done.place}${done.name ? ` "${done.name}"` : ""}`)
    if (done.left === "developing") console.log("Studio is going back to the developing build")
    return 0
}
