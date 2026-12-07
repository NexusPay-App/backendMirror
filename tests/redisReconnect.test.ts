const mockClients: any[] = [];
let mockConnectFailure = false;

jest.mock("ioredis", () => {
  class FakeRedis {
    status = "wait";
    connectCalls = 0;
    writes: any[][] = [];
    failConnect = mockConnectFailure;
    options: any;
    handlers: Record<string, Function[]> = {};

    constructor(_url?: string, options?: any) {
      this.options = options;
      mockClients.push(this);
    }
    on(event: string, handler: Function) {
      (this.handlers[event] ||= []).push(handler);
      return this;
    }
    once(event: string, handler: Function) {
      const wrapper = (...args: any[]) => {
        this.off(event, wrapper);
        handler(...args);
      };
      return this.on(event, wrapper);
    }
    off(event: string, handler: Function) {
      this.handlers[event] = (this.handlers[event] || []).filter((h) => h !== handler);
      return this;
    }
    removeListener(event: string, handler: Function) {
      return this.off(event, handler);
    }
    removeAllListeners(event?: string) {
      if (event) this.handlers[event] = [];
      else this.handlers = {};
      return this;
    }
    emit(event: string, ...args: any[]) {
      for (const handler of [...(this.handlers[event] || [])]) handler(...args);
      return true;
    }
    connect() {
      this.connectCalls += 1;
      if (this.failConnect) {
        this.status = "end";
        this.emit("end");
        return Promise.reject(new Error("ECONNREFUSED"));
      }
      this.status = "ready";
      this.emit("connect");
      this.emit("ready");
      return Promise.resolve(this);
    }
    disconnect() {
      this.status = "end";
      return this;
    }
    quit() {
      this.status = "end";
      return Promise.resolve("OK");
    }
    setex(...args: any[]) {
      return this.run("setex", args, "OK");
    }
    set(...args: any[]) {
      return this.run("set", args, "OK");
    }
    get(...args: any[]) {
      return this.run("get", args, null);
    }
    del(...args: any[]) {
      return this.run("del", args, 1);
    }
    rpush(...args: any[]) {
      return this.run("rpush", args, 1);
    }
    run(command: string, args: any[], result: any) {
      if (this.status !== "ready") return Promise.reject(new Error("Connection is closed."));
      this.writes.push([command, ...args]);
      return Promise.resolve(result);
    }
  }
  return { __esModule: true, default: FakeRedis, Redis: FakeRedis };
});

import { redis } from "../src/config/redis";
import { initRedisClient, readCache, writeCache, writeRequired } from "../src/services/redis";
import { storeOtp } from "../src/services/otpService";

const activeClient = () => mockClients[mockClients.length - 1];

beforeEach(() => {
  mockConnectFailure = false;
  const current = activeClient();
  current.failConnect = false;
  current.status = "ready";
});

test("reconnects a closed shared client instead of throwing Connection is closed", async () => {
  const client = activeClient();
  client.status = "close";
  client.connectCalls = 0;

  await expect(redis.setex("balance:user", 60, '{"ok":true}')).resolves.toBe("OK");

  expect(client.connectCalls).toBe(1);
  expect(client.writes).toContainEqual(["setex", "balance:user", 60, '{"ok":true}']);
});

test("replaces a permanently ended client and writes through the new socket", async () => {
  const ended = activeClient();
  ended.status = "end";

  await expect(redis.setex("balance:ended", 60, "ok")).resolves.toBe("OK");

  const replacement = activeClient();
  expect(replacement).not.toBe(ended);
  expect(replacement.writes).toContainEqual(["setex", "balance:ended", 60, "ok"]);
});

test("optional cache writes stay non-fatal when reconnect fails", async () => {
  mockConnectFailure = true;
  activeClient().status = "end";

  await expect(writeCache("rates:v2:USDC:KES", 60, "{}")).resolves.toBe(false);
  await expect(readCache("rates:v2:USDC:KES")).resolves.toBeNull();
});

test("required writes surface the failure instead of failing open", async () => {
  mockConnectFailure = true;
  activeClient().status = "end";

  await expect(writeRequired("otp:+254700000000", "123456", 300)).rejects.toThrow(/Redis/);
  await expect(storeOtp("+254700000000", "123456")).rejects.toThrow(/Redis/);
});

test("initRedisClient returns a ready shared client on the happy path", async () => {
  const client = await initRedisClient();

  expect(client.status).toBe("ready");
  expect(client).toBe(redis);
});

test("initRedisClient never returns a client whose status is end", async () => {
  mockConnectFailure = true;
  for (const client of mockClients) {
    client.failConnect = true;
    client.status = "end";
  }

  await expect(initRedisClient()).rejects.toThrow();
});
