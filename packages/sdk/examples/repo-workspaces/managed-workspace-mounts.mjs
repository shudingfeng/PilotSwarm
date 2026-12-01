import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MARKER = ".pilotswarm-export";
const LAYOUT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const roots = { a: "/ws/a", home: "/ws/home", shared: "/ws/shared", private: "/var/lib/repo-service" };

function assertMode(target, stat, type, uid, mode) {
    if (!stat || !stat[type]() || stat.uid !== uid || stat.gid !== uid || (stat.mode & 0o7777) !== mode) {
        throw new Error(`Unexpected type, owner or mode: ${target}`);
    }
}

export function verifyManagedMounts(names, layout, {
    platform = process.platform,
    fsOps = fs,
    mountInfo,
    requireWritable = false,
} = {}) {
    if (platform !== "linux") throw new Error("Managed workspace mounts require Linux.");
    if (!LAYOUT_ID.test(layout ?? "")) throw new Error("Missing or invalid PS_WORKSPACE_NFS_LAYOUT_ID.");
    const mounts = (mountInfo ?? fsOps.readFileSync("/proc/self/mountinfo", "utf8"))
        .trim().split("\n").map((line) => line.split(" "));
    const devices = new Set();
    // Validate mountinfo before touching any path; never accept an image
    // directory, a subPath of an export or a read-only/soft NFS superblock.
    for (const name of names) {
        const target = roots[name];
        const matches = mounts.filter((fields) => fields[4] === target);
        const entry = matches[0];
        const separator = entry?.indexOf("-", 6) ?? -1;
        const options = entry?.[separator + 3]?.split(",") ?? [];
        if (matches.length !== 1 || separator < 0 || !["nfs4", "nfs"].includes(entry[separator + 1])
            || entry[3] !== "/" || !options.includes("rw") || !options.includes("hard") || options.includes("nocto")
            || !options.some((value) => /^vers=4\.[12]$/.test(value)) || devices.has(entry[2])
            || (requireWritable && !entry[5].split(",").includes("rw"))) {
            throw new Error(`Expected a distinct hard NFSv4.1/4.2 mount at ${target}.`);
        }
        devices.add(entry[2]);
    }
    for (const name of names) {
        const target = roots[name];
        assertMode(target, fsOps.lstatSync(target), "isDirectory", 0, name === "private" ? 0o700 : name === "shared" ? 0o1777 : 0o755);
        const marker = path.posix.join(target, MARKER);
        const fd = fsOps.openSync(marker, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            const stat = fsOps.fstatSync(fd);
            assertMode(marker, stat, "isFile", 0, name === "private" ? 0o600 : 0o644);
            const expected = `${layout}:${name}\n`;
            if (stat.size !== expected.length || fsOps.readFileSync(fd, "utf8") !== expected) {
                throw new Error(`Wrong managed workspace layout marker at ${target}.`);
            }
        } finally {
            fsOps.closeSync(fd);
        }
        const dir = name === "a" ? "sessions" : name === "home" ? "users" : null;
        if (dir) {
            const child = path.posix.join(target, dir);
            assertMode(child, fsOps.lstatSync(child), "isDirectory", 1000, 0o755);
        }
        if (name === "private") {
            for (const [file, type, mode] of [["state.json", "isFile", 0o600], ["remotes", "isDirectory", 0o700]]) {
                const child = path.posix.join(target, file);
                const stat = fsOps.lstatSync(child, { throwIfNoEntry: false });
                if (stat || file === "remotes") assertMode(child, stat, type, 0, mode);
            }
        }
        if (name === "a") {
            for (const legacy of ["remotes", ".repo-service", "state.json", ".nfsdcld"]) {
                const exposed = path.posix.join(target, legacy);
                if (fsOps.lstatSync(exposed, { throwIfNoEntry: false })) {
                    throw new Error(`Service-private data is present on a worker mount: ${exposed}.`);
                }
            }
            const mirrors = `${target}/repos`;
            assertMode(mirrors, fsOps.lstatSync(mirrors), "isDirectory", 0, 0o755);
        }
    }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    try {
        verifyManagedMounts(["a", "home", "shared"], process.env.PS_WORKSPACE_NFS_LAYOUT_ID);
    } catch (error) {
        console.error(`[managed-workspaces] ${error.message}`);
        process.exitCode = 1;
    }
}
