import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { json as jsonLanguage } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { python } from "@codemirror/lang-python";
import { oneDark } from "@codemirror/theme-one-dark";
import { yCollab } from "y-codemirror.next";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";

const terminalElement = document.querySelector("#terminal");
const statusElement = document.querySelector("#connection-status");
const controlStatusElement = document.querySelector("#control-status");
const inviteElement = document.querySelector("#invite-link");
const copyButton = document.querySelector("#copy-link");
const requestControlButton = document.querySelector("#request-control");
const viewerCountElement = document.querySelector("#viewer-count");
const roomContextElement = document.querySelector("#room-context");
const participantsElement = document.querySelector("#participants");
const filePanel = document.querySelector("#file-panel");
const workspaceElement = document.querySelector(".workspace");
const workspaceDivider = document.querySelector("#workspace-divider");
const filePanelToggle = document.querySelector("#file-panel-toggle");
const fileTreeElement = document.querySelector("#file-tree");
const fileCwdElement = document.querySelector("#file-cwd");
const fileViewer = document.querySelector("#file-viewer");
const fileNameElement = document.querySelector("#file-name");
const fileEditorElement = document.querySelector("#file-editor");
const closeFilePanelButton = document.querySelector("#close-file-panel");
const closeFileViewerButton = document.querySelector("#close-file-viewer");
const fileChangedBanner = document.querySelector("#file-changed");
const terminal = new Terminal({
  cursorBlink: true,
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  fontSize: 14,
  lineHeight: 1.2,
  scrollback: 5_000,
  theme: {
    // xterm cannot parse oklch(); these are the hex equivalents of the --card /
    // --foreground / --primary tokens in styles.css. Keep them in sync.
    background: "#18181b",
    foreground: "#fafafa",
    cursor: "#60a5fa",
    selectionBackground: "#60a5fa40"
  }
});
const fitAddon = new FitAddon();
const colorPalette = ["#22c55e", "#38bdf8", "#f97316", "#e879f9", "#facc15", "#a78bfa"];

let socket;
let resizeFrame;
let identity;
let canControl = false;
let typing = false;
let typingTimer;
let clientId;
let roster = [];
let followingId = null;
let lastFollowedWindow = null;
let fileEditor;
let currentFilePath;
let collabProvider;
let collabDoc;
let diskSnapshot = "";

terminal.loadAddon(fitAddon);
terminal.open(terminalElement);
setInputEnabled(false);

function setStatus(label, state) {
  statusElement.textContent = label;
  statusElement.dataset.state = state;
}

function setControlStatus(label, state) {
  controlStatusElement.textContent = label;
  controlStatusElement.dataset.state = state;
}

function joinToken() {
  return window.location.hash.slice(1).trim();
}

function safeStorageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private browsing may not expose persistent storage; the current tab still works.
  }
}

function normalizeName(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 32) : "";
}

function colorForName(name) {
  let hash = 0;
  for (const character of name) {
    hash = (hash * 31 + character.codePointAt(0)) >>> 0;
  }
  return colorPalette[hash % colorPalette.length];
}

function loadIdentity() {
  const storedName = normalizeName(safeStorageGet("pairterm.name"));
  // A ?name= query parameter skips the prompt so invite links can pre-name viewers.
  const urlParams = new URLSearchParams(window.location.search);
  const urlName = normalizeName(urlParams.get("name") ?? "");
  const urlColor = /^#[0-9a-f]{6}$/i.test(urlParams.get("color") ?? "") ? urlParams.get("color") : null;
  const chosenName = urlName || normalizeName(window.prompt("Choose a display name for this PairTerm room", storedName || ""));
  const name = chosenName || storedName || "Guest";
  const storedColor = safeStorageGet("pairterm.color");
  const color = urlColor ?? (urlName ? colorForName(name) : (/^#[0-9a-f]{6}$/i.test(storedColor ?? "") ? storedColor : colorForName(name)));

  safeStorageSet("pairterm.name", name);
  safeStorageSet("pairterm.color", color);
  return { name, color };
}

function sendControl(message) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function sendPresence() {
  if (!identity) {
    return;
  }
  sendControl({ type: "presence", name: identity.name, color: identity.color, typing });
}

function setInputEnabled(enabled) {
  canControl = enabled;
  terminal.options.disableStdin = !enabled;
  terminalElement.dataset.readonly = String(!enabled);
}

function sendResize() {
  sendControl({ type: "resize", cols: terminal.cols, rows: terminal.rows });
}

function fitTerminal() {
  fitAddon.fit();
  sendResize();
}

function scheduleFit() {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(fitTerminal);
}

function getSelf() {
  return roster.find((participant) => participant.id === clientId) ?? null;
}

function makeButton(label, className, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

function updateControlUi() {
  const self = getSelf();
  const enabled = Boolean(self?.canControl);
  setInputEnabled(enabled);

  if (!self) {
    setControlStatus("Identifying you…", "waiting");
    requestControlButton.disabled = true;
    requestControlButton.textContent = "Request control";
    return;
  }
  if (self.canControl) {
    setControlStatus(self.isHost ? "Host has control" : "Control granted", "granted");
    requestControlButton.disabled = true;
    requestControlButton.textContent = "You have control";
    return;
  }
  if (self.controlRequested) {
    setControlStatus("Control requested", "waiting");
    requestControlButton.disabled = true;
    requestControlButton.textContent = "Request sent";
    return;
  }
  setControlStatus("Read-only viewer", "viewer");
  requestControlButton.disabled = false;
  requestControlButton.textContent = "Request control";
}

function renderRoster() {
  const self = getSelf();
  const viewers = roster.length;
  viewerCountElement.textContent = `${viewers} ${viewers === 1 ? "viewer" : "viewers"}`;
  const otherParticipants = roster.filter((participant) => participant.id !== clientId);
  if (otherParticipants.length === 0) {
    roomContextElement.textContent = "You are in this window alone.";
  } else if (otherParticipants.length === 1) {
    const participant = otherParticipants[0];
    roomContextElement.textContent = `${participant.name} is in window: ${participant.windowName}`;
  } else {
    roomContextElement.textContent = "Everyone shares the same tmux windows.";
  }

  participantsElement.replaceChildren();
  const fragment = document.createDocumentFragment();
  for (const participant of roster) {
    const card = document.createElement("article");
    card.className = "participant";
    if (participant.id === clientId) {
      card.classList.add("is-self");
    }

    const topLine = document.createElement("div");
    topLine.className = "participant-topline";
    const identityLine = document.createElement("div");
    identityLine.className = "participant-identity";
    const colorDot = document.createElement("span");
    colorDot.className = "color-dot";
    colorDot.style.backgroundColor = participant.color;
    const name = document.createElement("strong");
    name.textContent = participant.name;
    identityLine.append(colorDot, name);

    if (participant.id === clientId) {
      const you = document.createElement("span");
      you.className = "participant-badge";
      you.textContent = participant.isHost ? "host" : "you";
      identityLine.append(you);
    }
    if (participant.typing) {
      const typingIndicator = document.createElement("span");
      typingIndicator.className = "typing-indicator";
      typingIndicator.textContent = "typing";
      identityLine.append(typingIndicator);
    }
    topLine.append(identityLine);

    const windowDetail = document.createElement("p");
    const index = participant.windowIndex === null ? "…" : participant.windowIndex;
    windowDetail.textContent = `Window ${index}: ${participant.windowName}`;
    card.append(topLine, windowDetail);

    if (participant.id !== clientId) {
      const actions = document.createElement("div");
      actions.className = "participant-actions";
      actions.append(
        makeButton("Jump", "subtle-button", () => sendControl({ type: "jump-to", clientId: participant.id })),
        makeButton(
          followingId === participant.id ? "Following" : "Follow",
          followingId === participant.id ? "subtle-button is-active" : "subtle-button",
          () => toggleFollow(participant.id)
        )
      );
      if (self?.isHost && participant.controlRequested) {
        actions.append(makeButton("Grant", "grant-button", () => sendControl({ type: "control-grant", clientId: participant.id })));
      }
      if (self?.isHost && participant.canControl && !participant.isHost) {
        actions.append(makeButton("Revoke", "subtle-button", () => sendControl({ type: "control-revoke", clientId: participant.id })));
      }
      card.append(actions);
    }
    fragment.append(card);
  }
  participantsElement.append(fragment);
}

function syncFollow() {
  if (!followingId) {
    return;
  }
  const target = roster.find((participant) => participant.id === followingId);
  if (!target) {
    followingId = null;
    lastFollowedWindow = null;
    return;
  }
  if (target.windowIndex === null || target.windowIndex === lastFollowedWindow) {
    return;
  }
  lastFollowedWindow = target.windowIndex;
  sendControl({ type: "jump-to", clientId: target.id });
}

function toggleFollow(targetId) {
  if (followingId === targetId) {
    followingId = null;
    lastFollowedWindow = null;
  } else {
    followingId = targetId;
    lastFollowedWindow = null;
    syncFollow();
  }
  renderRoster();
}

function applyRoster(message) {
  const firstRoster = clientId !== message.you;
  clientId = message.you;
  roster = Array.isArray(message.clients) ? message.clients : [];
  if (firstRoster) void loadFiles();
  updateControlUi();
  renderRoster();
  syncFollow();
  if (canControl) {
    terminal.focus();
  }
}

function handleServerControl(message) {
  if (message.type === "roster") {
    applyRoster(message);
    return true;
  }
  if (message.type === "notice") {
    terminal.writeln(`\r\n\x1b[33m${message.message}\x1b[0m`);
    return true;
  }
  if (message.type === "files-changed") {
    void loadFiles();
    return true;
  }
  if (message.type === "file-changed" && message.path === currentFilePath && diskSnapshot !== collabDoc?.getText("content").toString()) {
    fileChangedBanner.hidden = false;
    return true;
  }
  if (message.type === "open-file") {
    if (followingId === message.clientId && typeof message.path === "string") void openFile(message.path, false);
    return true;
  }
  return false;
}

function parseServerControl(text) {
  if (!text.startsWith("{")) {
    return null;
  }
  try {
    const message = JSON.parse(text);
    return message && typeof message === "object" ? message : null;
  } catch {
    return null;
  }
}

async function dataToText(data) {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof Blob) {
    return data.text();
  }
  return new TextDecoder().decode(data);
}

async function handleServerMessage(data) {
  const text = await dataToText(data);
  const control = parseServerControl(text);
  if (control && handleServerControl(control)) {
    return;
  }
  terminal.write(text);
}

function markTyping() {
  if (!typing) {
    typing = true;
    sendPresence();
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    typing = false;
    sendPresence();
  }, 900);
}


function fileApiUrl(endpoint, params = {}) {
  const url = new URL(endpoint, window.location.href);
  url.searchParams.set("token", joinToken());
  url.searchParams.set("client", clientId);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

function languageForFile(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".ts") || lower.endsWith(".tsx")) return javascript({ typescript: lower.endsWith(".ts") || lower.endsWith(".tsx") });
  if (lower.endsWith(".json")) return jsonLanguage();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return markdown();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return html();
  if (lower.endsWith(".css")) return css();
  if (lower.endsWith(".py")) return python();
  return null;
}

function renderFileTree(nodes, parent) {
  for (const node of nodes) {
    if (node.type === "directory") {
      const details = document.createElement("details");
      details.open = true;
      const summary = document.createElement("summary");
      summary.textContent = "📁 " + node.name;
      details.append(summary);
      const children = document.createElement("div");
      children.className = "file-tree-children";
      renderFileTree(node.children ?? [], children);
      details.append(children);
      parent.append(details);
      continue;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "file-tree-file";
    button.textContent = "📄 " + node.name;
    button.title = node.path;
    button.addEventListener("click", () => void openFile(node.path));
    parent.append(button);
  }
}

async function loadFiles() {
  if (!clientId || !joinToken()) return;
  fileTreeElement.replaceChildren();
  const loading = document.createElement("span");
  loading.className = "file-panel-muted";
  loading.textContent = "Loading files…";
  fileTreeElement.append(loading);
  try {
    const response = await fetch(fileApiUrl("/api/files"));
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "Could not list files");
    fileCwdElement.textContent = payload.cwd;
    fileTreeElement.replaceChildren();
    renderFileTree(payload.tree ?? [], fileTreeElement);
    if (!payload.tree?.length) {
      const empty = document.createElement("span");
      empty.className = "file-panel-muted";
      empty.textContent = "No readable files here yet.";
      fileTreeElement.append(empty);
    }
  } catch (error) {
    fileTreeElement.replaceChildren();
    const failure = document.createElement("span");
    failure.className = "file-panel-error";
    failure.textContent = error.message;
    fileTreeElement.append(failure);
  }
}

async function openFile(filePath, broadcast = true) {
  if (!clientId || !joinToken()) return;
  filePanel.dataset.open = "true"; fileViewer.dataset.visible = "true"; fileNameElement.textContent = filePath; fileChangedBanner.hidden = true;
  fileEditorElement.replaceChildren(); const loading = document.createElement("span"); loading.className = "file-panel-muted"; loading.textContent = "Syncing…"; fileEditorElement.append(loading);
  try {
    const response = await fetch(fileApiUrl("/api/file", { path: filePath })); const payload = await response.json(); if (!response.ok) throw new Error(payload.error ?? "Could not open file");
    if (fileEditor) { fileEditor.destroy(); fileEditor = undefined; } collabProvider?.destroy();
    const collabUrl = new URL("/collab", window.location.href); collabUrl.protocol = window.location.protocol === "https:" ? "wss:" : "ws:"; collabUrl.searchParams.set("token", joinToken()); collabUrl.searchParams.set("client", clientId);
    collabDoc = new Y.Doc(); collabProvider = new HocuspocusProvider({ url: collabUrl.toString(), name: "pairterm-file:" + filePath, document: collabDoc, token: joinToken() });
    collabProvider.awareness.setLocalStateField("user", { name: identity.name, color: identity.color });
    const extensions = [oneDark, EditorView.lineWrapping, yCollab(collabDoc.getText("content"), collabProvider.awareness)]; if (!getSelf()?.canControl) extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false));
    const language = languageForFile(filePath); if (language) extensions.push(language);
    const renderEditor = () => { fileEditorElement.replaceChildren(); fileEditor = new EditorView({ state: EditorState.create({ doc: collabDoc.getText("content").toString(), extensions }), parent: fileEditorElement }); };
    collabProvider.on("synced", () => { if (!fileEditor) renderEditor(); }); if (collabProvider.synced) renderEditor(); currentFilePath = filePath; diskSnapshot = payload.content;
    if (broadcast) sendControl({ type: "open-file", path: filePath });
  } catch (error) { fileEditorElement.replaceChildren(); const failure = document.createElement("span"); failure.className = "file-panel-error"; failure.textContent = error.message; fileEditorElement.append(failure); }
}

function closeFile() {
  collabProvider?.destroy(); collabProvider = undefined;
  if (fileEditor) {
    fileEditor.destroy();
    fileEditor = undefined;
  }
  currentFilePath = undefined;
  fileViewer.dataset.visible = "false";
  fileEditorElement.replaceChildren();
}

function connect(token) {
  identity = loadIdentity();
  const websocketUrl = new URL("/ws", window.location.href);
  websocketUrl.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  websocketUrl.searchParams.set("token", token);

  setStatus("Connecting", "connecting");
  socket = new WebSocket(websocketUrl);
  socket.addEventListener("open", () => {
    setStatus("Connected", "connected");
    sendPresence();
    scheduleFit();
  });
  socket.addEventListener("message", (event) => {
    void handleServerMessage(event.data);
  });
  socket.addEventListener("close", (event) => {
    typing = false;
    clearTimeout(typingTimer);
    setInputEnabled(false);
    setControlStatus("Disconnected", "viewer");
    requestControlButton.disabled = true;
    setStatus("Disconnected", "disconnected");
    terminal.writeln(`\r\n\x1b[33mConnection closed (${event.code}). Refresh the invite link to reconnect.\x1b[0m`);
  });
  socket.addEventListener("error", () => {
    setStatus("Connection failed", "disconnected");
  });
}

terminal.onData((data) => {
  if (canControl && socket?.readyState === WebSocket.OPEN) {
    socket.send(data);
    markTyping();
  }
});

requestControlButton.addEventListener("click", () => {
  sendControl({ type: "control-request" });
});

function setWorkspaceSplit(percent = 50) {
  const clamped = Math.max(25, Math.min(75, percent));
  workspaceElement.style.gridTemplateColumns = "minmax(0, " + clamped + "fr) 6px minmax(0, " + (100 - clamped) + "fr)";
}

filePanelToggle.addEventListener("click", () => {
  filePanel.dataset.open = filePanel.dataset.open !== "true" ? "true" : "false";
  if (filePanel.dataset.open === "true") { setWorkspaceSplit(50); void loadFiles(); }
  else workspaceElement.style.gridTemplateColumns = "minmax(0, 1fr)";
});

let draggingWorkspace = false;
workspaceDivider.addEventListener("pointerdown", (event) => {
  if (filePanel.dataset.open !== "true") return;
  draggingWorkspace = true; workspaceDivider.setPointerCapture(event.pointerId); workspaceElement.classList.add("is-resizing");
});
workspaceDivider.addEventListener("pointermove", (event) => {
  if (!draggingWorkspace) return;
  const bounds = workspaceElement.getBoundingClientRect();
  setWorkspaceSplit(((event.clientX - bounds.left) / bounds.width) * 100);
});
workspaceDivider.addEventListener("pointerup", (event) => {
  draggingWorkspace = false; workspaceDivider.releasePointerCapture(event.pointerId); workspaceElement.classList.remove("is-resizing");
});

closeFilePanelButton.addEventListener("click", () => { filePanel.dataset.open = "false"; workspaceElement.style.gridTemplateColumns = "minmax(0, 1fr)"; });
closeFileViewerButton.addEventListener("click", closeFile);

const resizeObserver = new ResizeObserver(scheduleFit);
resizeObserver.observe(terminalElement);
window.addEventListener("resize", scheduleFit);

let initialToken = joinToken();
window.addEventListener("hashchange", () => {
  if (joinToken() !== initialToken) window.location.reload();
});
const token = initialToken;
inviteElement.textContent = token ? window.location.href : "Open the full invite link printed by the server.";
copyButton.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    copyButton.textContent = "Copied";
    setTimeout(() => {
      copyButton.textContent = "Copy link";
    }, 1_500);
  } catch {
    copyButton.textContent = "Copy unavailable";
  }
});

if (!token) {
  setStatus("Invite link required", "disconnected");
  setControlStatus("Read-only viewer", "viewer");
  requestControlButton.disabled = true;
  terminal.writeln("\x1b[33mMissing join token. Open the full link printed by the PairTerm server.\x1b[0m");
} else {
  connect(token);
}

scheduleFit();
