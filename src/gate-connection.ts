// How src/gate.ts reaches the gate. Its host name has several addresses, and one of them can hang. So a new https
// connection is a race: when one address isn't secure after a short moment, the next one is tried as well.
// Until a connection is secure nothing of the request is sent; then it is written once, on the one that won.
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connect, type TLSSocket } from "node:tls";

export type Target = { host: string; port: number };

// The tests change these: a list of local ports instead of real addresses, and other times.
export const race = {
  // An address that isn't secure after this long gets company. It keeps going, because slow isn't dead.
  nextAfterMs: 700,
  // Every address of the host, IPv4 first.
  targets: async (host: string, port: number): Promise<Target[]> =>
    (await lookup(host, { all: true, order: "ipv4first" })).map(({ address }) => ({ host: address, port })),
};

// An open connection nobody used for this long is not used again.
const IDLE_MS = 5_000;

/* ---------- the race ---------- */

type Done = (err: Error | null, socket?: TLSSocket) => void;

// Calls done once: with the first secure connection, or with an error when all failed or the signal ended it.
// By then every other connection is closed. The certificate is always checked against host, never the address.
function connectFirst(host: string, port: number, signal: AbortSignal, done: Done): void {
  const open = new Set<TLSSocket>();
  let targets: Target[] = [];
  let started = 0;
  let firstFailed = false;
  let lastError: Error | null = null;
  let timer: NodeJS.Timeout | undefined;
  let over = false;

  const finish = (err: Error | null, winner?: TLSSocket) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    for (const socket of open) if (socket !== winner) socket.destroy();
    done(err, winner);
  };
  const stop = () => finish(new Error("stopped"));

  const startNext = () => {
    clearTimeout(timer);
    const index = started++;
    const socket = connect({
      ...targets[index]!,
      // An address in GATE_URL can't be a server name; then the certificate is checked against the address itself.
      servername: isIP(host) ? "" : host,
      rejectUnauthorized: true,
      ALPNProtocols: ["http/1.1"],
    });
    open.add(socket);
    // Stays on for good, so a late error of a closed connection is never an uncaught one.
    socket.on("error", (err) => (lastError = err));
    // Only comes after the certificate was accepted.
    socket.once("secureConnect", () => {
      if (!over && started > 1) {
        const problem = firstFailed ? "failed" : "was slow";
        const winner = index === 0 ? "but it still answered first" : "another one answered";
        console.warn(`The gate's address 1 of ${targets.length} ${problem}, ${winner}.`);
      }
      finish(null, socket);
    });
    socket.once("close", () => {
      open.delete(socket);
      if (over) return;
      if (index === 0) firstFailed = true;
      if (started < targets.length) startNext();
      else if (open.size === 0) finish(lastError ?? new Error("no connection"));
    });
    if (started < targets.length) timer = setTimeout(startNext, race.nextAfterMs);
  };

  if (signal.aborted) return stop();
  signal.addEventListener("abort", stop);
  race.targets(host, port).then((found) => {
    if (over) return;
    if (found.length === 0) return finish(new Error("no address"));
    targets = found;
    startNext();
  }, finish);
}

/* ---------- connections, new and reused ---------- */

// Node takes the request's signal out of the options before it asks for a connection, so it has a name of its own.
type Options = https.RequestOptions & { raceSignal?: AbortSignal };

class RacingAgent extends https.Agent {
  override createConnection(options: Options, callback?: (err: Error | null, stream: Duplex) => void): undefined {
    connectFirst(options.host!, Number(options.port), options.raceSignal!, callback as Done);
  }
}

// Without keepAlive every request gets a new connection, which is closed after it.
const fresh = { "http:": new http.Agent(), "https:": new RacingAgent() };
// Node lets go of unused connections by itself: they don't keep the process running, and they close after IDLE_MS.
const reusing = {
  "http:": new http.Agent({ keepAlive: true, timeout: IDLE_MS }),
  "https:": new RacingAgent({ keepAlive: true, timeout: IDLE_MS }),
};

// Vercel freezes the app between requests, and its timers too. So the age is also checked before a request.
const unusedSince = new WeakMap<Socket, number>();
for (const agent of Object.values(reusing)) agent.on("free", (socket: Socket) => unusedSince.set(socket, Date.now()));

function closeOld(agent: http.Agent): void {
  for (const socket of Object.values(agent.freeSockets).flatMap((list) => list ?? [])) {
    if (Date.now() - (unusedSince.get(socket) ?? 0) > IDLE_MS) socket.destroy();
  }
}

/* ---------- one request ---------- */

export type Outgoing = { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal };

// Sends a request and returns the answer once its status and headers are there; the caller reads the body. Redirects
// are not followed. The signal covers everything, reading the body too, and closes what is open.
// GET and DELETE may use an open connection again. If that one turns out to be dead, they are sent once more on a new
// one. Anything else may start something, so it gets a new connection and is never sent again.
export async function send(url: URL, outgoing: Outgoing): Promise<http.IncomingMessage> {
  const protocol = url.protocol === "https:" ? "https:" : "http:";
  if (outgoing.method !== "GET" && outgoing.method !== "DELETE") return sendOnce(url, outgoing, fresh[protocol]).answer;
  closeOld(reusing[protocol]);
  const { request, answer } = sendOnce(url, outgoing, reusing[protocol]);
  try {
    return await answer;
  } catch (err) {
    if (!request.reusedSocket || outgoing.signal.aborted) throw err;
    return sendOnce(url, outgoing, fresh[protocol]).answer;
  }
}

function sendOnce(url: URL, { method, headers, body, signal }: Outgoing, agent: http.Agent) {
  const options: Options = { method, headers, agent, signal, raceSignal: signal };
  const request = (url.protocol === "https:" ? https : http).request(url, options);
  const answer = new Promise<http.IncomingMessage>((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
    // Always comes last; it only matters if there was neither an answer nor an error.
    request.on("close", () => reject(new Error("closed")));
  });
  request.end(body);
  return { request, answer };
}
