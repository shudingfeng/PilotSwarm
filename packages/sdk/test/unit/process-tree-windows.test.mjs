import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { defaultProcessHost, killProcessTree, processStartTimeMs, taskProcessAlive } from "../../dist/process-tree.js";

const ROOT = process.pid + 100_000;
const CHILD = ROOT + 1;
const GRANDCHILD = ROOT + 2;
const STARTED = 1_700_000_000_000;
const snapshot = () => [
    { ProcessId: ROOT, ParentProcessId: 1, CreationDate: STARTED },
    { ProcessId: CHILD, ParentProcessId: ROOT, CreationDate: STARTED + 10 },
    { ProcessId: GRANDCHILD, ParentProcessId: CHILD, CreationDate: STARTED + 20 },
    { ProcessId: process.pid, ParentProcessId: 0, CreationDate: STARTED - 60_000 },
];
/** A WMI CreationDate, in UTC. */
const wmiTime = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, "").replace(/Z$/, "000+000");
/** What the WMI queries print: one "pid parent-pid creation-date" line per process. */
const printed = (rows) => rows.map(row => `${row.ProcessId} ${row.ParentProcessId} ${wmiTime(row.CreationDate)}\r\n`).join("");

function withWindows(exec, run, kill = () => true) {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    const originalExec = childProcess.execFileSync;
    const originalKill = process.kill;
    const calls = [];
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    childProcess.execFileSync = (command, args, options) => {
        calls.push({ command, args, options });
        return exec(command, args, options);
    };
    process.kill = kill;
    syncBuiltinESMExports();
    try {
        return run(calls);
    } finally {
        Object.defineProperty(process, "platform", platform);
        childProcess.execFileSync = originalExec;
        process.kill = originalKill;
        syncBuiltinESMExports();
    }
}

test("Windows creation time comes from a bounded, hidden WMI query", () => {
    withWindows(() => `${ROOT} 1 ${wmiTime(1_700_000_000_123)}\r\n`, calls => {
        assert.equal(processStartTimeMs(ROOT), 1_700_000_000_123);
        assert.equal(calls.length, 1);
        assert.match(calls[0].command, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
        assert.ok(calls[0].args.includes("-NoProfile"));
        assert.ok(calls[0].args.includes("-NonInteractive"));
        assert.match(calls[0].args.at(-1), /\[wmisearcher\]/);
        assert.match(calls[0].args.at(-1), new RegExp(`ProcessId = ${ROOT}`));
        assert.equal(calls[0].options.windowsHide, true);
        assert.equal(calls[0].options.timeout, 5_000);
    });
});

test("invalid PIDs never reach PowerShell", () => {
    withWindows(() => { throw new Error("must not execute"); }, calls => {
        for (const pid of [0, -1, 1.5, NaN, Infinity, "123; exit"]) {
            assert.equal(processStartTimeMs(pid), undefined);
        }
        assert.equal(calls.length, 0);
    });
});

test("missing, malformed and failed Windows creation-time queries stay unknown", () => {
    for (const output of [
        "", "not a timestamp", `${ROOT} 1`, `${ROOT} 1 0`, `${ROOT} 1 -1`, `${ROOT} 1 null`, `${ROOT} 1 Infinity`,
        `${ROOT} 1 1700000000123`, `${ROOT} 1 20231114221320+000`,
        `${ROOT + 5} 1 ${wmiTime(STARTED)}`, `${ROOT} 1 ${wmiTime(STARTED)}\r\n${ROOT} 1 ${wmiTime(STARTED)}`,
    ]) {
        withWindows(() => output, () => assert.equal(processStartTimeMs(ROOT), undefined, JSON.stringify(output)));
    }
    withWindows(() => { throw new Error("WMI unavailable"); }, () => {
        assert.equal(processStartTimeMs(ROOT), undefined);
    });
});

test("Windows creation time rejects a reused task PID", () => {
    withWindows(() => `${ROOT} 1 ${wmiTime(STARTED)}`, () => {
        assert.equal(taskProcessAlive(ROOT, STARTED), true);
        assert.equal(taskProcessAlive(ROOT, STARTED - 60_000), false);
    });
});

test("Windows tree cleanup uses taskkill only for the validated root PID", () => {
    withWindows(command => {
        if (command.endsWith("taskkill.exe")) return "";
        return printed(snapshot());
    }, calls => {
        assert.equal(killProcessTree(ROOT), true);
        const taskkill = calls.find(call => call.command.endsWith("taskkill.exe"));
        assert.ok(taskkill);
        assert.deepEqual(taskkill.args, ["/F", "/T", "/PID", String(ROOT)]);
        assert.equal(taskkill.options.windowsHide, true);
        assert.deepEqual(calls.map(call => call.options.timeout), [5_000, 5_000], "the snapshot and taskkill");
    });
});

test("a tree whose root is no longer the process bound is not touched", () => {
    withWindows(() => printed(snapshot()), calls => {
        assert.equal(killProcessTree(ROOT, { identity: { pid: ROOT, start: STARTED + 1 } }), false);
        assert.equal(calls.some(call => call.command.endsWith("taskkill.exe")), false);
    });
});

test("a caller may give the Windows commands longer than the default 5 s", () => {
    withWindows(command => command.endsWith("taskkill.exe") ? "" : printed(snapshot()), calls => {
        assert.equal(killProcessTree(ROOT, { timeoutMs: 60_000 }), true);
        assert.deepEqual(calls.map(call => call.options.timeout), [60_000, 60_000]);
    });
    withWindows(() => `${ROOT} 1 ${wmiTime(STARTED)}`, calls => {
        assert.equal(taskProcessAlive(ROOT, STARTED, defaultProcessHost({ timeoutMs: 60_000 })), true);
        assert.deepEqual(calls.map(call => call.options.timeout), [60_000]);
    });
});

test("invalid roots and this process are never killed", () => {
    withWindows(() => { throw new Error("must not execute"); }, calls => {
        for (const pid of [0, 1, -1, 1.5, NaN, Infinity, "123", process.pid]) {
            assert.equal(killProcessTree(pid), false);
        }
        assert.equal(calls.length, 0);
    });
});

test("Windows taskkill cannot terminate an ancestor of this process", () => {
    const rows = snapshot().map(row => row.ProcessId === process.pid
        ? { ...row, ParentProcessId: GRANDCHILD } : row);
    withWindows(() => printed(rows), calls => {
        assert.equal(killProcessTree(ROOT), false);
        assert.equal(calls.some(call => call.command.endsWith("taskkill.exe")), false);
    });
});

test("unknown or incomplete Windows process snapshots fail closed", () => {
    for (const output of [
        "", "not a snapshot", "null", `${printed(snapshot())}1 2 3 4\r\n`, `${printed(snapshot())}-1 4\r\n`, `${printed(snapshot())}1.5 2\r\n`,
        printed(snapshot().slice(0, 3)),
        printed(snapshot().filter(row => row.ProcessId !== ROOT)),
    ]) {
        withWindows(() => output, calls => {
            assert.equal(killProcessTree(ROOT), false);
            assert.equal(calls.some(call => call.command.endsWith("taskkill.exe")), false);
        });
    }
    withWindows(() => { throw new Error("WMI unavailable"); }, () => {
        assert.equal(killProcessTree(ROOT), false);
    });
});

test("if a root exits during taskkill, only its snapshotted descendants are killed", () => {
    const killed = [];
    // Each listed process is read again (WHERE ProcessId = <pid>) right before its signal; the root is gone by then.
    const alive = snapshot().filter(row => row.ProcessId !== ROOT);
    withWindows((command, args) => {
        if (command.endsWith("taskkill.exe")) throw new Error("root already gone");
        const one = /WHERE ProcessId = (\d+)/.exec(args.at(-1));
        return printed(one ? alive.filter(row => row.ProcessId === Number(one[1])) : snapshot());
    }, calls => {
        assert.equal(killProcessTree(ROOT), true);
        assert.deepEqual(killed, [CHILD, GRANDCHILD]);
        const reads = calls.map(call => /WHERE ProcessId = (\d+)/.exec(call.args.at(-1) ?? "")?.[1]).filter(Boolean).map(Number);
        assert.deepEqual(reads, [ROOT, CHILD, GRANDCHILD]);
    }, (pid, signal) => {
        if (signal === 0) return true;
        if (pid === ROOT) throw new Error("root already gone");
        killed.push(pid);
        return true;
    });
});
