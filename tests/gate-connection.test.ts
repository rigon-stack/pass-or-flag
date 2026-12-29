// src/gate-connection.ts through src/gate.ts: the race between the gate's addresses, connections used again, and that
// a request is never sent twice. Every "address" is a port on this machine, and the certificates are made here.
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { createCheck, createTest, explainAgain, leave, readCheck, serverStatus } from "../src/gate.js";
import { race } from "../src/gate-connection.js";
import { FakeGate, GATE_SECRET } from "./fake-gate.js";

const HOST = "gate.test";
const TEXT = "Lose 10 kg now";
const RULES = ["no kg"];
// Longer than any timeout here: the next address only starts because of something else than the time.
const NEVER = 60_000;
const SOON = 50;

let gate: FakeGate;
// The same as gate, but its certificate is for another name.
let stranger: FakeGate;
let logs: string[];
const usualCertificates = getCACertificates("default");
const realRace = { ...race };

// A port that takes connections and then does what the test says. By default that is nothing, so TLS never finishes.
class Port {
  server: Server;
  connections: Socket[] = [];
  constructor(onConnection: (socket: Socket) => void = () => {}) {
    this.server = createServer((socket) => {
      this.connections.push(socket);
      socket.on("error", () => {});
      // Reading is what notices that the other side has closed.
      socket.on("data", () => {});
      onConnection(socket);
    });
  }
  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    ports.push(this);
    return this;
  }
  get port() {
    return (this.server.address() as AddressInfo).port;
  }
  get open() {
    return this.connections.filter((socket) => !socket.destroyed).length;
  }
  stop(): Promise<void> {
    for (const socket of this.connections) socket.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}
let ports: Port[] = [];

// A port that leads to a gate, but passes nothing on before release().
async function slowWayTo(target: FakeGate) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const port = await new Port((socket) => {
    socket.pause();
    void released.then(() => {
      if (socket.destroyed) return;
      const onward = connect(target.port, "127.0.0.1");
      onward.on("error", () => socket.destroy());
      onward.on("close", () => socket.destroy());
      socket.on("close", () => onward.destroy());
      socket.pipe(onward).pipe(socket);
    });
  }).start();
  return { port, release };
}

async function closedPort(): Promise<number> {
  const port = new Port();
  await port.start();
  const number = port.port;
  await port.stop();
  ports = ports.filter((p) => p !== port);
  return number;
}

function certificate(dir: string, name: string) {
  const [key, cert] = [join(dir, `${name}.key`), join(dir, `${name}.crt`)];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${name}`,
    "-addext", `subjectAltName=DNS:${name}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

async function until(what: string, isTrue: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (isTrue()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never: ${what}`);
}

function addresses(...list: { port: number }[]) {
  race.targets = async (host) => {
    assert.equal(host, HOST);
    return list.map(({ port }) => ({ host: "127.0.0.1", port }));
  };
}

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-connection-"));
  try {
    const [right, wrong] = [certificate(dir, HOST), certificate(dir, "stranger.test")];
    // Both are trusted, so only the name can be what's wrong.
    setDefaultCACertificates([...usualCertificates, right.cert, wrong.cert]);
    gate = await new FakeGate().start(right);
    stranger = await new FakeGate().start(wrong);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  process.env.GATE_URL = `https://${HOST}`;
  process.env.GATE_SECRET = GATE_SECRET;
  race.nextAfterMs = SOON;
  logs = [];
  for (const name of ["log", "info", "warn", "error"] as const) mock.method(console, name, (...args: unknown[]) => void logs.push(args.join(" ")));
});

afterEach(async () => {
  mock.restoreAll();
  Object.assign(race, realRace);
  // No test leaves an open connection for the next one.
  for (const g of [gate, stranger]) {
    for (const socket of g.connections) socket.destroy();
    g.reset();
  }
  await Promise.all(ports.map((port) => port.stop()));
  ports = [];
  // Lets the app notice, so the next test doesn't start with a dead connection.
  await new Promise((r) => setTimeout(r, 50));
  for (const line of logs) assert.ok(!/gate\.test|127\.0\.0\.1|10 kg|no kg/.test(line) && !line.includes(GATE_SECRET), line);
});

after(async () => {
  setDefaultCACertificates(usualCertificates);
  await gate.stop();
  await stranger.stop();
});

const ONE_SLOW = /^The gate's address 1 of 2 was slow, another one answered\.$/;
const ONE_FAILED = /^The gate's address 1 of 2 failed, another one answered\.$/;

test("the first address never finishes TLS: the second one gets the request, once", async () => {
  const hangs = await new Port().start();
  addresses(hangs, gate);
  assert.deepEqual(await serverStatus(), { kind: "up", waitSeconds: 0 });
  assert.equal(gate.count("GET", "/status"), 1);
  assert.equal(gate.seen[0]!.authorized, true);
  await until("the slow connection is closed", () => hangs.connections.length === 1 && hangs.open === 0);
  assert.equal((await createTest([TEXT], RULES, "visitor1")).kind, "created");
  assert.equal(gate.count("POST", "/tests"), 1);
  assert.equal(gate.seen.length, 2);
  await until("the slow connection is closed again", () => hangs.connections.length === 2 && hangs.open === 0);
  assert.equal(logs.length, 2);
  for (const line of logs) assert.match(line, ONE_SLOW);
});

test("the first address refuses: the second one is tried at once and gets the request, once", async () => {
  race.nextAfterMs = NEVER;
  addresses({ port: await closedPort() }, gate);
  assert.equal((await serverStatus()).kind, "up");
  assert.equal((await createTest([TEXT], RULES, "visitor1")).kind, "created");
  assert.deepEqual(gate.seen.map((s) => `${s.method} ${s.path}`), ["GET /status", "POST /tests"]);
  assert.equal(logs.length, 2);
  for (const line of logs) assert.match(line, ONE_FAILED);
});

test("one address and it is fine: nothing is logged", async () => {
  addresses(gate, { port: 1 });
  race.nextAfterMs = NEVER;
  assert.equal((await serverStatus()).kind, "up");
  assert.deepEqual(logs, []);
});

test("a slow first address that is secure before the second one gets the request, and the second is closed", async () => {
  const slow = await slowWayTo(gate);
  // The second one never gets secure; that it was started is what lets the first one go on.
  const second = await new Port(() => slow.release()).start();
  addresses(slow.port, second);
  assert.equal((await createTest([TEXT], RULES, "visitor1")).kind, "created");
  assert.equal(gate.count("POST", "/tests"), 1);
  await until("the second is closed", () => second.connections.length === 1 && second.open === 0);
  assert.deepEqual(logs, ["The gate's address 1 of 2 was slow, but it still answered first."]);
});

test("a slow first address that would be secure after the second one: closed, and never gets the request", async () => {
  const late = await new FakeGate().start();
  try {
    const slow = await slowWayTo(late);
    addresses(slow.port, gate);
    assert.equal((await createTest([TEXT], RULES, "visitor1")).kind, "created");
    slow.release();
    await until("the first is closed", () => slow.port.connections.length === 1 && slow.port.open === 0);
    assert.equal(gate.count("POST", "/tests"), 1);
    assert.equal(late.seen.length, 0);
  } finally {
    await late.stop();
  }
});

test("all addresses hang: down when the time is up, and nothing stays open", async () => {
  const [one, two, three] = [await new Port().start(), await new Port().start(), await new Port().start()];
  addresses(one, two, three);
  assert.deepEqual(await serverStatus(), { kind: "down" });
  for (const port of [one, two, three]) {
    await until("closed", () => port.open === 0);
    assert.equal(port.connections.length, 1);
  }
  assert.deepEqual(logs, ["The gate didn't answer GET /status: timeout"]);
});

test("all addresses refuse, or there is none: down at once", async () => {
  race.nextAfterMs = NEVER;
  addresses({ port: await closedPort() }, { port: await closedPort() });
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.deepEqual(logs, ["The gate didn't answer GET /status: ECONNREFUSED"]);
  addresses();
  assert.deepEqual(await serverStatus(), { kind: "down" });
  race.targets = async () => {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${HOST}`), { code: "ENOTFOUND" });
  };
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.deepEqual(logs.slice(1), ["The gate didn't answer GET /status: network error", "The gate didn't answer GET /status: ENOTFOUND"]);
});

test("looking up the address hangs: the timeout covers that too", async () => {
  race.targets = () => new Promise(() => {});
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.deepEqual(logs, ["The gate didn't answer GET /status: timeout"]);
});

test("the connection breaks after a creating request was sent: down, and it was sent once", async () => {
  addresses(gate, gate);
  const id = randomUUID();
  const creating: [string, () => Promise<{ kind: string }>][] = [
    ["/jobs", () => createCheck(TEXT, RULES, "visitor1")],
    ["/tests", () => createTest([TEXT], RULES, "visitor1")],
    [`/jobs/${id}/explain`, () => explainAgain(id, TEXT, RULES)],
  ];
  for (const [path, start] of creating) {
    // An open connection is there, but it isn't used.
    assert.equal((await serverStatus()).kind, "up");
    const before = gate.connections.length;
    gate.interrupt = [{ status: 0, hangUp: true }];
    assert.deepEqual(await start(), { kind: "down" });
    assert.equal(gate.seen.filter((s) => s.method === "POST" && s.path === path).length, 1);
    assert.equal(gate.connections.length, before + 1);
  }
  assert.equal(gate.seen.filter((s) => s.method === "POST").length, 3);
});

test("a GET uses the open connection again, a creating request never does, and closes its own", async () => {
  addresses(gate);
  for (let i = 0; i < 3; i++) assert.equal((await serverStatus()).kind, "up");
  assert.equal(gate.connections.length, 1);
  const made = await createCheck(TEXT, RULES, "visitor1");
  assert.ok(made.kind === "created");
  assert.equal(gate.connections.length, 2);
  await until("the connection of the POST is closed", () => gate.open === 1);
  assert.equal((await readCheck(made.check.id, TEXT, RULES)).kind, "check");
  assert.equal(await leave(made.check.id), true);
  assert.equal(gate.connections.length, 2);
});

test("a used connection that has died: a GET and a DELETE work on a new one", async () => {
  addresses(gate);
  assert.equal((await serverStatus()).kind, "up");
  // The gate closes the connection when the next request arrives on it.
  gate.interrupt = [{ status: 0, hangUp: true }];
  assert.equal((await serverStatus()).kind, "up");
  assert.equal(gate.count("GET", "/status"), 3);
  assert.equal(gate.connections.length, 2);

  assert.equal((await serverStatus()).kind, "up");
  const open = gate.connections.length;
  gate.interrupt = [{ status: 0, hangUp: true }];
  assert.equal(await leave(randomUUID()), true);
  assert.equal(gate.count("DELETE", "/jobs/"), 2);
  assert.equal(gate.connections.length, open + 1);
});

test("a new connection that breaks is not tried again, and a second try isn't followed by a third", async () => {
  addresses(gate);
  gate.interrupt = [{ status: 0, hangUp: true }];
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.equal(gate.count("GET", "/status"), 1);
  assert.equal((await serverStatus()).kind, "up");
  gate.interrupt = [{ status: 0, hangUp: true }, { status: 0, hangUp: true }];
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.equal(gate.count("GET", "/status"), 4);
});

test("a connection nobody used for a while is closed, not used again", async () => {
  addresses(gate);
  assert.equal((await serverStatus()).kind, "up");
  // Wait until the app has put it away, then let the clock jump, as when Vercel wakes the app up.
  await new Promise((r) => setTimeout(r, 50));
  const now = Date.now();
  mock.method(Date, "now", () => now + 60_000);
  assert.equal((await serverStatus()).kind, "up");
  assert.equal(gate.connections.length, 2);
  assert.equal(gate.count("GET", "/status"), 2);
  await until("the old one is closed", () => gate.connections[0]!.destroyed);
});

test("a certificate for another name is refused, and the secret isn't sent", async () => {
  race.nextAfterMs = NEVER;
  addresses(stranger);
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.deepEqual(await createTest([TEXT], RULES, "visitor1"), { kind: "down" });
  assert.deepEqual(logs, [
    "The gate didn't answer GET /status: ERR_TLS_CERT_ALTNAME_INVALID",
    "The gate didn't answer POST /tests: ERR_TLS_CERT_ALTNAME_INVALID",
  ]);
  // The next address is tried at once.
  addresses(stranger, gate);
  assert.equal((await createTest([TEXT], RULES, "visitor1")).kind, "created");
  assert.match(logs[2]!, ONE_FAILED);
  await until("closed", () => stranger.connections.length === 3 && stranger.open === 0);
  assert.equal(stranger.seen.length, 0);
  assert.equal(gate.seen.length, 1);
});

test("the caller goes away during the race: everything is closed, and nothing is logged", async () => {
  const [one, two] = [await new Port().start(), await new Port().start()];
  addresses(one, two);
  const caller = new AbortController();
  const answer = createCheck(TEXT, RULES, "visitor1", caller.signal);
  await until("both are being tried", () => one.connections.length === 1 && two.connections.length === 1);
  caller.abort();
  assert.deepEqual(await answer, { kind: "down" });
  await until("both are closed", () => one.open === 0 && two.open === 0);
  // Already gone before it starts: not even a connection.
  assert.deepEqual(await createCheck(TEXT, RULES, "visitor1", caller.signal), { kind: "down" });
  assert.deepEqual([one.connections.length, two.connections.length], [1, 1]);
  assert.deepEqual(logs, []);
});

test("a redirect isn't followed, and an answer over 64 KB is refused without waiting for its end", async () => {
  const elsewhere = await new Port().start();
  addresses(gate);
  for (const status of [301, 302, 303, 304, 307, 308]) {
    gate.interrupt = [{ status, headers: { Location: `https://127.0.0.1:${elsewhere.port}/` } }];
    assert.deepEqual(await serverStatus(), { kind: "down" }, String(status));
  }
  assert.equal(elsewhere.connections.length, 0);
  assert.equal(gate.seen.length, 6);
  logs.length = 0;
  gate.interrupt = [{ status: 200, raw: "x".repeat(70_000), unfinished: true }];
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.deepEqual(logs, ["The gate's answer to GET /status was too long; counted as a gate error."]);
  await until("the connection is closed", () => gate.open === 0);
});

test("an answer that never ends: down when the time is up, and the connection is closed", async () => {
  addresses(gate);
  gate.interrupt = [{ status: 200, raw: "{", unfinished: true }];
  assert.deepEqual(await serverStatus(), { kind: "down" });
  assert.deepEqual(logs, ["The gate didn't answer GET /status: timeout"]);
  await until("the connection is closed", () => gate.open === 0);
});
