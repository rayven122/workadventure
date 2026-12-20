import { describe, expect, it } from "vitest";
import { RecordingShadowInterval } from "../src/Model/RecordingShadowInterval";

const g1 = "000000000000000000000001-f8c2903478a";
const g2 = "000000000000000000000002-a438179d97b";
const startOf = () =>
    new RecordingShadowInterval<string>(
        new Map([
            ["p1", { generation: g1, next: 4 }],
            ["p2", { generation: g2, next: 2 }],
        ]),
        7,
    );
const unproven = "membership_shadow_interval_unproven";

describe("RecordingShadowInterval (OPS-547)", () => {
    it("proves producers that answered after the stop or ended with an in-order leave", () => {
        const interval = startOf();
        interval.depart("p2", { generation: g2, next: 4 });
        interval.stopped(7);
        expect(interval.pending()).toEqual(["p1"]);
        expect(() => interval.prove(new Map([["p1", { generation: g1, next: 5 }]]))).not.toThrow();
    });
    it("proves a space whose producers all left before the end boundary", () => {
        const interval = startOf();
        interval.stopped(7);
        interval.depart("p1", { generation: g1, next: 6 });
        interval.depart("p2", { generation: g2, next: 3 });
        expect(interval.pending()).toEqual([]);
        expect(() => interval.prove(new Map())).not.toThrow();
    });
    it("requires a confirmed stop", () => {
        const interval = startOf();
        interval.depart("p1", { generation: g1, next: 5 });
        interval.depart("p2", { generation: g2, next: 3 });
        expect(() => interval.prove(new Map())).toThrow(unproven);
    });
    it("stays unproven when a producer was added before the stop was confirmed", () => {
        const interval = startOf();
        interval.depart("p1", { generation: g1, next: 5 });
        interval.depart("p2", { generation: g2, next: 3 });
        interval.stopped(8);
        expect(() => interval.prove(new Map())).toThrow(unproven);
    });
    it("ignores producers added after the confirmed stop", () => {
        const interval = startOf();
        interval.stopped(7);
        interval.stopped(9); // only the first call counts
        interval.depart("p1", { generation: g1, next: 5 });
        interval.depart("p2", { generation: g2, next: 3 });
        interval.depart("later", undefined);
        expect(() => interval.prove(new Map())).not.toThrow();
    });
    it("stays unproven for a departure without an in-order leave, a different generation or no new message", () => {
        for (const final of [undefined, { generation: g2, next: 9 }, { generation: g1, next: 4 }]) {
            const interval = startOf();
            interval.depart("p1", final);
            interval.stopped(7);
            // even a later valid barrier answer cannot repair it
            expect(() =>
                interval.prove(
                    new Map([
                        ["p1", { generation: g1, next: 9 }],
                        ["p2", { generation: g2, next: 3 }],
                    ]),
                ),
            ).toThrow(unproven);
        }
    });
    it("stays unproven when a live producer did not answer, answered another generation or nothing new", () => {
        for (const answer of [undefined, { generation: g2, next: 9 }, { generation: g1, next: 4 }]) {
            const interval = startOf();
            interval.depart("p2", { generation: g2, next: 3 });
            interval.stopped(7);
            const answers = new Map<string, { generation: string; next: number }>();
            if (answer) answers.set("p1", answer);
            expect(() => interval.prove(answers)).toThrow(unproven);
        }
    });
    it("keeps the first ending of a producer", () => {
        const interval = startOf();
        interval.depart("p1", { generation: g1, next: 5 });
        interval.depart("p1", undefined); // a later re-entry and disconnect is not this generation
        interval.depart("p2", { generation: g2, next: 3 });
        interval.stopped(7);
        expect(() => interval.prove(new Map())).not.toThrow();
    });
});
