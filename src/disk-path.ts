/**
 * Windows paths in the one form every check reads. Git Bash writes a disk path as `/c/x`, `C:/x` or
 * `C:\x` and a network share as `//server/share`; Windows only opens some of those. Inside pi-guru a
 * drive is `/c/x` and a share `/unc/server/share`, so the checks see the same `/` paths as on other
 * systems, and {@link toDisk} turns one back when a file is opened. Elsewhere both do nothing.
 *
 * Looking at a file on a share makes Windows connect and sign in to that server. So a share is only
 * opened when its server is this machine, or {@link openShares} says the person trusts it.
 */

import { tmpdir } from "node:os";

let windows = process.platform === "win32";
let tests: string | undefined;
let trusted: (server: string) => boolean = () => false;

export const onWindows = (): boolean => windows;

/** For tests: act as on Windows, with drive `c` and the shares as folders `c` and `unc` under `disk`. */
export function pretendWindows(on: boolean, disk?: string): void {
	windows = on;
	tests = disk;
	trusted = () => false;
}

/** Say which servers' shares may be opened. */
export function openShares(may: (server: string) => boolean): void {
	trusted = may;
}

/** A path as typed, or as Windows gives it, in the form the checks use. Relative paths stay relative. */
export function fromDisk(path: string): string {
	if (!windows) return path;
	if (tests && path.startsWith(tests)) return path.slice(tests.length) || "/";
	let p = path
		.replaceAll("\\", "/")
		.replace(/^\/\/[?.]\/(?:UNC\/(?=[^/])|(?=[A-Za-z]:))/i, (m) => (/unc/i.test(m) ? "//" : ""));
	p = p.replace(/^\/(?:cygdrive|mnt)(?=\/[A-Za-z](?:\/|$))/, "");
	const drive = /^(?:([A-Za-z]):|\/([A-Za-z]))(?=\/|$)/.exec(p);
	if (drive) return `/${(drive[1] ?? drive[2]).toLowerCase()}${p.slice(drive[0].length).replace(/\/$/, "")}`;
	const share = /^\/\/([^/]+)(?=\/[^/])/.exec(p);
	return share ? `/unc/${share[1].toLowerCase()}${p.slice(share[0].length)}` : p;
}

/** The path to open, or undefined for a share that must not be touched. */
export function toDisk(path: string): string | undefined {
	if (!windows) return path;
	const server = shareServer(path);
	if (server !== undefined && !isOpen(server)) return undefined;
	if (tests) return /^\/(?:[a-z]|unc)(?:\/|$)/.test(path) ? tests + path : path;
	if (server !== undefined) return `//${path.slice("/unc/".length)}`;
	const drive = /^\/([a-z])(?=\/|$)/.exec(path);
	if (drive) return `${drive[1].toUpperCase()}:${path.slice(2) || "/"}`;
	// Git Bash keeps `/tmp` in the person's own temporary folder.
	if (/^\/tmp(?=\/|$)/.test(path)) return tmpdir() + path.slice(4);
	return path;
}

/** `C:/x`: a disk on Windows, a server called `C` elsewhere. `c:` and `c:x` name a server everywhere. */
export const onDrive = (path: string): boolean => windows && /^[a-z]:[\\/]/i.test(path);

/** The server of a share, for a path in the checks' form. */
export function shareServer(path: string): string | undefined {
	return windows ? /^\/unc\/([^/]+)(?=\/|$)/.exec(path)?.[1] : undefined;
}

/** `\\wsl$\Ubuntu` and `\\localhost\c$` are on this machine. */
export const isThisMachine = (server: string): boolean =>
	/^(?:wsl\$|wsl\.localhost|localhost|127\.0\.0\.1)$/.test(server);

const isOpen = (server: string): boolean => isThisMachine(server) || trusted(server);

/** A share a command names whose server is not trusted yet, to ask about like any other site. */
export function namedShare(text: string): string | undefined {
	if (!windows || !/^(?:\/\/|\\\\)[^/\\]/.test(text) || /\s\S*[/\\]{2}/.test(text)) return undefined;
	const server = shareServer(fromDisk(text));
	return server !== undefined && /^[a-z0-9][a-z0-9._-]*$/.test(server) && !isThisMachine(server)
		? server
		: undefined;
}
