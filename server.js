import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import pty from "node-pty";
import { WebSocket, WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const port = parsePort(process.env.PORT ?? "7700");
const host = process.env.HOST ?? "127.0.0.1";
const tmuxSession = process.env.PAIRTERM_TMUX_SESSION ?? "pair";
const joinToken = randomBytes(18).toString("base64url");
const execFileAsync = promisify(execFile);
const connections = new Map();
const pollInterval = 1_000;

let baseSessionPromise;
let hostClientId = null;
let rosterSignature = "";
let polling = false;

const assets = new Map([
  ["/", { file: "index.html", contentType: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", contentType: "text/html; charset=utf-8" }],
  ["/bundle.js", { file: "bundle.js", contentType: "application/javascript; charset=utf-8" }],
  ["/bundle.js.map", { file: "bundle.js.map", contentType: "application/json; charset=utf-8" }],
  ["/bundle.css", { file: "bundle.css", contentType: "text/css; charset=utf-8" }],
  ["/bundle.css.map", { file: "bundle.css.map", contentType: "application/json; charset=utf-8" }]
]);

function parsePort(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535; received ${value}`);
  }
  return parsed;
}

function sendText(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

async function serveStatic(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendText(response, 405, "Method not allowed\n");
    return;
  }

  let requestUrl;
  try {
    requestUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  } catch {
    sendText(response, 400, "Bad request\n");
    return;
  }

  const asset = assets.get(requestUrl.pathname);
  if (!asset) {
    sendText(response, 404, "Not found\n");
    return;
  }

  const filePath = path.join(publicDir, asset.file);
  try {
    await access(filePath);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendText(response, 503, "Client bundle is missing. Run npm run build first.\n");
      return;
    }
    sendText(response, 500, "Could not read static asset\n");
    return;
  }

  response.writeHead(200, {
    "Content-Type": asset.contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });

  if (request.method === "HEAD") {
    response.end();
    return;
  }

  const stream = createReadStream(filePath);
  stream.on("error", () => {
    if (!response.headersSent) {
      sendText(response, 500, "Could not read static asset\n");
    } else {
      response.destroy();
    }
  });
  stream.pipe(response);
}

function tokenMatches(candidate) {
  if (typeof candidate !== "string" || candidate.length !== joinToken.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(candidate), Buffer.from(joinToken));
}

function rejectUpgrade(socket, status, message) {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
  );
  socket.destroy();
}

function terminalEnvironment() {
  const environment = { ...process.env, TERM: "xterm-256color" };
  delete environment.TMUX;
  return environment;
}

async function runTmux(args) {
  return execFileAsync("tmux", args, {
    cwd: process.cwd(),
    env: terminalEnvironment(),
    encoding: "utf8",
    timeout: 3_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true
  });
}

function isMissingTmuxSession(error) {
  return error && typeof error === "object" && error.code === 1;
}

async function ensureBaseSession() {
  if (baseSessionPromise) {
    return baseSessionPromise;
  }

  baseSessionPromise = (async () => {
    try {
      await runTmux(["has-session", "-t", `=${tmuxSession}`]);
      return;
    } catch (error) {
      if (!isMissingTmuxSession(error)) {
        throw error;
      }
    }

    try {
      await runTmux(["new-session", "-d", "-s", tmuxSession, "-c", process.cwd()]);
    } catch (error) {
      if (!/duplicate session/i.test(error.stderr ?? "")) {
        throw error;
      }
    }
  })();

  try {
    await baseSessionPromise;
  } finally {
    baseSessionPromise = undefined;
  }
}

function createClientId() {
  return randomBytes(8).toString("hex");
}

function startTerminal(sessionName) {
  return pty.spawn("tmux", ["new-session", "-A", "-t", `=${tmuxSession}`, "-s", sessionName], {
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    env: terminalEnvironment(),
    encoding: "utf8"
  });
}

function parseControlFrame(data, isBinary) {
  if (isBinary) {
    return null;
  }
  const text = data.toString();
  if (!text.startsWith("{")) {
    return null;
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function terminalDimension(value, minimum, maximum) {
  const dimension = Number(value);
  if (!Number.isInteger(dimension)) {
    return null;
  }
  return Math.min(Math.max(dimension, minimum), maximum);
}

function sanitizeName(value) {
  if (typeof value !== "string") {
    return "";
  }
  return value.replace(/\s+/g, " ").trim().slice(0, 32);
}

function sanitizeColor(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
}

function sendControl(connection, message) {
  if (connection.websocket.readyState !== WebSocket.OPEN) {
    return;
  }
  try {
    connection.websocket.send(JSON.stringify(message));
  } catch {
    // The close handler performs cleanup if the socket has gone away.
  }
}

function sendNotice(connection, message) {
  sendControl(connection, { type: "notice", message });
}

function rosterSnapshot() {
  return [...connections.values()].map((connection) => ({
    id: connection.id,
    name: connection.name,
    color: connection.color,
    windowIndex: connection.windowIndex,
    windowName: connection.windowName,
    typing: connection.typing,
    canControl: connection.canControl,
    controlRequested: connection.controlRequested,
    isHost: connection.id === hostClientId
  }));
}

function broadcastRoster(force = false) {
  const clients = rosterSnapshot();
  const nextSignature = JSON.stringify(clients);
  if (!force && nextSignature === rosterSignature) {
    return;
  }
  rosterSignature = nextSignature;
  for (const connection of connections.values()) {
    sendControl(connection, { type: "roster", you: connection.id, clients });
  }
}

function assignHostIfNeeded() {
  if (hostClientId && connections.has(hostClientId)) {
    return;
  }
  const nextHost = connections.values().next().value;
  hostClientId = nextHost?.id ?? null;
  if (nextHost) {
    nextHost.canControl = true;
    nextHost.controlRequested = false;
  }
}

async function removeClientSession(sessionName) {
  try {
    await runTmux(["kill-session", "-t", `=${sessionName}`]);
  } catch (error) {
    if (!isMissingTmuxSession(error)) {
      console.warn(`Could not remove tmux session ${sessionName}: ${error.message}`);
    }
  }
}

async function pollTmuxClients() {
  if (polling || connections.size === 0) {
    return;
  }
  polling = true;
  try {
    const { stdout } = await runTmux(["list-clients", "-F", "#{client_session}\t#{window_index}\t#{window_name}"]);
    const tmuxClients = new Map();
    for (const line of stdout.split("\n")) {
      if (!line) {
        continue;
      }
      const [sessionName, windowIndexText, ...windowNameParts] = line.split("\t");
      const windowIndex = Number.parseInt(windowIndexText, 10);
      if (sessionName && Number.isInteger(windowIndex)) {
        tmuxClients.set(sessionName, {
          windowIndex,
          windowName: windowNameParts.join("\t") || "unnamed"
        });
      }
    }
    for (const connection of connections.values()) {
      const tmuxClient = tmuxClients.get(connection.sessionName);
      if (tmuxClient) {
        connection.windowIndex = tmuxClient.windowIndex;
        connection.windowName = tmuxClient.windowName;
      }
    }
    broadcastRoster();
  } catch (error) {
    if (!isMissingTmuxSession(error)) {
      console.warn(`Could not poll tmux clients: ${error.message}`);
    }
  } finally {
    polling = false;
  }
}

async function jumpToConnection(connection, targetId) {
  const target = connections.get(targetId);
  if (!target || target.id === connection.id || target.windowIndex === null) {
    return;
  }
  try {
    await runTmux(["select-window", "-t", `=${connection.sessionName}:${target.windowIndex}`]);
    await pollTmuxClients();
  } catch (error) {
    sendNotice(connection, `Could not jump to ${target.name}'s window.`);
    console.warn(`Could not jump ${connection.id} to ${target.id}: ${error.message}`);
  }
}

function grantControl(connection, targetId) {
  if (connection.id !== hostClientId) {
    return;
  }
  const target = connections.get(targetId);
  if (!target) {
    return;
  }
  target.canControl = true;
  target.controlRequested = false;
  broadcastRoster();
}

function revokeControl(connection, targetId) {
  if (connection.id !== hostClientId || targetId === hostClientId) {
    return;
  }
  const target = connections.get(targetId);
  if (!target) {
    return;
  }
  target.canControl = false;
  target.controlRequested = false;
  broadcastRoster();
}

function handleControlFrame(connection, control) {
  switch (control.type) {
    case "resize": {
      const cols = terminalDimension(control.cols, 2, 500);
      const rows = terminalDimension(control.rows, 1, 200);
      if (cols && rows) {
        connection.terminal.resize(cols, rows);
      }
      return true;
    }
    case "presence": {
      const name = sanitizeName(control.name);
      const color = sanitizeColor(control.color);
      const typing = Boolean(control.typing);
      let changed = false;
      if (name && name !== connection.name) {
        connection.name = name;
        changed = true;
      }
      if (color && color !== connection.color) {
        connection.color = color;
        changed = true;
      }
      if (typing !== connection.typing) {
        connection.typing = typing;
        changed = true;
      }
      if (changed) {
        broadcastRoster();
      }
      return true;
    }
    case "control-request":
      if (!connection.canControl && !connection.controlRequested) {
        connection.controlRequested = true;
        broadcastRoster();
      }
      return true;
    case "control-grant":
      grantControl(connection, control.clientId);
      return true;
    case "control-revoke":
      revokeControl(connection, control.clientId);
      return true;
    case "jump-to":
      if (typeof control.clientId === "string") {
        void jumpToConnection(connection, control.clientId);
      }
      return true;
    default:
      return false;
  }
}

function cleanUpConnection(connection) {
  if (connection.cleanedUp) {
    return;
  }
  connection.cleanedUp = true;
  connections.delete(connection.id);
  if (hostClientId === connection.id) {
    hostClientId = null;
  }
  assignHostIfNeeded();
  try {
    connection.terminal.kill();
  } catch {
    // The terminal may already have exited.
  }
  void removeClientSession(connection.sessionName);
  broadcastRoster(true);
  void pollTmuxClients();
}

async function attachTerminal(websocket) {
  const id = createClientId();
  const sessionName = `${tmuxSession}-${id}`;
  let terminal;
  try {
    await ensureBaseSession();
    if (websocket.readyState !== WebSocket.OPEN) {
      return;
    }
    terminal = startTerminal(sessionName);
  } catch (error) {
    sendControl({ websocket }, { type: "notice", message: `PairTerm could not start tmux: ${error.message}` });
    websocket.close(1011, "Could not start tmux");
    return;
  }

  const connection = {
    id,
    sessionName,
    websocket,
    terminal,
    name: "Guest",
    color: "#94a3b8",
    typing: false,
    windowIndex: null,
    windowName: "connecting…",
    canControl: false,
    controlRequested: false,
    cleanedUp: false
  };
  connections.set(id, connection);
  assignHostIfNeeded();

  terminal.onData((data) => {
    if (websocket.readyState === WebSocket.OPEN) {
      try {
        websocket.send(data);
      } catch {
        cleanUpConnection(connection);
      }
    }
  });
  terminal.onExit(({ exitCode }) => {
    cleanUpConnection(connection);
    if (websocket.readyState === WebSocket.OPEN) {
      websocket.close(1011, `Terminal exited (${exitCode})`);
    }
  });
  websocket.on("message", (data, isBinary) => {
    const control = parseControlFrame(data, isBinary);
    if (control && handleControlFrame(connection, control)) {
      return;
    }
    if (connection.canControl) {
      terminal.write(data.toString());
    }
  });
  websocket.once("close", () => cleanUpConnection(connection));
  websocket.once("error", () => cleanUpConnection(connection));

  broadcastRoster(true);
  void pollTmuxClients();
}

const server = createServer((request, response) => {
  void serveStatic(request, response);
});
const websocketServer = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 1024 * 1024
});

server.on("upgrade", (request, socket, head) => {
  let requestUrl;
  try {
    requestUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  } catch {
    rejectUpgrade(socket, 400, "Bad Request");
    return;
  }
  if (requestUrl.pathname !== "/ws" || !tokenMatches(requestUrl.searchParams.get("token"))) {
    rejectUpgrade(socket, 401, "Unauthorized");
    return;
  }
  websocketServer.handleUpgrade(request, socket, head, (websocket) => {
    websocketServer.emit("connection", websocket, request);
  });
});

websocketServer.on("connection", (websocket) => {
  void attachTerminal(websocket);
});

const presencePoller = setInterval(() => {
  void pollTmuxClients();
}, pollInterval);
presencePoller.unref();

function shutDown(signal) {
  console.log(`\n${signal} received; closing PairTerm.`);
  clearInterval(presencePoller);
  for (const connection of [...connections.values()]) {
    connection.websocket.close(1001, "Server shutting down");
    cleanUpConnection(connection);
  }
  websocketServer.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}

process.once("SIGINT", () => shutDown("SIGINT"));
process.once("SIGTERM", () => shutDown("SIGTERM"));
server.on("error", (error) => {
  console.error(`PairTerm could not listen on ${host}:${port}: ${error.message}`);
  process.exit(1);
});
function findLanAddress() {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) {
        return address.address;
      }
    }
  }
  return null;
}

server.listen(port, host, () => {
  const displayHost = host === "0.0.0.0" ? (process.env.PUBLIC_HOST ?? findLanAddress() ?? "localhost") : host;
  console.log("🍐 PairTerm is ready");
  console.log(`Open: http://${displayHost}:${port}/#${joinToken}`);
  console.log("The first person to join is the host; every restart creates a new join token.");
  if (host === "0.0.0.0") {
    console.log("Listening on all interfaces with token protection.");
  }
});
