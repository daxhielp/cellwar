# CELL WAR ⚡

A real-time multiplayer classroom quiz platform with a physics-based voting visualizer.

## How it works

1. Teacher goes to `/` → creates a quiz with questions and answer choices
2. A unique 6-character session code is generated
3. Teacher opens `/host?session=CODE` on the projector
4. Students go to `/join/CODE` on their phones → enter their name
5. Host advances through questions — each has a 30-second timer
6. Students vote once per question; the host screen shows live physics circles growing with votes
7. When time's up, the winning circle hunts and absorbs the others, then fills the screen
8. After all questions, a stats screen shows the leaderboard and game highlights

## Local Setup

```bash
npm install
npm run dev
```

Open `http://localhost:3000` to create a quiz session.

## Demo Mode

Add `?demo=true` to the host URL to enable a bot that sends random votes every 2 seconds:

```
/host?session=CODE&demo=true
```

Useful for testing the physics visualization without students.

## Deployment

### Railway (recommended)

1. Push to GitHub: `git push origin main`
2. Go to [railway.app](https://railway.app) → New Project → Deploy from GitHub repo
3. Select your repo — Railway auto-detects Node.js via `railway.json`
4. Get the public URL from the Railway dashboard
5. Share `/join/CODE` with students using your Railway URL

### Render (alternative)

1. Go to [render.com](https://render.com) → New Web Service → Connect GitHub repo
2. Build command: `npm install`
3. Start command: `node server.js`
4. Deploy → copy the public URL

## Tech Stack

- **Backend**: Node.js, Express 4, Socket.IO 4
- **Physics**: Matter.js 0.19 (CDN)
- **Frontend**: Vanilla HTML/CSS/JS — no framework
- **Fonts**: Orbitron + Inter (Google Fonts)
- **State**: In-memory (no database needed)
- **Deployment**: Railway or Render
