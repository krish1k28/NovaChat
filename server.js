const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'novachat.db');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function broadcastSync() {
  const payload = JSON.stringify({ type: 'sync', ts: Date.now() });
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(payload);
  });
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

let db;

async function initDb() {
  db = await open({ filename: DB_PATH, driver: sqlite3.Database });
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await db.exec(schema);
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, engine: 'sqlite', dbPath: path.basename(DB_PATH) });
});

app.get('/api/state', async (req, res) => {
  try {
    const users = await db.all('SELECT id, name, handle, role, avatar_color AS avatarColor, initials, status, bio FROM users');
    const servers = await db.all('SELECT id, name, short_name AS shortName, icon_bg AS iconBg, description, invite_code AS inviteCode, owner_id AS ownerId FROM servers');
    const channels = await db.all('SELECT id, server_id AS serverId, name, type, category, topic FROM channels');
    const frRows = await db.all('SELECT id, from_user_id AS fromUserId, to_user_id AS toUserId, status, timestamp FROM friend_requests');
    const dmRows = await db.all('SELECT id, user1_id, user2_id, last_activity AS lastActivity FROM dms');
    const msgRows = await db.all('SELECT * FROM messages ORDER BY timestamp ASC');

    const dms = dmRows.map((d) => ({
      id: d.id,
      participantIds: [d.user1_id, d.user2_id],
      lastActivity: d.lastActivity
    }));

    const messages = msgRows.map((m) => ({
      id: m.id,
      channelId: m.channel_id,
      dmId: m.dm_id,
      authorId: m.author_id,
      content: m.content,
      timestamp: m.timestamp,
      edited: Boolean(m.edited),
      pinned: Boolean(m.pinned),
      replyToId: m.reply_to_id,
      attachment: m.attachment_json ? JSON.parse(m.attachment_json) : null,
      reactions: m.reactions_json ? JSON.parse(m.reactions_json) : {}
    }));

    res.json({ users: users.map((u) => ({ ...u, group: 'Core Team', isBot: false })), servers, channels, friendRequests: frRows, dms, messages });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/signup', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const handle = String(req.body.handle || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    const password = String(req.body.password || '');
    const avatarColor = String(req.body.avatarColor || '#2563EB');

    if (!name || !handle || password.length < 4) {
      return res.status(400).json({ error: 'Name, username, and password (4+ chars) are required.' });
    }
    const existing = await db.get('SELECT id FROM users WHERE LOWER(handle) = ?', [handle]);
    if (existing) {
      return res.status(409).json({ error: `Username @${handle} is already taken.` });
    }

    const id = uid('u');
    const passwordHash = await bcrypt.hash(password, 10);
    const initials = name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || 'U';
    await db.run(
      'INSERT INTO users (id, name, handle, password_hash, role, avatar_color, initials, status, bio, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, name, handle, passwordHash, 'Nova Member', avatarColor, initials, 'online', 'Member of Nova Ltd.', Date.now()]
    );

    const user = await db.get('SELECT id, name, handle, role, avatar_color AS avatarColor, initials, status, bio FROM users WHERE id = ?', [id]);
    broadcastSync();
    res.json({ user: { ...user, group: 'Core Team', isBot: false } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/signin', async (req, res) => {
  try {
    const handle = String(req.body.handle || '').trim().toLowerCase().replace(/^@/, '');
    const password = String(req.body.password || '');
    const row = await db.get('SELECT * FROM users WHERE LOWER(handle) = ?', [handle]);
    if (!row) return res.status(404).json({ error: `No account found for @${handle}` });

    const valid = await bcrypt.compare(password, row.password_hash);
    if (!valid) return res.status(401).json({ error: 'Incorrect password' });

    res.json({
      user: {
        id: row.id, name: row.name, handle: row.handle, role: row.role,
        avatarColor: row.avatar_color, initials: row.initials, status: row.status, bio: row.bio,
        group: 'Core Team', isBot: false
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/users/:id', async (req, res) => {
  try {
    const { name, status, bio, initials } = req.body;
    await db.run('UPDATE users SET name = ?, status = ?, bio = ?, initials = ? WHERE id = ?', [name, status, bio, initials, req.params.id]);
    broadcastSync();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers', async (req, res) => {
  try {
    const { name, shortName, iconBg, description, ownerId } = req.body;
    const srvId = uid('srv');
    const inviteCode = `${shortName}-${Math.floor(1000 + Math.random() * 9000)}`;
    await db.run(
      'INSERT INTO servers (id, name, short_name, icon_bg, description, invite_code, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [srvId, name, shortName, iconBg || '#2563EB', description || '', inviteCode, ownerId, Date.now()]
    );
    const chId = uid('ch');
    await db.run(
      'INSERT INTO channels (id, server_id, name, type, category, topic, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [chId, srvId, 'general', 'text', 'GENERAL', `Welcome to ${name}!`, Date.now()]
    );
    broadcastSync();
    res.json({ serverId: srvId, channelId: chId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/channels', async (req, res) => {
  try {
    const { serverId, name, type, category, topic } = req.body;
    const chId = uid('ch');
    await db.run(
      'INSERT INTO channels (id, server_id, name, type, category, topic, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [chId, serverId, name, type || 'text', category || 'CHANNELS', topic || '', Date.now()]
    );
    broadcastSync();
    res.json({ channelId: chId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/friends/request', async (req, res) => {
  try {
    const { fromUserId, toUserId } = req.body;
    if (!fromUserId || !toUserId || fromUserId === toUserId) {
      return res.status(400).json({ error: 'Invalid friend request' });
    }
    const existing = await db.get(
      'SELECT * FROM friend_requests WHERE (from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?)',
      [fromUserId, toUserId, toUserId, fromUserId]
    );
    if (existing) {
      if (existing.status === 'pending' && existing.from_user_id === toUserId) {
        await db.run('UPDATE friend_requests SET status = ? WHERE id = ?', ['accepted', existing.id]);
        broadcastSync();
        return res.json({ status: 'accepted', id: existing.id });
      }
      return res.json({ status: existing.status, id: existing.id });
    }
    const id = uid('fr');
    await db.run(
      'INSERT INTO friend_requests (id, from_user_id, to_user_id, status, timestamp) VALUES (?, ?, ?, ?, ?)',
      [id, fromUserId, toUserId, 'pending', Date.now()]
    );
    broadcastSync();
    res.json({ id, status: 'pending' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/friends/respond', async (req, res) => {
  try {
    const { reqId, action } = req.body;
    if (action === 'accepted') {
      await db.run('UPDATE friend_requests SET status = ? WHERE id = ?', ['accepted', reqId]);
    } else {
      await db.run('DELETE FROM friend_requests WHERE id = ?', [reqId]);
    }
    broadcastSync();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/dms', async (req, res) => {
  try {
    const { user1Id, user2Id } = req.body;
    const friend = await db.get(
      'SELECT id FROM friend_requests WHERE status = ? AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))',
      ['accepted', user1Id, user2Id, user2Id, user1Id]
    );
    if (!friend) return res.status(403).json({ error: 'You must be friends first to DM.' });

    const existing = await db.get(
      'SELECT id FROM dms WHERE (user1_id = ? AND user2_id = ?) OR (user1_id = ? AND user2_id = ?)',
      [user1Id, user2Id, user2Id, user1Id]
    );
    if (existing) return res.json({ id: existing.id });

    const id = uid('dm');
    await db.run('INSERT INTO dms (id, user1_id, user2_id, last_activity) VALUES (?, ?, ?, ?)', [id, user1Id, user2Id, Date.now()]);
    broadcastSync();
    res.json({ id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/messages', async (req, res) => {
  try {
    const { channelId, dmId, authorId, content, replyToId, attachment } = req.body;
    const hasFriend = await db.get(
      'SELECT id FROM friend_requests WHERE status = ? AND (from_user_id = ? OR to_user_id = ?)',
      ['accepted', authorId, authorId]
    );
    if (!hasFriend) return res.status(403).json({ error: 'Add at least 1 friend before chatting.' });

    const id = uid('m');
    await db.run(
      'INSERT INTO messages (id, channel_id, dm_id, author_id, content, timestamp, edited, pinned, reply_to_id, attachment_json, reactions_json) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)',
      [id, channelId || null, dmId || null, authorId, content || '', Date.now(), replyToId || null, attachment ? JSON.stringify(attachment) : null, '{}']
    );
    broadcastSync();
    res.json({ id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/messages/:id', async (req, res) => {
  try {
    const { content, edited, pinned, reactions } = req.body;
    await db.run(
      'UPDATE messages SET content = ?, edited = ?, pinned = ?, reactions_json = ? WHERE id = ?',
      [content, edited ? 1 : 0, pinned ? 1 : 0, JSON.stringify(reactions || {}), req.params.id]
    );
    broadcastSync();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/messages/:id', async (req, res) => {
  try {
    await db.run('DELETE FROM messages WHERE id = ?', [req.params.id]);
    broadcastSync();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

initDb().then(() => {
  server.listen(PORT, () => {
    console.log(`NovaChat server + SQLite DB running on http://localhost:${PORT}`);
  });
}).catch((err) => {
  console.error('Failed to initialize SQLite database:', err);
  process.exit(1);
});
