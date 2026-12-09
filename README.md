# NovaChat (Full-Stack with Real SQLite Database)

A lightweight, private, Discord-like chat app for **Nova Ltd.** with a real **SQLite** database (`novachat.db`), **Express** REST API, **bcryptjs** password hashing, and **WebSocket** real-time updates.

## Run Locally in 3 Steps

1. Install dependencies:
   ```bash
   npm install
   ```
2. Start the server:
   ```bash
   npm start
   ```
3. Open your browser to `http://localhost:3000`.

## Publish Online (Free / Low-Cost)

Because this version runs a real Node.js + SQLite server, deploy it to any Node hosting platform with persistent storage (instead of static-only hosting):

- **Render.com / Railway.app / Fly.io:**
  1. Push this folder to a GitHub repository.
  2. Create a new **Web Service** connected to your repo.
  3. Set Build Command: `npm install` and Start Command: `npm start`.
  4. Attach a persistent disk mounted at `/data` and set `DB_PATH=/data/novachat.db` so your SQLite database persists across deploys.
