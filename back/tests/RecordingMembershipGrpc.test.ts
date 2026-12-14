import { credentials, Server, ServerCredentials } from "@grpc/grpc-js";
import { FilterType, SpaceUser } from "@workadventure/messages";
import { mock } from "vitest-mock-extended";
import { SpaceManagerClient, SpaceManagerService } from "@workadventure/messages/src/ts-proto-generated/services";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpaceConnection } from "../../play/src/pusher/models/SpaceConnection";
import { SpaceToBackForwarder } from "../../play/src/pusher/models/SpaceToBackForwarder";
import { SpaceToFrontDispatcher } from "../../play/src/pusher/models/SpaceToFrontDispatcher";
import { EventProcessor } from "../../play/src/pusher/models/EventProcessor";
import type { Space } from "../../play/src/pusher/models/Space";
import type { SpacesWatcher } from "../src/Model/SpacesWatcher";
import { Space as BackSpace } from "../src/Model/Space";
import type { EventProcessor as BackEvents } from "../src/Model/EventProcessor";
import { Query } from "../../play/src/pusher/models/SpaceQuery";

vi.mock("../../play/src/pusher/enums/EnvironmentVariable", () => import("../../play/tests/pusher/mocks/pusherEnvironmentVariableMock"));

const handlers = vi.hoisted(() => ({
    handleJoinSpaceMessage: vi.fn(), handleUnwatchAllSpaces: vi.fn(), handleSpaceQueryMessage: vi.fn(),
}));
vi.mock("../src/Services/SocketManager", () => ({ socketManager: handlers }));
import { spaceManager } from "../src/SpaceManager";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
describe("membership barrier over gRPC", () => {
    it("orders authenticated joins and departures in a real back Space over gRPC", async () => {
        vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
        const server = new Server();
        server.addService(SpaceManagerService, spaceManager);
        const port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(), (error, value) => error ? reject(error) : resolve(value)));
        const client = new SpaceManagerClient(`127.0.0.1:${port}`, credentials.createInsecure());
        const actualSpace = new BackSpace("room", FilterType.ALL_USERS, mock<BackEvents>(), [], "test");
        let joined!: (watcher: SpacesWatcher) => void;
        const join = new Promise<SpacesWatcher>((resolve) => { joined = resolve; });
        handlers.handleJoinSpaceMessage.mockImplementationOnce((watcher: SpacesWatcher) => {
            watcher.watchSpace("room"); actualSpace.addWatcher(watcher); joined(watcher);
        });
        handlers.handleUnwatchAllSpaces.mockImplementation((watcher: SpacesWatcher) => { actualSpace.removeWatcher(watcher); });
        handlers.handleSpaceQueryMessage.mockImplementation(async (watcher: SpacesWatcher, query) => {
            const answer = await actualSpace.handleQuery(watcher, query);
            watcher.write({ message: { $case: "spaceAnswerMessage", spaceAnswerMessage: { id: query.id, answer: answer.answer, spaceName: "room" } } });
            return answer.answer?.$case !== "error";
        });
        const repository = { getIndex: () => 0, getSpaceClient: async () => client };
        const connection = new SpaceConnection(repository as never);
        const events = new EventProcessor();
        const space = { name: "room", world: "test", filterType: FilterType.ALL_USERS,
            getPropertiesToSync: () => [], cleanup: () => undefined } as unknown as Space;
        const dispatcher = new SpaceToFrontDispatcher(space, events, () => true);
        Object.assign(space, { forwarder: new SpaceToBackForwarder(space, events, undefined, () => true), query: new Query(space),
            dispatcher: { handleMessage: (message: { message?: { $case: string } }) => {
                if (message.message?.$case === "spaceAnswerMessage" || message.message?.$case === "recordingEvidenceBarrier") dispatcher.handleMessage(message as never);
            } } });
        let stream: { end(): void } | undefined;
        try {
            const connected = await connection.getSpaceStreamToBackPromise(space);
            space.spaceStreamToBackPromise = Promise.resolve(connected);
            stream = connected;
            const watcher = await join;
            await space.query.send({ $case: "addSpaceUserQuery", addSpaceUserQuery: { spaceName: "room", filterType: FilterType.ALL_USERS,
                user: SpaceUser.fromPartial({ spaceUserId: "one", uuid: "uuid-one", isLogged: true }),
                authenticatedSubject: "user:one", authenticatedEmail: "one@example.test" } });
            expect(actualSpace.getAuthenticatedSubject("one")).toBe("user:one");
            const afterJoin = await watcher.requestShadowBarrier("room", 2000);
            await space.query.send({ $case: "removeSpaceUserQuery", removeSpaceUserQuery: { spaceName: "room", spaceUserId: "one" } });
            const afterLeave = await watcher.requestShadowBarrier("room", 2000);
            expect(afterLeave.generation).toBe(afterJoin.generation);
            expect(afterLeave.next).toBe(afterJoin.next + 2); // departure and barrier
            expect(actualSpace.getAuthenticatedSubject("one")).toBeUndefined();
        } finally {
            stream?.end(); client.close(); server.forceShutdown();
        }
    });
    it("round-trips a real stream and invalidates the old generation on reconnect", async () => {
        vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
        const server = new Server();
        server.addService(SpaceManagerService, spaceManager);
        const port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(), (error, value) => error ? reject(error) : resolve(value)));
        const clients: InstanceType<typeof SpaceManagerClient>[] = [];
        const streams: { end(): void }[] = [];
        const generations: string[] = [];
        try {
            for (let i = 0; i < 2; i++) {
                let joined!: (watcher: SpacesWatcher) => void;
                const join = new Promise<SpacesWatcher>((resolve) => { joined = resolve; });
                handlers.handleJoinSpaceMessage.mockImplementationOnce((watcher: SpacesWatcher) => { watcher.watchSpace("room"); joined(watcher); });
                const client = new SpaceManagerClient(`127.0.0.1:${port}`, credentials.createInsecure());
                clients.push(client);
                const repository = { getIndex: () => 0, getSpaceClient: async () => client };
                const connection = new SpaceConnection(repository as never);
                const events = new EventProcessor();
                const space = { name: "room", world: "test", filterType: FilterType.ALL_USERS,
                    getPropertiesToSync: () => [], cleanup: () => undefined } as unknown as Space;
                Object.assign(space, {
                    forwarder: new SpaceToBackForwarder(space, events, undefined, () => true),
                    dispatcher: new SpaceToFrontDispatcher(space, events, () => true),
                });
                const stream = await connection.getSpaceStreamToBackPromise(space);
                space.spaceStreamToBackPromise = Promise.resolve(stream);
                streams.push(stream);
                const watcher = await join;
                const first = await watcher.requestShadowBarrier("room", 2000);
                expect(first.next).toBe(2); // join and barrier, in producer order
                generations.push(first.generation);
                stream.end();
                await new Promise((resolve) => setTimeout(resolve, 30));
                expect(watcher.membershipShadow.snapshot("room")).toBeUndefined();
            }
            expect(generations[0]).not.toBe(generations[1]);
        } finally {
            for (const stream of streams) stream.end();
            for (const client of clients) client.close();
            server.forceShutdown();
        }
    });
});
