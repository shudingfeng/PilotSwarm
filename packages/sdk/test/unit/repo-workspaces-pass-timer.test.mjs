/**
 * The reference repo service's background passes
 * (examples/repo-workspaces/repo-service.mjs): the mirror refresh and the idle
 * pass run on a timer, and a pass slower than its interval is not run twice at
 * once. Mock timers, no git.
 *
 *   P1  a tick while the last pass still runs is skipped; the first tick after
 *       it ends runs the next pass
 *   P2  a failed pass goes to the error callback once and the timer keeps going
 */
import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { startPassTimer } from "../../examples/repo-workspaces/repo-service.mjs";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("repo service background passes", () => {
    beforeEach(() => mock.timers.enable({ apis: ["setInterval"] }));
    afterEach(() => mock.timers.reset());

    it("P1 skips a tick while the last pass still runs", async () => {
        let passes = 0;
        let finish = null;
        const timer = startPassTimer(100, () => {
            passes += 1;
            return new Promise((resolve) => { finish = resolve; });
        }, (error) => assert.fail(error));
        try {
            mock.timers.tick(100);
            await settle();
            assert.equal(passes, 1);

            for (let tick = 0; tick < 3; tick += 1) {
                mock.timers.tick(100);
                await settle();
            }
            assert.equal(passes, 1, "no second pass while the first runs");

            finish();
            await settle();
            mock.timers.tick(100);
            await settle();
            assert.equal(passes, 2, "the first tick after the pass ended runs the next one");
        } finally {
            clearInterval(timer);
        }
    });

    it("P2 reports a failed pass once and keeps the timer going", async () => {
        const errors = [];
        let passes = 0;
        const timer = startPassTimer(100, async () => {
            passes += 1;
            if (passes === 1) throw new Error("fetch failed");
        }, (error) => errors.push(error.message));
        try {
            mock.timers.tick(100);
            await settle();
            assert.deepEqual(errors, ["fetch failed"]);

            mock.timers.tick(100);
            await settle();
            assert.equal(passes, 2);
            assert.deepEqual(errors, ["fetch failed"]);
        } finally {
            clearInterval(timer);
        }
    });
});
