const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const RAW_DB_URL = process.env.DATABASE_URL || '';

if (!RAW_DB_URL) {
  console.error('ERROR: DATABASE_URL environment variable is not set. Add your Aiven PostgreSQL Service URI to DATABASE_URL.');
  process.exit(1);
}

// Strip sslmode from URL so pg uses our explicit SSL config cleanly with Aiven's certificate
const cleanConnectionString = RAW_DB_URL.replace(/([?&])sslmode=[^&]+(&|$)/, (_, p1, p2) => (p2 === '&' ? p1 : ''));

const pool = new Pool({
  connectionString: cleanConnectionString,
  ssl: { rejectUnauthorized: false }
});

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

async function initDb() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_servers_invite_code ON servers(invite_code)');
  await pool.query('INSERT INTO server_members (server_id, user_id, joined_at) SELECT id, owner_id, created_at FROM servers ON CONFLICT DO NOTHING');
  console.log('Connected to Aiven PostgreSQL and verified schema.');
}

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, engine: 'postgresql' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/state', async (req, res) => {
  try {
    const userId = req.query.userId ? String(req.query.userId) : '';
    const usersRes = await pool.query('SELECT id, name, handle, role, avatar_color AS "avatarColor", initials, status, bio FROM users');
    const serversRes = userId
      ? await pool.query(
          'SELECT s.id, s.name, s.short_name AS "shortName", s.icon_bg AS "iconBg", s.description, s.invite_code AS "inviteCode", s.owner_id AS "ownerId" FROM servers s INNER JOIN server_members sm ON s.id = sm.server_id WHERE sm.user_id = $1',
          [userId]
        )
      : { rows: [] };
    const serverIds = serversRes.rows.map((s) => s.id);
    const channelsRes = serverIds.length
      ? await pool.query('SELECT id, server_id AS "serverId", name, type, category, topic FROM channels WHERE server_id = ANY($1)', [serverIds])
      : { rows: [] };
    const memRes = serverIds.length
      ? await pool.query('SELECT server_id AS "serverId", user_id AS "userId" FROM server_members WHERE server_id = ANY($1)', [serverIds])
      : { rows: [] };
    const serversWithMembers = serversRes.rows.map((s) => ({
      ...s,
      memberIds: memRes.rows.filter((m) => m.serverId === s.id).map((m) => m.userId)
    }));
    const frRes = userId
      ? await pool.query('SELECT id, from_user_id AS "fromUserId", to_user_id AS "toUserId", status, timestamp FROM friend_requests WHERE from_user_id = $1 OR to_user_id = $1', [userId])
      : { rows: [] };
    const dmRes = userId
      ? await pool.query('SELECT id, user1_id, user2_id, last_activity AS "lastActivity" FROM dms WHERE user1_id = $1 OR user2_id = $1', [userId])
      : { rows: [] };
    const channelIds = channelsRes.rows.map((c) => c.id);
    const dmIds = dmRes.rows.map((d) => d.id);
    const msgRes = (channelIds.length || dmIds.length)
      ? await pool.query(
          'SELECT * FROM messages WHERE (channel_id IS NOT NULL AND channel_id = ANY($1)) OR (dm_id IS NOT NULL AND dm_id = ANY($2)) ORDER BY timestamp ASC',
          [channelIds.length ? channelIds : ['__none__'], dmIds.length ? dmIds : ['__none__']]
        )
      : { rows: [] };

    const dms = dmRes.rows.map((d) => ({
      id: d.id,
      participantIds: [d.user1_id, d.user2_id],
      lastActivity: Number(d.lastActivity)
    }));

    const messages = msgRes.rows.map((m) => ({
      id: m.id,
      channelId: m.channel_id,
      dmId: m.dm_id,
      authorId: m.author_id,
      content: m.content,
      timestamp: Number(m.timestamp),
      edited: Boolean(m.edited),
      pinned: Boolean(m.pinned),
      replyToId: m.reply_to_id,
      attachment: m.attachment_json ? JSON.parse(m.attachment_json) : null,
      reactions: m.reactions_json ? JSON.parse(m.reactions_json) : {}
    }));

    res.json({
      users: usersRes.rows.map((u) => ({ ...u, group: 'Core Team', isBot: false })),
      servers: serversWithMembers,
      channels: channelsRes.rows,
      friendRequests: frRes.rows.map((r) => ({ ...r, timestamp: Number(r.timestamp) })),
      dms,
      messages
    });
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
    const existing = await pool.query('SELECT id FROM users WHERE LOWER(handle) = $1', [handle]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: `Username @${handle} is already taken.` });
    }

    const id = uid('u');
    const passwordHash = await bcrypt.hash(password, 10);
    const initials = name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || 'U';
    await pool.query(
      'INSERT INTO users (id, name, handle, password_hash, role, avatar_color, initials, status, bio, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [id, name, handle, passwordHash, 'Nova Member', avatarColor, initials, 'online', 'Member of Nova Ltd.', Date.now()]
    );

    const userRes = await pool.query('SELECT id, name, handle, role, avatar_color AS "avatarColor", initials, status, bio FROM users WHERE id = $1', [id]);
    broadcastSync();
    res.json({ user: { ...userRes.rows[0], group: 'Core Team', isBot: false } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/signin', async (req, res) => {
  try {
    const handle = String(req.body.handle || '').trim().toLowerCase().replace(/^@/, '');
    const password = String(req.body.password || '');
    const rowRes = await pool.query('SELECT * FROM users WHERE LOWER(handle) = $1', [handle]);
    if (rowRes.rows.length === 0) return res.status(404).json({ error: `No account found for @${handle}` });

    const row = rowRes.rows[0];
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
    await pool.query('UPDATE users SET name = $1, status = $2, bio = $3, initials = $4 WHERE id = $5', [name, status, bio, initials, req.params.id]);
    broadcastSync();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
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
    const prefix = String(shortName || 'NV').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 3) || 'NV';
    let inviteCode = '';
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;
      const dup = await pool.query('SELECT id FROM servers WHERE UPPER(invite_code) = $1', [candidate]);
      if (dup.rows.length === 0) {
        inviteCode = candidate;
        break;
      }
    }
    if (!inviteCode) inviteCode = `${prefix}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
    await pool.query(
      'INSERT INTO servers (id, name, short_name, icon_bg, description, invite_code, owner_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [srvId, name, shortName, iconBg || '#2563EB', description || '', inviteCode, ownerId, Date.now()]
    );
    await pool.query(
      'INSERT INTO server_members (server_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [srvId, ownerId, Date.now()]
    );
    const chId = uid('ch');
    await pool.query(
      'INSERT INTO channels (id, server_id, name, type, category, topic, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [chId, srvId, 'general', 'text', 'GENERAL', `Welcome to ${name}!`, Date.now()]
    );
    broadcastSync();
    res.json({ serverId: srvId, channelId: chId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/servers/:id', async (req, res) => {
  try {
    const userId = req.query.userId ? String(req.query.userId) : '';
    const srvRes = await pool.query('SELECT owner_id FROM servers WHERE id = $1', [req.params.id]);
    if (srvRes.rows.length === 0) return res.status(404).json({ error: 'Server not found' });
    if (userId && srvRes.rows[0].owner_id !== userId) {
      return res.status(403).json({ error: 'Only the server owner can delete this server.' });
    }
    await pool.query('DELETE FROM servers WHERE id = $1', [req.params.id]);
    broadcastSync();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers/join', async (req, res) => {
  try {
    const code = String(req.body.inviteCode || '').trim().toUpperCase();
    const userId = String(req.body.userId || '').trim();
    if (!userId) return res.status(400).json({ error: 'Please sign in first to join a server.' });
    const srvRes = await pool.query('SELECT id, name FROM servers WHERE UPPER(invite_code) = $1', [code]);
    if (srvRes.rows.length === 0) return res.status(404).json({ error: `No workspace found for code ${code}` });
    const srv = srvRes.rows[0];
    await pool.query('INSERT INTO server_members (server_id, user_id, joined_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [srv.id, userId, Date.now()]);
    const fullSrvRes = await pool.query('SELECT id, name, short_name AS "shortName", icon_bg AS "iconBg", description, invite_code AS "inviteCode", owner_id AS "ownerId" FROM servers WHERE id = $1', [srv.id]);
    const chRes = await pool.query('SELECT id FROM channels WHERE server_id = $1 AND type = $2 ORDER BY created_at ASC LIMIT 1', [srv.id, 'text']);
    broadcastSync();
    res.json({ serverId: srv.id, name: srv.name, channelId: chRes.rows[0] ? chRes.rows[0].id : null, server: fullSrvRes.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/channels', async (req, res) => {
  try {
    const { serverId, name, type, category, topic } = req.body;
    const chId = uid('ch');
    await pool.query(
      'INSERT INTO channels (id, server_id, name, type, category, topic, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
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
    const existingRes = await pool.query(
      'SELECT * FROM friend_requests WHERE (from_user_id = $1 AND to_user_id = $2) OR (from_user_id = $2 AND to_user_id = $1)',
      [fromUserId, toUserId]
    );
    if (existingRes.rows.length > 0) {
      const existing = existingRes.rows[0];
      if (existing.status === 'pending' && existing.from_user_id === toUserId) {
        await pool.query('UPDATE friend_requests SET status = $1 WHERE id = $2', ['accepted', existing.id]);
        broadcastSync();
        return res.json({ status: 'accepted', id: existing.id });
      }
      return res.json({ status: existing.status, id: existing.id });
    }
    const id = uid('fr');
    await pool.query(
      'INSERT INTO friend_requests (id, from_user_id, to_user_id, status, timestamp) VALUES ($1, $2, $3, $4, $5)',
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
      await pool.query('UPDATE friend_requests SET status = $1 WHERE id = $2', ['accepted', reqId]);
    } else {
      await pool.query('DELETE FROM friend_requests WHERE id = $1', [reqId]);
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
    const friendRes = await pool.query(
      'SELECT id FROM friend_requests WHERE status = $1 AND ((from_user_id = $2 AND to_user_id = $3) OR (from_user_id = $3 AND to_user_id = $2))',
      ['accepted', user1Id, user2Id]
    );
    if (friendRes.rows.length === 0) return res.status(403).json({ error: 'You must be friends first to DM.' });

    const existingRes = await pool.query(
      'SELECT id FROM dms WHERE (user1_id = $1 AND user2_id = $2) OR (user1_id = $2 AND user2_id = $1)',
      [user1Id, user2Id]
    );
    if (existingRes.rows.length > 0) return res.json({ id: existingRes.rows[0].id });

    const id = uid('dm');
    await pool.query('INSERT INTO dms (id, user1_id, user2_id, last_activity) VALUES ($1, $2, $3, $4)', [id, user1Id, user2Id, Date.now()]);
    broadcastSync();
    res.json({ id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/messages', async (req, res) => {
  try {
    const { channelId, dmId, authorId, content, replyToId, attachment } = req.body;
    const hasFriendRes = await pool.query(
      'SELECT id FROM friend_requests WHERE status = $1 AND (from_user_id = $2 OR to_user_id = $2)',
      ['accepted', authorId]
    );
    if (hasFriendRes.rows.length === 0) return res.status(403).json({ error: 'Add at least 1 friend before chatting.' });

    const id = uid('m');
    await pool.query(
      'INSERT INTO messages (id, channel_id, dm_id, author_id, content, timestamp, edited, pinned, reply_to_id, attachment_json, reactions_json) VALUES ($1, $2, $3, $4, $5, $6, FALSE, FALSE, $7, $8, $9)',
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
    await pool.query(
      'UPDATE messages SET content = $1, edited = $2, pinned = $3, reactions_json = $4 WHERE id = $5',
      [content, Boolean(edited), Boolean(pinned), JSON.stringify(reactions || {}), req.params.id]
    );
    broadcastSync();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/messages/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM messages WHERE id = $1', [req.params.id]);
    broadcastSync();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

initDb().then(() => {
  server.listen(PORT, () => {
    console.log(`NovaChat + Aiven PostgreSQL running on http://localhost:${PORT}`);
  });
}).catch((err) => {
  console.error('Failed to connect to Aiven PostgreSQL:', err);
  process.exit(1);
});
