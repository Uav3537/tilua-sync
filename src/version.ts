import { readFileSync } from "node:fs"

/** This package's version: what `connect` serves with, and the plugin it installs is stamped with. */
export const VERSION: string = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version
