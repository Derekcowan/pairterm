# PairTerm

<p align="center"><img src="assets/pairterm-logo.svg" alt="PairTerm pear and terminal logo" width="420"></p>

> Pair programming, pear-shaped.

**Pair on a real terminal, agent session, and codebase with anyone, on any device, with just a link.**

![PairTerm demo: two browsers sharing one terminal, an agent writing a file, and tandem editing with named cursors](docs/demo.gif)

PairTerm gives a host and collaborators one shared terminal, agent session, and codebase. Collaborators can watch from any browser, open the live file tree, and edit together when the host grants control.

## Install

Requirements: Node.js 22+, tmux, and npm.

    git clone https://github.com/Derekcowan/pairterm.git
    cd pairterm
    npm i
    npm start

The server prints an invite URL. Open that exact URL in a browser.

For another device on the same LAN:

    HOST=0.0.0.0 npm start

To keep the invite token stable across restarts, set `PAIRTERM_TOKEN`:

    PAIRTERM_TOKEN=my-room-token npm start

## Share across networks

Install [cloudflared](https://developers.cloudflare.com/tunnel/downloads/), then keep PairTerm running in one terminal and start a Quick Tunnel in another:

    HOST=127.0.0.1 PAIRTERM_TOKEN=my-room-token npm start
    cloudflared tunnel --protocol http2 --url http://127.0.0.1:7700

Cloudflared prints a URL such as `https://words.trycloudflare.com`. Append `#my-room-token` and share the complete link. Keep both processes running.

## Security model

PairTerm protects each room with a join token in the URL fragment. The first connected person is the host; everyone else is read-only by default. A viewer requests control, the host grants it, and the server enforces the grant for terminal and editor input. There are no accounts or stored identities, so share invite links only with people you trust.

## Use cases

- Pairing on agent sessions with Codex or Claude Code
- Onboarding a teammate into a real project
- Teaching and workshops with up to 20 read-only viewers
- Remote interviews and live coding
- Incident response and remote troubleshooting

## Test with a second user

1. Open the invite URL on a second device or incognito window.
2. Choose a different display name.
3. Confirm both people see the same terminal and presence bar.
4. Request control from the second browser and grant it from the host.
5. Open **Files**, create a file in the terminal, and open it in both browsers.

For invite links that pre-name a viewer, append URL parameters such as `?name=Alex&color=%2338bdf8` before the `#token` fragment.

## License

[![MIT License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

MIT licensed.
