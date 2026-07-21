import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { access, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import pty from "node-pty";
import chokidar from "chokidar";
import { WebSocket, WebSocketServer } from "ws";
import { Hocuspocus } from "@hocuspocus/server";
import * as Y from "yjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const port = parsePort(process.env.PORT ?? "7700");
const host = process.env.HOST ?? "127.0.0.1";
const tmuxSession = process.env.PAIRTERM_TMUX_SESSION ?? "pair";
const joinToken = process.env.PAIRTERM_TOKEN?.trim() || randomBytes(18).toString("base64url");
const execFileAsync = promisify(execFile);
const connections = new Map();
const pollInterval = 1_000;
const maxFileSize = 1024 * 1024;
const collabPrefix = "pairterm-file:";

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

  if (requestUrl.pathname.startsWith("/api/")) {
    await serveApi(request, response, requestUrl);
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
  if (typeof candidate !== "string") {
    return false;
  }
  const candidateBuffer = Buffer.from(candidate);
  const tokenBuffer = Buffer.from(joinToken);
  if (candidateBuffer.length !== tokenBuffer.length) {
    return false;
  }
  return timingSafeEqual(candidateBuffer, tokenBuffer);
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


function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

function ignoredFileName(name) {
  return name === "node_modules" || name === ".git" || name.startsWith(".");
}

function relativeFilePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    return null;
  }
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  if (normalized === "." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    return null;
  }
  const pieces = normalized.split("/");
  if (pieces.some((piece) => !piece || ignoredFileName(piece))) {
    return null;
  }
  return normalized;
}

function pathInside(root, relative) {
  const candidate = path.resolve(root, ...relative.split("/"));
  const resolvedRoot = path.resolve(root);
  if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  return candidate;
}

function binaryBuffer(buffer) {
  if (buffer.includes(0)) {
    return true;
  }
  let controlCharacters = 0;
  for (const byte of buffer) {
    if ((byte < 7 || (byte > 14 && byte < 32)) && byte !== 9 && byte !== 10 && byte !== 13) {
      controlCharacters += 1;
    }
  }
  return buffer.length > 0 && controlCharacters / buffer.length > 0.02;
}

async function listDirectory(root, relative = "") {
  const directory = pathInside(root, relative || ".");
  if (!directory) {
    return [];
  }
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const nodes = [];
  for (const entry of entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) {
      return left.isDirectory() ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  })) {
    if (ignoredFileName(entry.name) || entry.isSymbolicLink()) {
      continue;
    }
    const childRelative = relative ? relative + "/" + entry.name : entry.name;
    const childPath = pathInside(root, childRelative);
    if (!childPath) {
      continue;
    }
    if (entry.isDirectory()) {
      nodes.push({ type: "directory", name: entry.name, path: childRelative, children: await listDirectory(root, childRelative) });
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    try {
      const fileStats = await stat(childPath);
      if (fileStats.size > maxFileSize) {
        continue;
      }
      const sample = await readFile(childPath);
      if (!binaryBuffer(sample)) {
        nodes.push({ type: "file", name: entry.name, path: childRelative, size: fileStats.size });
      }
    } catch {
      // Files can disappear while the agent is writing them.
    }
  }
  return nodes;
}

async function connectionCwd(connection) {
  try {
    const { stdout } = await runTmux(["display-message", "-p", "-t", "=" + connection.sessionName + ":", "#{pane_current_path}"]);
    const cwd = stdout.trim();
    if (cwd) {
      connection.cwd = cwd;
    }
  } catch {
    // Keep the last known cwd while tmux is between windows.
  }
  return connection.cwd ?? process.cwd();
}

function watcherOptions(cwd) {
  return {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
    ignored: (watchedPath) => {
      const relative = path.relative(cwd, watchedPath);
      return relative.split(path.sep).some((part) => part && ignoredFileName(part));
    }
  };
}

async function updateFileWatcher(connection) {
  if (!connection.watcher) {
    return;
  }
  const cwd = await connectionCwd(connection);
  if (connection.watchedCwd === cwd) {
    return;
  }
  await connection.watcher.close();
  connection.watchedCwd = cwd;
  connection.watcher = chokidar.watch(cwd, watcherOptions(cwd));
  connection.watcher.on("all", (_event, changedPath) => { sendControl(connection, { type: "files-changed" }); const relative = path.relative(connection.watchedCwd ?? connection.cwd, changedPath); if (relative) sendControl(connection, { type: "file-changed", path: relative }); });
}

async function ensureFileWatcher(connection) {
  const cwd = await connectionCwd(connection);
  if (connection.watcher && connection.watchedCwd === cwd) {
    return;
  }
  if (connection.watcher) {
    await connection.watcher.close();
  }
  connection.watchedCwd = cwd;
  connection.watcher = chokidar.watch(cwd, watcherOptions(cwd));
  connection.watcher.on("all", () => sendControl(connection, { type: "files-changed" }));
}

async function serveApi(request, response, requestUrl) {
  if (request.method !== "GET" && request.method !== "PUT") {
    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }
  if (!tokenMatches(requestUrl.searchParams.get("token"))) {
    sendJson(response, 401, { error: "Unauthorized" });
    return;
  }
  const connection = connections.get(requestUrl.searchParams.get("client"));
  if (!connection) {
    sendJson(response, 404, { error: "Client session not found" });
    return;
  }

  if (request.method === "PUT" && requestUrl.pathname === "/api/file") {
    if (!connection.canControl) { sendJson(response, 403, { error: "Control has not been granted" }); return; }
    const relative = relativeFilePath(requestUrl.searchParams.get("path"));
    if (!relative) { sendJson(response, 400, { error: "Invalid file path" }); return; }
    const cwd = await connectionCwd(connection); const filePath = pathInside(cwd, relative);
    let body = "";
    for await (const chunk of request) { body += chunk; if (Buffer.byteLength(body) > maxFileSize + 1024) break; }
    try { const payload = JSON.parse(body); if (typeof payload.content !== "string" || Buffer.byteLength(payload.content) > maxFileSize) throw new Error("Invalid content"); await writeFile(filePath, payload.content, "utf8"); sendJson(response, 200, { path: relative }); }
    catch { sendJson(response, 400, { error: "Could not save file" }); }
    return;
  }

  if (requestUrl.pathname === "/api/files") {
    const cwd = await connectionCwd(connection);
    await ensureFileWatcher(connection);
    sendJson(response, 200, { cwd, tree: await listDirectory(cwd) });
    return;
  }

  if (requestUrl.pathname === "/api/file") {
    const relative = relativeFilePath(requestUrl.searchParams.get("path"));
    if (!relative) {
      sendJson(response, 400, { error: "Invalid file path" });
      return;
    }
    const cwd = await connectionCwd(connection);
    const filePath = pathInside(cwd, relative);
    if (!filePath) {
      sendJson(response, 400, { error: "Invalid file path" });
      return;
    }
    try {
      const fileStats = await stat(filePath);
      if (!fileStats.isFile() || fileStats.size > maxFileSize) {
        sendJson(response, 413, { error: "File is too large or not a regular file" });
        return;
      }
      const content = await readFile(filePath);
      if (binaryBuffer(content)) {
        sendJson(response, 415, { error: "Binary files are not supported" });
        return;
      }
      sendJson(response, 200, { path: relative, cwd, size: fileStats.size, content: content.toString("utf8") });
    } catch {
      sendJson(response, 404, { error: "File not found" });
    }
    return;
  }

  sendJson(response, 404, { error: "Not found" });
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
        void updateFileWatcher(connection);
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
    case "open-file":
      if (typeof control.path === "string") {
        for (const other of connections.values()) {
          if (other.id !== connection.id) {
            sendControl(other, { type: "open-file", clientId: connection.id, path: control.path });
          }
        }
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
  if (connection.watcher) {
    void connection.watcher.close();
    connection.watcher = null;
  }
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

function documentFilePath(documentName) {
  if (typeof documentName !== "string" || !documentName.startsWith(collabPrefix)) return null;
  return relativeFilePath(documentName.slice(collabPrefix.length));
}

const hocuspocus = new Hocuspocus({
  onAuthenticate: async ({ requestParameters, connectionConfig }) => {
    if (!tokenMatches(requestParameters.get("token"))) throw new Error("Unauthorized");
    const connection = connections.get(requestParameters.get("client"));
    if (!connection) throw new Error("Unknown client");
    connectionConfig.readOnly = !connection.canControl;
  },
  onLoadDocument: async ({ document, documentName }) => {
    const relative = documentFilePath(documentName);
    if (!relative) return document;
    const filePath = pathInside(process.cwd(), relative);
    try {
      const content = await readFile(filePath, "utf8");
      document.getText("content").insert(0, content);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return document;
  },
  onStoreDocument: async ({ document, documentName }) => {
    const relative = documentFilePath(documentName);
    if (!relative) return;
    const filePath = pathInside(process.cwd(), relative);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(filePath, document.getText("content").toString(), "utf8");
  }
});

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
    cwd: process.cwd(),
    watcher: null,
    watchedCwd: null,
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
const collabWebsocketServer = new WebSocketServer({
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
  if (requestUrl.pathname === "/collab") {
    if (!tokenMatches(requestUrl.searchParams.get("token"))) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    try {
      collabWebsocketServer.handleUpgrade(request, socket, head, (websocket) => {
        try {
          // handleConnection only creates the handler; incoming messages must be pumped in manually.
          const collabClient = hocuspocus.handleConnection(websocket, request);
          websocket.on("message", (data) => collabClient.handleMessage(new Uint8Array(data)));
          websocket.on("close", (code, reason) => collabClient.handleClose({ code, reason: reason?.toString() }));
          websocket.on("error", () => collabClient.handleClose({ code: 1011, reason: "socket error" }));
        } catch (error) {
          console.error(`PairTerm collaboration connection failed: ${error.message}`);
          websocket.close(1011, "Collaboration connection failed");
        }
      });
    } catch (error) {
      console.error(`PairTerm collaboration upgrade failed: ${error.message}`);
      if (!socket.destroyed) rejectUpgrade(socket, 500, "WebSocket Upgrade Failed");
    }
    return;
  }
  if (requestUrl.pathname !== "/ws" || !tokenMatches(requestUrl.searchParams.get("token"))) {
    rejectUpgrade(socket, 401, "Unauthorized");
    return;
  }
  try {
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      try {
        websocketServer.emit("connection", websocket, request);
      } catch (error) {
        console.error(`PairTerm terminal connection failed: ${error.message}`);
        websocket.close(1011, "Terminal connection failed");
      }
    });
  } catch (error) {
    console.error(`PairTerm terminal upgrade failed: ${error.message}`);
    if (!socket.destroyed) rejectUpgrade(socket, 500, "WebSocket Upgrade Failed");
  }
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
