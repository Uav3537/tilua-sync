#!/usr/bin/env node
/**
 *   tilua-sync init
 *   tilua-sync connect [--port <port>] [--type developing|production]
 *   tilua-sync run (<file> | -e <code>) [--context edit|server|client] [--player <name>] [--json] [--full] [--timeout <seconds>] [--noCheck] [-- <args>...]
 *   tilua-sync play [--run] [--timeout <seconds>] [--json]
 *   tilua-sync stop [--timeout <seconds>] [--json]
 *   tilua-sync status [--wait] [--timeout <seconds>] [--json] [--full]
 *   tilua-sync publish [--noCheck] [--timeout <seconds>]
 *   tilua-sync logs [--since <time>] [--level info|warn|error] [--context edit|server|client] [--follow] [--json] [--full]
 *
 * `init` sets this folder up: a Rojo project, the tilua compiler and config, and
 * the Studio plugin. `connect` keeps Studio the same as `src`, built for Studio
 * alone unless `--type production` says it is to be published. `publish` puts a
 * production build in Studio and publishes it (publish.ts). The rest ask
 * the `connect` serving this folder: `run` (or `exec`) runs a script in the
 * place it is syncing, or in a play test's server or client (run.ts), `play`
 * and `stop` start and end that play test (play.ts), `status` says whether that place has the
 * files as they are (status.ts), and `logs` shows what Studio's output said
 * (logs.ts). What is too long to print is saved to a file, unless `--full`
 * (output.ts).
 */
import { CommandFailed } from "./client.js"
import { connect } from "./connect.js"
import { init } from "./init.js"
import { logs, type LogsOptions } from "./logs.js"
import { play, stop, type PlayOptions } from "./play.js"
import { publish, type PublishOptions } from "./publish.js"
import { run, type RunOptions } from "./run.js"
import { status, type StatusOptions } from "./status.js"

const usage = [
    "usage: tilua-sync init",
    "       tilua-sync connect [--port <port>] [--type developing|production]",
    "       tilua-sync run (<file> | -e <code>) [--context edit|server|client] [--player <name>] [--json] [--full] [--timeout <seconds>] [--noCheck] [-- <args>...]",
    "       tilua-sync play [--run] [--timeout <seconds>] [--json]",
    "       tilua-sync stop [--timeout <seconds>] [--json]",
    "       tilua-sync status [--wait] [--timeout <seconds>] [--json] [--full]",
    "       tilua-sync publish [--noCheck] [--timeout <seconds>]",
    "       tilua-sync logs [--since <time>] [--level info|warn|error] [--context edit|server|client] [--follow] [--json] [--full]",
].join("\n")

function fail(message: string): never {
    console.error(message)
    process.exit(2)
}

function seconds(value: string | undefined, flag: string): number {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed <= 0) fail(`${flag} must be a number of seconds`)
    return parsed
}

function runOptions(rest: string[]): RunOptions {
    const options: RunOptions = { json: false, full: false, timeout: 30, typeCheck: true, args: [], context: "edit" }
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]
        if (arg === "--") {
            options.args = rest.slice(i + 1)
            break
        }
        if (arg === "-e") {
            if (rest[i + 1] === undefined) fail("-e needs the code to run")
            options.code = rest[++i]
        } else if (arg === "--json") options.json = true
        else if (arg === "--full") options.full = true
        else if (arg === "--noCheck") options.typeCheck = false
        else if (arg === "--timeout") options.timeout = seconds(rest[++i], "--timeout")
        else if (arg === "--context") {
            const context = rest[++i]
            if (context !== "edit" && context !== "server" && context !== "client") fail("--context must be edit, server or client")
            options.context = context
        } else if (arg === "--player") {
            if (!rest[i + 1]) fail("--player needs a player's name")
            options.player = rest[++i]
        } else if (arg.startsWith("-")) fail(usage)
        else if (options.file === undefined) options.file = arg
        else fail(usage)
    }
    if ((options.file === undefined) === (options.code === undefined)) fail("run takes a file, or -e with the code: one of them")
    if (options.player !== undefined && options.context === "edit") options.context = "client"
    if (options.player !== undefined && options.context !== "client") fail("--player names a client: use it with --context client")
    return options
}

function playOptions(rest: string[], canRun: boolean): PlayOptions {
    const options: PlayOptions = { mode: "play", timeout: 60, json: false }
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]
        if (arg === "--json") options.json = true
        else if (arg === "--run" && canRun) options.mode = "run"
        else if (arg === "--timeout") options.timeout = seconds(rest[++i], "--timeout")
        else fail(usage)
    }
    return options
}

function statusOptions(rest: string[]): StatusOptions {
    const options: StatusOptions = { json: false, full: false, wait: false, timeout: 60 }
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]
        if (arg === "--json") options.json = true
        else if (arg === "--full") options.full = true
        else if (arg === "--wait") options.wait = true
        else if (arg === "--timeout") options.timeout = seconds(rest[++i], "--timeout")
        else fail(usage)
    }
    return options
}

function publishOptions(rest: string[]): PublishOptions {
    const options: PublishOptions = { typeCheck: true, timeout: 120 }
    for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--noCheck") options.typeCheck = false
        else if (rest[i] === "--timeout") options.timeout = seconds(rest[++i], "--timeout")
        else fail(usage)
    }
    return options
}

function logsOptions(rest: string[]): LogsOptions {
    const options: LogsOptions = { json: false, full: false, follow: false }
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]
        if (arg === "--json") options.json = true
        else if (arg === "--full") options.full = true
        else if (arg === "--follow" || arg === "-f") options.follow = true
        else if (arg === "--since") {
            if (rest[i + 1] === undefined) fail("--since needs a time: 30s, 5m, 1h, 12:03, or a date")
            options.since = rest[++i]
        } else if (arg === "--level") {
            const level = rest[++i]
            if (level !== "info" && level !== "warn" && level !== "error") fail("--level must be info, warn or error")
            options.level = level
        } else if (arg === "--context") {
            const context = rest[++i]
            if (context !== "edit" && context !== "server" && context !== "client") fail("--context must be edit, server or client")
            options.context = context
        } else fail(usage)
    }
    return options
}

async function main(): Promise<void> {
    const [command, ...rest] = process.argv.slice(2)
    if (command === "init") return init(process.cwd())
    if (command === "connect") {
        let port: number | undefined
        let type: "developing" | "production" = "developing"
        for (let i = 0; i < rest.length; i++) {
            if (rest[i] === "--port") port = Number(rest[++i])
            else if (rest[i] === "--type") {
                const wanted = rest[++i]
                if (wanted !== "developing" && wanted !== "production") fail("--type must be developing or production")
                type = wanted
            }
            else fail(usage)
        }
        if (port !== undefined && !Number.isInteger(port)) fail("--port must be a number")
        await connect(process.cwd(), port, type)
        return
    }
    if (command === "run" || command === "exec") process.exit(await run(process.cwd(), runOptions(rest)))
    if (command === "play") process.exit(await play(process.cwd(), playOptions(rest, true)))
    if (command === "stop") process.exit(await stop(process.cwd(), playOptions(rest, false)))
    if (command === "publish") process.exit(await publish(process.cwd(), publishOptions(rest)))
    if (command === "status") process.exit(await status(process.cwd(), statusOptions(rest)))
    if (command === "logs") process.exit(await logs(process.cwd(), logsOptions(rest)))
    console.error(usage)
    process.exit(command === undefined || command === "--help" || command === "-h" ? 0 : 2)
}

main().catch(error => {
    // Said already.
    if (!(error instanceof CommandFailed)) console.error(error instanceof Error ? error.message : error)
    process.exit(1)
})
