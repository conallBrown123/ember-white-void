# EMBER — White Void (v4)

A minimalist, side-view 2D elemental-bending browser game featuring articulated stick-figure martial arts, stylized procedural elemental physics (`ScalarField` Fire/Water/Ice/Lava, chiseled rigid Earth, bounded `32×14` Air velocity field, seeded Lightning discharges), and optional authoritative WebSocket PvP duels.

## Play Online (Free)
- **Live Game + Online 1v1 Duels (Render):** Open `https://ember-white-void.onrender.com/` (free tier may take ~30–60s to wake up when idle).
- **Fast Static Mirror (GitHub Pages, auto-connects Duel to Render):** Open `https://conallbrown123.github.io/ember-white-void/`.
- **iPhone / iPad:** Open either link in Safari and tap **Share → Add to Home Screen** to launch full-screen in landscape.

## Controls
- **Touch (Landscape first):** Left pad (`◀ ▶ JUMP`), right pad (ability buttons, `5` on Earth, `4` on Fire/Lightning/Water/Ice/Lava/Air).
- **Desktop Keyboard:**
  - Move: `A` / `D` or `←` / `→` · Jump: `W` / `↑` / `Space`
  - Element: `Q` / `E` · Sub-element: `R`
  - Abilities: `J` / `K` / `L` / `I` / `U` (or `1`–`5`)
  - Aerial Fire combo (**Skyfall Barrage**): `Space → J → K`
  - Slow motion (`0.25×` / `1×`): `T` · Mute: `M`

## Live Multiplayer Duels (Optional)
Run the included zero-dependency Node.js HTTP + WebSocket server locally:

```bash
node server.js 8080
```

Then open `http://localhost:8080` in two browser windows (or deploy the repo to **Render** using the included `render.yaml` Blueprint for a free HTTPS + WSS server). Note: Render free-tier services sleep when idle and take ~30–60s to wake up on the first connection.

## Files
- `index.html` — complete standalone playable v4 game (single file, no build step).
- `server.js` — zero-dependency RFC 6455 WebSocket authoritative duel server (15m lobby expiry, separate private reconnect credentials, ready-up countdown, 60s/120s disconnect pause budget).
- `package.json` & `render.yaml` — deployment config for Node hosts.
