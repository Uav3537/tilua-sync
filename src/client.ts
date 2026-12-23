/**
 * How the commands (`run`, `status`, `logs`) reach `connect`: it writes where
 * it serves, and a token, to `.tilua/connect.json`, and its server answers
 * them only with that token.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** Where `connect` says it serves, from the project's folder. */
const CONNECTION = join(".tilua", "connect.json")

export interface Connection {
    port: number
    token: string
    pid: number
}

export function writeConnection(folder: string, connection: Connection): void {
    mkdirSync(join(folder, ".tilua"), { recursive: true })
    writeFileSync(join(folder, CONNECTION), `${JSON.stringify(connection)}\n`, { mode: 0o600 })
}

/** Take the file away, if it is still this server's. */
export function forgetConnection(folder: string, token: string): void {
    try {
        if (readConnection(folder)?.token === token) rmSync(join(folder, CONNECTION))
    } catch {
        // Gone already.
    }
}

function readConnection(folder: string): Connection | undefined {
    const file = join(folder, CONNECTION)
    if (!existsSync(file)) return undefined
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<Connection>
    if (typeof value.port !== "number" || typeof value.token !== "string" || typeof value.pid !== "number") return undefined
    return value as Connection
}

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM"
    }
}

/** Is a `connect` serving `folder`? */
export function isServed(folder: string): boolean {
    const connection = readConnection(folder)
    return connection !== undefined && isRunning(connection.pid)
}

/** What a command said went wrong, said already: it has only to exit. */
export class CommandFailed extends Error {}

function fail(message: string): never {
    console.error(message)
    throw new CommandFailed(message)
}

/** Ask `connect` serving `folder`, and answer what it said, as JSON. */
export async function ask<T>(folder: string, route: string, init: RequestInit & { seconds: number }): Promise<T> {
    const connection = readConnection(folder)
    if (!connection || !isRunning(connection.pid)) {
        fail("Nothing is serving this folder: run `tilua-sync connect` here, and connect Studio to it")
    }
    let response: Response
    try {
        response = await fetch(`http://127.0.0.1:${connection.port}${route}`, {
            ...init,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${connection.token}` },
            signal: AbortSignal.timeout(init.seconds * 1000),
        })
    } catch (error) {
        fail(`Could not reach \`tilua-sync connect\` on port ${connection.port}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const text = await response.text()
    if (!response.ok) {
        let message = text
        try {
            message = (JSON.parse(text) as { error?: string }).error ?? text
        } catch {
            // Not JSON: as it is.
        }
        fail(message || `HTTP ${response.status}`)
    }
    return JSON.parse(text) as T
}

/** `12:03:04`, in this computer's time. */
export function clock(ms: number): string {
    const at = new Date(ms)
    return [at.getHours(), at.getMinutes(), at.getSeconds()].map(n => String(n).padStart(2, "0")).join(":")
}
