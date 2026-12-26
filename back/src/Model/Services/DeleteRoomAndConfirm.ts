import { TwirpError, type RoomServiceClient } from "livekit-server-sdk";

/**
 * True only when LiveKit no longer lists the room after the deletion request. OPS-791: a room
 * that already closed by itself (everyone left) answers not_found; the listing still decides.
 * Any other failure propagates.
 */
export async function deleteRoomAndConfirm(
    rooms: Pick<RoomServiceClient, "deleteRoom" | "listRooms">,
    name: string,
): Promise<boolean> {
    try {
        await rooms.deleteRoom(name);
    } catch (error) {
        if (!(error instanceof TwirpError) || error.code !== "not_found") throw error;
    }
    const remaining = await rooms.listRooms([name]);
    return !remaining.some((room) => room.name === name);
}
