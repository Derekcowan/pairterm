# 🍐 PairTerm

Pair programming, pear-shaped. Share a terminal and an agent session with a link.

PairTerm lets a host share one real terminal session with people on other laptops, phones, or tablets. Everyone sees the same tmux windows; the host controls who can type.

## Run it

Requirements: Node.js 22+, tmux, and npm.

```bash
git clone https://github.com/Derekcowan/pairterm.git
cd pairterm
npm install
npm start
```

The server prints an invite URL containing a one-time-per-process token. Open that exact URL in a browser.

## Share on your LAN

The default server is localhost-only. To let another device on the same network join, restart it with an all-interface bind:

```bash
HOST=0.0.0.0 npm start
```

Open the printed URL using the host computer's LAN address, for example:

```text
http://192.168.1.12:7700/#<token>
```

If the address is unreachable, check that both devices are on the same network and that the host firewall allows TCP port 7700. Some venue Wi-Fi networks isolate clients.

## Share across networks with Cloudflare

If LAN client isolation blocks the connection, use a temporary Cloudflare Quick Tunnel. Quick Tunnels do not require a Cloudflare account or domain.

### 1. Install cloudflared

- macOS: `brew install cloudflared`
- Linux or Windows: use Cloudflare's [cloudflared downloads](https://developers.cloudflare.com/tunnel/downloads/) page.

Verify the install:

```bash
cloudflared --version
```

### 2. Start PairTerm

In the PairTerm project directory, keep the server running in one terminal:

```bash
HOST=127.0.0.1 npm start
```

Copy the token from the URL printed by PairTerm. Do not close this terminal.

### 3. Start the Quick Tunnel

Open a second terminal on the same machine and run:

```bash
cloudflared tunnel --url http://127.0.0.1:7700
```

Wait for cloudflared to print a line containing a URL like:

```text
https://random-words.trycloudflare.com
```

Keep cloudflared running. If you see `ping_group_range`, ICMP proxy, or UDP receive-buffer warnings, those do not stop this HTTP/WebSocket tunnel. If cloudflared exits, retry with `--protocol http2`.

### 4. Create the invite link

Append the PairTerm token after a `#`:

```text
https://random-words.trycloudflare.com/#<pairterm-token>
```

Share that complete URL with the other user. The URL and token change whenever PairTerm restarts or a new Quick Tunnel is created.

## Test with a second user

1. Open the invite URL on a second device or in an incognito window.
2. Choose a different display name when prompted.
3. Confirm both people appear in the presence bar and see the same terminal.
4. The second user clicks **Request control**.
5. The host clicks **Grant**.
6. Type a command from the granted device and confirm both terminals see it.
7. Create another tmux window and test **Jump** and **Follow**.

## Security model

The server generates a random join token at startup. The token is kept in the URL fragment and passed to the WebSocket handshake; connections with a missing or incorrect token are rejected. The first connected user is the host. Other users are read-only until the host grants control, and the server drops input from ungranted clients.

PairTerm is designed for trusted, temporary rooms. It does not provide accounts, persistence, or a full authentication system. Do not share an invite URL with people who should not see the terminal.

## Development

```bash
npm run build
npm run dev
```

The server uses Node.js, `ws`, `node-pty`, and tmux. The browser terminal uses xterm.js and the fit addon. PairTerm is MIT licensed.
