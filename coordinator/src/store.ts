import { createClient } from "redis";
import type { Room } from "./coordinator";

// Where the state of every running call is kept, so that it outlives the
// coordinator process. One Redis string per room, holding the room as JSON,
// plus one Redis set with the names of all rooms.
//
//   undrop:room:<name>   {"name":"demo","primary":"media-1","warm":true,"standby":"media-2","peers":["..."]}
//   undrop:rooms         the set of room names
//
// The coordinator is the only writer.
export interface Store {
  loadRooms(): Promise<Room[]>;
  save(room: Room): Promise<void>;
  remove(roomName: string): Promise<void>;
}

const ROOM_INDEX = "undrop:rooms";
const roomKey = (name: string) => `undrop:room:${name}`;

// A Redis that does not answer must not hold up the coordinator. After this
// long a command counts as failed.
const COMMAND_TIMEOUT_MS = 1000;

export class RedisStore implements Store {
  private readonly client;

  constructor(url: string) {
    this.client = createClient({
      url,
      // While Redis is unreachable, commands fail at once instead of piling
      // up and running much later, when their moment has passed.
      disableOfflineQueue: true,
      socket: { reconnectStrategy: () => 500 },
    });
    this.client.on("error", (error: Error) => console.error(`redis: ${error.message}`));
  }

  // Resolves once Redis is reachable. Keeps trying until then.
  async connect(): Promise<void> {
    await this.client.connect();
  }

  async loadRooms(): Promise<Room[]> {
    const names = await this.within(this.client.sMembers(ROOM_INDEX));
    if (names.length === 0) return [];

    const values = await this.within(this.client.mGet(names.map(roomKey)));
    const rooms: Room[] = [];
    for (const value of values) {
      if (typeof value === "string") rooms.push(JSON.parse(value) as Room);
    }
    return rooms;
  }

  // MULTI makes Redis apply both commands together or not at all.
  async save(room: Room): Promise<void> {
    await this.within(
      this.client.multi().set(roomKey(room.name), JSON.stringify(room)).sAdd(ROOM_INDEX, room.name).exec(),
    );
  }

  async remove(roomName: string): Promise<void> {
    await this.within(this.client.multi().del(roomKey(roomName)).sRem(ROOM_INDEX, roomName).exec());
  }

  private within<T>(command: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Redis did not answer in time")), COMMAND_TIMEOUT_MS);
      command.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
}
