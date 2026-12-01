import test from "node:test";
import assert from "node:assert/strict";
import { NodeSdkTransport } from "../src/node-sdk-transport.js";

function makeTransport({ currentUser } = {}) {
    const transport = new NodeSdkTransport({
        store: "sqlite::memory:",
        mode: "local",
        ...(currentUser ? { currentUser } : {}),
    });
    const calls = [];
    transport.mgmt = {
        getMyDispatcherDelegation: async (principal) => {
            calls.push(["get", principal]);
            return { enabled: true };
        },
        setMyDispatcherDelegation: async (enabled, principal) => {
            calls.push(["set", enabled, principal]);
            return { enabled };
        },
    };
    return { transport, calls };
}

function withDispatcherEnv(value, run) {
    const previous = process.env.DISPATCHER_SP_OBJECT_ID;
    if (value === undefined) delete process.env.DISPATCHER_SP_OBJECT_ID;
    else process.env.DISPATCHER_SP_OBJECT_ID = value;
    return Promise.resolve(run()).finally(() => {
        if (previous === undefined) delete process.env.DISPATCHER_SP_OBJECT_ID;
        else process.env.DISPATCHER_SP_OBJECT_ID = previous;
    });
}

test("without a principal the opt-in is the transport's current user's; the portal's is the principal it passes", async () => {
    await withDispatcherEnv(undefined, async () => {
        const { transport, calls } = makeTransport({ currentUser: { provider: "dev", subject: "alice" } });
        assert.deepEqual(await transport.setMyDispatcherDelegation({ enabled: false }), { enabled: false, dispatcherConfigured: false });
        assert.deepEqual(await transport.getMyDispatcherDelegation(), { enabled: true, dispatcherConfigured: false });
        await transport.setMyDispatcherDelegation({ enabled: true, principal: { provider: "entra", subject: "u-1", email: "u@example.test" } });
        assert.deepEqual(calls.map(([kind, ...args]) => [kind, ...args.map((arg) => (typeof arg === "object" ? `${arg.provider}/${arg.subject}` : arg))]), [
            ["set", false, "dev/alice"],
            ["get", "dev/alice"],
            ["set", true, "entra/u-1"],
        ]);
    });
});

test("dispatcherConfigured follows this host's DISPATCHER_SP_OBJECT_ID", async () => {
    await withDispatcherEnv("0b5e0c8a-1d2e-4f30-9a41-5c6d7e8f9a0b", async () => {
        const { transport } = makeTransport();
        assert.equal((await transport.getMyDispatcherDelegation()).dispatcherConfigured, true);
    });
    await withDispatcherEnv("   ", async () => {
        const { transport } = makeTransport();
        assert.equal((await transport.getMyDispatcherDelegation()).dispatcherConfigured, false);
    });
});

test("the portal's trusted creation fields reach the client, and the delegation record is read through the management client", async () => {
    const { transport } = makeTransport();
    const created = [];
    const handle = (sessionId) => ({ sessionId });
    transport.client = {
        createSession: async (options) => { created.push(["createSession", options]); return handle("s-1"); },
        createSessionForAgent: async (agentName, options) => { created.push(["createSessionForAgent", options]); return handle("s-2"); },
    };
    transport._authorizePackageAgentCreate = async (agentName) => agentName;
    const reads = [];
    transport.mgmt.getSession = async () => null;
    transport.mgmt.getSessionDelegation = async (sessionId) => { reads.push(sessionId); return { rootSessionId: "s-1", dispatcher: { provider: "entra", subject: "d" } }; };
    const trusted = { ownerTag: "owner.u-1", delegatedCreation: { dispatcher: { provider: "entra", subject: "d" } } };
    await transport.createSession({ owner: { provider: "entra", subject: "u-1" }, visibility: "private", ...trusted });
    await transport.createSessionForAgent("builder", { owner: { provider: "entra", subject: "u-1" }, visibility: "private", ...trusted });
    await transport.createSession({ owner: { provider: "entra", subject: "u-2" } });
    assert.deepEqual(created.map(([, options]) => [options.ownerTag, options.delegatedCreation?.dispatcher.subject]), [
        ["owner.u-1", "d"],
        ["owner.u-1", "d"],
        [undefined, undefined],
    ]);
    assert.ok(!("ownerTag" in created[2][1]) && !("delegatedCreation" in created[2][1]));
    assert.equal((await transport.getSessionDelegation("s-1")).dispatcher.subject, "d");
    assert.deepEqual(reads, ["s-1"]);
});
