/**
 * MyWeb Chat Server v4
 * Node.js + Socket.IO + MongoDB Atlas + Firebase Cloud Messaging
 * Built for Render (free tier) — no local disk persistence needed.
 *
 * ── Required environment variables (set these in Render's dashboard) ──
 *   MONGO_URI                     → your MongoDB Atlas connection string
 *   FIREBASE_SERVICE_ACCOUNT_JSON → the full contents of firebase-service-account.json, as one line
 *   PORT                          → set automatically by Render, don't set manually
 *
 * Local dev: you can still use a local firebase-service-account.json file instead of the env var.
 */

const express       = require('express');
const http          = require('http');
const { Server }    = require('socket.io');
const cors          = require('cors');
const fs            = require('fs');
const path          = require('path');
const { v4: uuid }  = require('uuid');
const { MongoClient } = require('mongodb');

// ── Config ───────────────────────────────────────────────────
const PORT       = process.env.PORT || 3747;
const MONGO_URI  = process.env.MONGO_URI || '';
const MONGO_DB   = process.env.MONGO_DB_NAME || 'mywebchat';
const DEV_USERS  = ['thegoooddev','jackthedev','distractor51522'];

if (!MONGO_URI) {
  console.error('❌ MONGO_URI environment variable is not set. Set it in Render → Environment.');
  process.exit(1);
}

// ── Firebase Admin (FCM) ─────────────────────────────────────
let admin = null;
let fcmMessaging = null;
const FIREBASE_SERVICE_ACCOUNT_FILE = path.join(__dirname, 'firebase-service-account.json');

try {
  admin = require('firebase-admin');
  let serviceAccount = null;

  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  } else if (fs.existsSync(FIREBASE_SERVICE_ACCOUNT_FILE)) {
    serviceAccount = JSON.parse(fs.readFileSync(FIREBASE_SERVICE_ACCOUNT_FILE, 'utf8'));
  }

  if (serviceAccount) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    fcmMessaging = admin.messaging();
    console.log('🔥 Firebase Admin SDK initialised (FCM ready)');
  } else {
    console.warn('⚠️  No Firebase service account found (set FIREBASE_SERVICE_ACCOUNT_JSON or add a local file) — FCM push disabled.');
    admin = null;
  }
} catch (e) {
  console.warn('⚠️  firebase-admin not installed or init failed — FCM push disabled:', e.message);
  admin = null;
}

// ── MongoDB ──────────────────────────────────────────────────
let mongoClient = null;
let mdb = null;

async function connectMongo() {
  mongoClient = new MongoClient(MONGO_URI);
  await mongoClient.connect();
  mdb = mongoClient.db(MONGO_DB);
  console.log(`🍃 Connected to MongoDB Atlas (db: ${MONGO_DB})`);
}

function stripId(doc) {
  const { _id, ...rest } = doc;
  return rest;
}

// ── In-memory mirror (same shape as before) ───────────────────
let db = { users:{}, friendships:{}, conversations:{}, messages:{}, notifications:{} };
let nt = {};             // { [appwriteId]: { chatUsername, chatDisplayName } }
let fcmTokens = {};      // { [appwriteId]: [token, ...] }

async function loadAll() {
  const [users, friendships, conversations, messages, notifications, ntDoc, fcmDoc] = await Promise.all([
    mdb.collection('users').find({}).toArray(),
    mdb.collection('friendships').find({}).toArray(),
    mdb.collection('conversations').find({}).toArray(),
    mdb.collection('messages').find({}).toArray(),
    mdb.collection('notifications').find({}).toArray(),
    mdb.collection('meta').findOne({ _id:'nametables' }),
    mdb.collection('meta').findOne({ _id:'fcmtokens' }),
  ]);

  users.forEach(u => { db.users[u._id] = stripId(u); });
  friendships.forEach(f => { db.friendships[f._id] = stripId(f); });
  conversations.forEach(c => { db.conversations[c._id] = stripId(c); });
  messages.forEach(m => { db.messages[m._id] = m.list || []; });
  notifications.forEach(n => { db.notifications[n._id] = n.list || []; });
  nt = ntDoc?.data || {};
  fcmTokens = fcmDoc?.data || {};

  console.log(`📦 Loaded: ${users.length} users, ${Object.keys(db.conversations).length} convos, ${Object.keys(nt).length} name overrides, ${Object.keys(fcmTokens).length} FCM-registered users`);
}

// ── Granular save functions (only touch what changed) ─────────
function saveUser(id) {
  mdb?.collection('users').replaceOne({ _id:id }, { _id:id, ...db.users[id] }, { upsert:true })
    .catch(e => console.error('saveUser:', e.message));
}
function saveFriendship(id) {
  mdb?.collection('friendships').replaceOne({ _id:id }, { _id:id, ...db.friendships[id] }, { upsert:true })
    .catch(e => console.error('saveFriendship:', e.message));
}
function deleteFriendshipDb(id) {
  mdb?.collection('friendships').deleteOne({ _id:id })
    .catch(e => console.error('deleteFriendship:', e.message));
}
function saveConversation(id) {
  mdb?.collection('conversations').replaceOne({ _id:id }, { _id:id, ...db.conversations[id] }, { upsert:true })
    .catch(e => console.error('saveConversation:', e.message));
}
function saveMessages(convoId) {
  mdb?.collection('messages').replaceOne({ _id:convoId }, { _id:convoId, list: db.messages[convoId] || [] }, { upsert:true })
    .catch(e => console.error('saveMessages:', e.message));
}
function saveNotifications(uid) {
  mdb?.collection('notifications').replaceOne({ _id:uid }, { _id:uid, list: db.notifications[uid] || [] }, { upsert:true })
    .catch(e => console.error('saveNotifications:', e.message));
}
function saveNt() {
  mdb?.collection('meta').replaceOne({ _id:'nametables' }, { _id:'nametables', data: nt }, { upsert:true })
    .catch(e => console.error('saveNt:', e.message));
}
function saveFcmTokens() {
  mdb?.collection('meta').replaceOne({ _id:'fcmtokens' }, { _id:'fcmtokens', data: fcmTokens }, { upsert:true })
    .catch(e => console.error('saveFcmTokens:', e.message));
}

// ── Helpers ──────────────────────────────────────────────────
const now = () => new Date().toISOString();

function applyNt(u) {
  if(!u) return u;
  const over = nt[u.appwriteId];
  if(!over) return u;
  return {
    ...u,
    username:    over.chatUsername    || u.username,
    displayName: over.chatDisplayName || u.displayName,
    _awUsername:    u.username,
    _awDisplayName: u.displayName,
  };
}

function userPublic(u) {
  if(!u) return null;
  const merged = applyNt(u);
  return {
    appwriteId:  merged.appwriteId,
    username:    merged.username,
    displayName: merged.displayName,
    avatar:      merged.avatar || null,
    online:      userSockets.has(merged.appwriteId),
    awUsername:  u.username,
    awDisplayName: u.displayName,
  };
}

function isDev(username) { return DEV_USERS.includes((username||'').toLowerCase()); }
function getFriendship(a,b){ return Object.values(db.friendships).find(f=>(f.userA===a&&f.userB===b)||(f.userA===b&&f.userB===a)); }

// Send a data-only FCM push (service worker displays it). Safe to call for online users too:
// the page ignores foreground pushes, the service worker shows them only when backgrounded.
function sendFcm(userId, title, body, extra={}) {
  if(!fcmMessaging) return;
  const tokens = fcmTokens[userId] || [];
  if(!tokens.length) return;
  const data = { title:String(title||'MyWeb Chat'), body:String(body||''), type:String(extra.type||''), ref:String(extra.ref||''), notifId:String(extra.notifId||'') };
  fcmMessaging.sendEachForMulticast({
    data,
    webpush: { headers: { Urgency:'high', TTL:'3600' } },
    android: { priority:'high' },
    tokens,
  }).then(res => {
    const bad = new Set();
    res.responses.forEach((r,i)=>{
      if(!r.success){
        const code = r.error?.code;
        if(code==='messaging/registration-token-not-registered' || code==='messaging/invalid-registration-token') bad.add(tokens[i]);
        else console.warn('FCM send failed:', code, r.error?.message);
      }
    });
    if(bad.size){
      fcmTokens[userId] = (fcmTokens[userId]||[]).filter(t=>!bad.has(t));
      saveFcmTokens();
    }
  }).catch(e => console.error('FCM sendEachForMulticast error:', e.message));
}

function pushNotification(userId, type, from, text, ref=null) {
  if(!db.notifications[userId]) db.notifications[userId]=[];
  const n = { id:uuid(), type, from, text, ref, read:false, createdAt:now() };
  db.notifications[userId].unshift(n);
  db.notifications[userId] = db.notifications[userId].slice(0,50);
  saveNotifications(userId);
  emitToUser(userId,'notification',n);
  sendFcm(userId, 'MyWeb Chat', text, { type, ref, notifId:n.id });
  return n;
}

function systemMsg(convoId, text) {
  const msg = { id:uuid(), senderId:'system', senderName:'System', text, type:'system', createdAt:now() };
  if(db.messages[convoId]) db.messages[convoId].push(msg);
  saveMessages(convoId);
  return msg;
}

function enrichConvo(c, forUserId) {
  const out = {...c};
  if(c.type==='dm'){
    const otherId = c.members.find(m=>m!==forUserId);
    const other   = userPublic(db.users[otherId]);
    out.otherUserId = otherId;
    out.displayName  = other?.displayName || 'User';
    out.otherAvatar  = other?.avatar || null;
    out.online       = userSockets.has(otherId);
  }
  out.memberProfiles = (c.members||[]).map(m=>userPublic(db.users[m])).filter(Boolean);
  const msgs = db.messages[c.id]||[];
  out.lastMessage = msgs[msgs.length-1] || null;
  return out;
}

function enrichFriendship(f, forUserId) {
  const otherId = f.userA===forUserId ? f.userB : f.userA;
  return { ...f, otherUser: userPublic(db.users[otherId]) };
}

// ── Presence ─────────────────────────────────────────────────
const onlineSockets = new Map(); // socketId → { userId }
const userSockets   = new Map(); // userId   → Set<socketId>

function emitToUser(userId, event, data) {
  (userSockets.get(userId)||new Set()).forEach(sid => io.to(sid).emit(event,data));
}

function broadcastFriendPresence(userId, event) {
  Object.values(db.friendships)
    .filter(f=>f.status==='accepted'&&(f.userA===userId||f.userB===userId))
    .forEach(f=>{
      const other = f.userA===userId ? f.userB : f.userA;
      emitToUser(other, event, { userId });
    });
}

// ── Express ──────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const io     = new Server(server,{ cors:{origin:'*',methods:['GET','POST']}, maxHttpBufferSize:5e6 });

app.use(cors());
app.use(express.json({ limit:'6mb' }));

app.get('/', (_,res)=>res.json({ ok:true, server:'MyWeb Chat v4', users:Object.keys(db.users).length, fcm: !!fcmMessaging }));

app.post('/api/fcm/register', (req,res)=>{
  const { appwriteId, token } = req.body;
  if(!appwriteId || !token) return res.status(400).json({ error:'Missing fields' });
  if(!db.users[appwriteId]) return res.status(404).json({ error:'User not found' });
  if(!fcmTokens[appwriteId]) fcmTokens[appwriteId] = [];
  if(!fcmTokens[appwriteId].includes(token)) {
    fcmTokens[appwriteId].push(token);
    if(fcmTokens[appwriteId].length > 10) fcmTokens[appwriteId] = fcmTokens[appwriteId].slice(-10);
    saveFcmTokens();
  }
  res.json({ ok: true });
});

app.post('/api/fcm/unregister', (req,res)=>{
  const { appwriteId, token } = req.body;
  if(!appwriteId || !token) return res.status(400).json({ error:'Missing fields' });
  if(fcmTokens[appwriteId]) {
    fcmTokens[appwriteId] = fcmTokens[appwriteId].filter(t => t !== token);
    saveFcmTokens();
  }
  res.json({ ok: true });
});

// Send a test push to ONE of the caller's own tokens (used by the "enable notifications" button)
app.post('/api/fcm/test', async (req,res)=>{
  const { appwriteId, token } = req.body || {};
  if(!fcmMessaging) return res.status(503).json({ error:'FCM is not configured on the server (check FIREBASE_SERVICE_ACCOUNT_JSON in Render)' });
  if(!appwriteId || !token || !(fcmTokens[appwriteId]||[]).includes(token)) return res.status(400).json({ error:'Token not registered yet' });
  try {
    await fcmMessaging.send({
      token,
      data: { title:'MyWeb Chat', body:'✅ Test notification — push is working', type:'test', ref:'', notifId:'' },
      webpush: { headers: { Urgency:'high', TTL:'600' } },
      android: { priority:'high' },
    });
    res.json({ ok:true });
  } catch(e) {
    console.error('FCM test failed:', e.code, e.message);
    res.status(500).json({ error: e.code || e.message });
  }
});

app.post('/api/profile/sync', (req,res)=>{
  const { appwriteId, username, displayName } = req.body;
  if(!appwriteId||!username) return res.status(400).json({ error:'Missing fields' });
  if(!db.users[appwriteId]){
    db.users[appwriteId] = { appwriteId, username:username.toLowerCase(), displayName, avatar:null, createdAt:now() };
  } else {
    db.users[appwriteId].displayName = displayName || db.users[appwriteId].displayName;
  }
  saveUser(appwriteId);
  const pub = userPublic(db.users[appwriteId]);
  res.json({ user:pub, isDev:isDev(pub.username) });
});

// ── Socket.IO ────────────────────────────────────────────────
io.on('connection', socket=>{
  console.log(`🔌 ${socket.id}`);

  socket.on('auth', ({ appwriteId })=>{
    const rawUser = db.users[appwriteId];
    if(!rawUser){ socket.emit('auth_error',{message:'User not found. Please sync first.'}); return; }
    const user = applyNt(rawUser);

    socket.data.userId = appwriteId;
    onlineSockets.set(socket.id, { userId:appwriteId });
    if(!userSockets.has(appwriteId)) userSockets.set(appwriteId, new Set());
    userSockets.get(appwriteId).add(socket.id);

    Object.values(db.conversations).forEach(c=>{ if(c.members.includes(appwriteId)) socket.join(c.id); });
    broadcastFriendPresence(appwriteId, 'friend_online');

    socket.emit('init',{
      user:      userPublic(rawUser),
      isDev:     isDev(user.username),
      conversations: Object.values(db.conversations).filter(c=>c.members.includes(appwriteId)).map(c=>enrichConvo(c,appwriteId)),
      friendships:   Object.values(db.friendships).filter(f=>f.userA===appwriteId||f.userB===appwriteId).map(f=>enrichFriendship(f,appwriteId)),
      notifications: (db.notifications[appwriteId]||[]).slice(0,30),
    });
    console.log(`✅ ${user.displayName} (@${user.username})`);
  });

  socket.on('update_profile', ({ displayName, avatar })=>{
    const uid = socket.data.userId;
    if(!uid||!db.users[uid]) return;
    if(!nt[uid]) nt[uid]={ chatUsername:db.users[uid].username, chatDisplayName:db.users[uid].displayName };
    if(displayName) { nt[uid].chatDisplayName=displayName; db.users[uid].displayName=displayName; }
    if(avatar!==undefined) db.users[uid].avatar=avatar;
    saveUser(uid); saveNt();
    const pub = userPublic(db.users[uid]);
    Object.values(db.conversations).filter(c=>c.members.includes(uid)).forEach(c=>{
      io.to(c.id).emit('profile_updated', pub);
    });
    socket.emit('profile_updated', pub);
    socket.emit('profile_save_ok', pub);
  });

  socket.on('friend_request', ({ toUsername })=>{
    const fromId = socket.data.userId; if(!fromId) return;
    const target = Object.values(db.users).find(u=>{
      const merged = applyNt(u);
      return merged.username.toLowerCase()===toUsername.toLowerCase();
    });
    if(!target){ socket.emit('error',{message:`User @${toUsername} not found.`}); return; }
    if(target.appwriteId===fromId){ socket.emit('error',{message:"Can't add yourself."}); return; }
    if(getFriendship(fromId,target.appwriteId)){ socket.emit('error',{message:'Already friends or request pending.'}); return; }
    const f = { id:uuid(), userA:fromId, userB:target.appwriteId, status:'pending', createdAt:now() };
    db.friendships[f.id]=f; saveFriendship(f.id);
    socket.emit('friendship_update', enrichFriendship(f,fromId));
    emitToUser(target.appwriteId,'friendship_update', enrichFriendship(f,target.appwriteId));
    pushNotification(target.appwriteId,'friend_request',fromId,`${userPublic(db.users[fromId]).displayName} sent you a friend request`,f.id);
  });

  socket.on('friend_respond', ({ friendshipId, accept })=>{
    const uid=socket.data.userId; const f=db.friendships[friendshipId];
    if(!f||f.userB!==uid) return;
    if(accept){
      f.status='accepted'; saveFriendship(friendshipId);
      socket.emit('friendship_update', enrichFriendship(f,uid));
      emitToUser(f.userA,'friendship_update', enrichFriendship(f,f.userA));
      pushNotification(f.userA,'friend_accepted',uid,`${userPublic(db.users[uid]).displayName} accepted your friend request`,f.id);
    } else {
      delete db.friendships[friendshipId]; deleteFriendshipDb(friendshipId);
      socket.emit('friendship_removed',{id:friendshipId});
      emitToUser(f.userA,'friendship_removed',{id:friendshipId});
    }
  });

  socket.on('friend_remove', ({ friendshipId })=>{
    const uid=socket.data.userId; const f=db.friendships[friendshipId];
    if(!f||(f.userA!==uid&&f.userB!==uid)) return;
    const other = f.userA===uid?f.userB:f.userA;
    delete db.friendships[friendshipId]; deleteFriendshipDb(friendshipId);
    socket.emit('friendship_removed',{id:friendshipId});
    emitToUser(other,'friendship_removed',{id:friendshipId});
  });

  socket.on('open_dm', ({ targetUserId })=>{
    const uid=socket.data.userId; if(!uid) return;
    const existing = Object.values(db.conversations).find(c=>c.type==='dm'&&c.members.includes(uid)&&c.members.includes(targetUserId));
    if(existing){ socket.emit('convo_ready', enrichConvo(existing,uid)); return; }
    const target=db.users[targetUserId]; if(!target){ socket.emit('error',{message:'User not found.'}); return; }
    const c = { id:uuid(), type:'dm', name:'', members:[uid,targetUserId], createdBy:uid, createdAt:now() };
    db.conversations[c.id]=c; db.messages[c.id]=[]; saveConversation(c.id); saveMessages(c.id);
    socket.join(c.id);
    (userSockets.get(targetUserId)||new Set()).forEach(sid=>io.sockets.sockets.get(sid)?.join(c.id));
    socket.emit('convo_ready', enrichConvo(c,uid));
    emitToUser(targetUserId,'new_convo', enrichConvo(c,targetUserId));
  });

  socket.on('create_group', ({ name, memberIds })=>{
    const uid=socket.data.userId; if(!uid||!name) return;
    const members=[...new Set([uid,...memberIds])].filter(id=>db.users[id]);
    const c = { id:uuid(), type:'group', name, members, createdBy:uid, avatar:null, createdAt:now() };
    db.conversations[c.id]=c; db.messages[c.id]=[]; saveConversation(c.id); saveMessages(c.id);
    members.forEach(mid=>{
      (userSockets.get(mid)||new Set()).forEach(sid=>io.sockets.sockets.get(sid)?.join(c.id));
      emitToUser(mid,'new_convo', enrichConvo(c,mid));
    });
    io.to(c.id).emit('new_message',{convoId:c.id, message:systemMsg(c.id,`${userPublic(db.users[uid]).displayName} created the group`)});
  });

  socket.on('group_rename', ({ convoId, name })=>{
    const uid=socket.data.userId; const c=db.conversations[convoId];
    if(!c||c.type!=='group'||!c.members.includes(uid)) return;
    c.name=name; saveConversation(convoId);
    io.to(convoId).emit('convo_updated', enrichConvo(c,uid));
    io.to(convoId).emit('new_message',{convoId, message:systemMsg(convoId,`${userPublic(db.users[uid]).displayName} renamed the group to "${name}"`)});
  });

  socket.on('group_add_member', ({ convoId, targetUserId })=>{
    const uid=socket.data.userId; const c=db.conversations[convoId];
    if(!c||c.type!=='group'||!c.members.includes(uid)) return;
    if(c.members.includes(targetUserId)){ socket.emit('error',{message:'Already a member.'}); return; }
    c.members.push(targetUserId); saveConversation(convoId);
    (userSockets.get(targetUserId)||new Set()).forEach(sid=>io.sockets.sockets.get(sid)?.join(convoId));
    io.to(convoId).emit('convo_updated', enrichConvo(c,uid));
    emitToUser(targetUserId,'new_convo', enrichConvo(c,targetUserId));
    io.to(convoId).emit('new_message',{convoId, message:systemMsg(convoId,`${userPublic(db.users[uid]).displayName} added ${userPublic(db.users[targetUserId])?.displayName}`)});
  });

  socket.on('group_remove_member', ({ convoId, targetUserId })=>{
    const uid=socket.data.userId; const c=db.conversations[convoId];
    if(!c||c.type!=='group'||!c.members.includes(uid)) return;
    if(targetUserId!==uid&&c.createdBy!==uid){ socket.emit('error',{message:'Only the creator can remove others.'}); return; }
    c.members=c.members.filter(m=>m!==targetUserId); saveConversation(convoId);
    (userSockets.get(targetUserId)||new Set()).forEach(sid=>io.sockets.sockets.get(sid)?.leave(convoId));
    io.to(convoId).emit('convo_updated', enrichConvo(c,uid));
    emitToUser(targetUserId,'convo_removed',{id:convoId});
    const label = targetUserId===uid ? `${userPublic(db.users[uid]).displayName} left` : `${userPublic(db.users[uid]).displayName} removed ${userPublic(db.users[targetUserId])?.displayName}`;
    io.to(convoId).emit('new_message',{convoId, message:systemMsg(convoId,label)});
  });

  socket.on('group_update_avatar', ({ convoId, avatar })=>{
    const uid=socket.data.userId; const c=db.conversations[convoId];
    if(!c||c.type!=='group'||!c.members.includes(uid)) return;
    c.avatar=avatar; saveConversation(convoId);
    io.to(convoId).emit('convo_updated', enrichConvo(c,uid));
  });

  socket.on('send_message', (data)=>{
    const uid=socket.data.userId; const c=db.conversations[data.convoId];
    if(!uid||!c||!c.members.includes(uid)) return;
    const text = (data.text||'').trim();
    if(!text && data.type!=='image') return;
    const user = userPublic(db.users[uid]);
    const msg = {
      id:         uuid(),
      senderId:   uid,
      senderName: user.displayName,
      senderUser: user.username,
      avatar:     db.users[uid].avatar||null,
      text:       data.type==='image' ? data.text : text,
      type:       data.type==='image' ? 'image' : 'text',
      createdAt:  now(),
    };
    db.messages[data.convoId].push(msg);
    if(db.messages[data.convoId].length>500) db.messages[data.convoId]=db.messages[data.convoId].slice(-500);
    saveMessages(data.convoId);
    io.to(data.convoId).emit('new_message',{convoId:data.convoId, message:msg});
    const preview = (data.type==='image'?'📷 Image':text).slice(0,80);
    c.members.forEach(mid=>{
      if(mid===uid) return;
      if(!userSockets.has(mid)) pushNotification(mid,'message',uid,`${user.displayName}: ${preview}`,data.convoId);
      else sendFcm(mid, c.type==='group' ? `${c.name} · ${user.displayName}` : user.displayName, preview, { type:'message', ref:data.convoId });
    });
  });

  socket.on('get_messages', ({ convoId, limit=60 })=>{
    const uid=socket.data.userId; const c=db.conversations[convoId];
    if(!uid||!c||!c.members.includes(uid)) return;
    const msgs=(db.messages[convoId]||[]).slice(-limit);
    socket.emit('messages',{convoId, messages:msgs});
  });

  socket.on('typing', ({ convoId, isTyping })=>{
    const uid=socket.data.userId; const c=db.conversations[convoId];
    if(!uid||!c||!c.members.includes(uid)) return;
    socket.to(convoId).emit('typing',{convoId, userId:uid, name:userPublic(db.users[uid])?.displayName, isTyping});
  });

  socket.on('mark_notifications_read', ()=>{
    const uid=socket.data.userId; if(!uid) return;
    (db.notifications[uid]||[]).forEach(n=>n.read=true); saveNotifications(uid);
  });

  socket.on('call_invite', ({ targetUserId, convoId, callType, offer, groupCall })=>{
    const uid=socket.data.userId; const user=userPublic(db.users[uid]); if(!uid||!user) return;
    if(groupCall){
      const c=db.conversations[convoId]; if(!c) return;
      c.members.filter(m=>m!==uid).forEach(mid=>{
        emitToUser(mid,'call_invite',{ callId:uuid(), from:uid, fromName:user.displayName, fromAvatar:db.users[uid]?.avatar, convoId, callType, offer, groupCall:true });
      });
    } else {
      emitToUser(targetUserId,'call_invite',{ callId:uuid(), from:uid, fromName:user.displayName, fromAvatar:db.users[uid]?.avatar, convoId, callType, offer });
    }
  });
  socket.on('call_answer',  ({ targetUserId, answer, callId })=>emitToUser(targetUserId,'call_answer',{ from:socket.data.userId, answer, callId }));
  socket.on('call_ice',     ({ targetUserId, candidate })=>emitToUser(targetUserId,'call_ice',{ from:socket.data.userId, candidate }));
  socket.on('call_end',     ({ targetUserId, callId })=>emitToUser(targetUserId,'call_ended',{ from:socket.data.userId, callId }));
  socket.on('call_reject',  ({ targetUserId, callId })=>emitToUser(targetUserId,'call_rejected',{ from:socket.data.userId, callId }));

  socket.on('dev_stats', ()=>{
    const uid=socket.data.userId;
    if(!uid||!isDev(userPublic(db.users[uid])?.username)){ socket.emit('error',{message:'Unauthorized'}); return; }
    const onlineList=[...userSockets.keys()].map(id=>userPublic(db.users[id])?.username||id);
    socket.emit('dev_stats',{
      users:         Object.keys(db.users).length,
      conversations: Object.keys(db.conversations).length,
      totalMessages: Object.values(db.messages).reduce((a,m)=>a+m.length,0),
      online:        userSockets.size,
      friendships:   Object.keys(db.friendships).length,
      uptime:        process.uptime(),
      memory:        process.memoryUsage(),
      onlineUsers:   onlineList,
    });
  });

  socket.on('dev_broadcast', ({ text })=>{
    const uid=socket.data.userId;
    if(!uid||!isDev(userPublic(db.users[uid])?.username)) return;
    io.emit('system_broadcast',{ text, from:userPublic(db.users[uid]).displayName });
  });

  socket.on('dev_delete_message', ({ convoId, messageId })=>{
    const uid=socket.data.userId;
    if(!uid||!isDev(userPublic(db.users[uid])?.username)) return;
    if(db.messages[convoId]){ db.messages[convoId]=db.messages[convoId].filter(m=>m.id!==messageId); saveMessages(convoId); }
    io.to(convoId).emit('message_deleted',{convoId, messageId});
  });

  socket.on('dev_get_users', ()=>{
    const uid=socket.data.userId;
    if(!uid||!isDev(userPublic(db.users[uid])?.username)) return;
    const users=Object.values(db.users).map(u=>({ ...userPublic(u), online:userSockets.has(u.appwriteId), createdAt:u.createdAt }));
    socket.emit('dev_users_list',{users});
  });

  socket.on('dev_edit_user', ({ targetUserId, newUsername, newDisplayName })=>{
    const uid=socket.data.userId;
    if(!uid||!isDev(userPublic(db.users[uid])?.username)){ socket.emit('error',{message:'Unauthorized'}); return; }
    const target=db.users[targetUserId]; if(!target){ socket.emit('error',{message:'User not found'}); return; }
    if(newUsername){
      const taken=Object.values(db.users).find(u=>applyNt(u).username.toLowerCase()===newUsername.toLowerCase()&&u.appwriteId!==targetUserId);
      if(taken){ socket.emit('error',{message:'Username already taken'}); return; }
    }
    if(!nt[targetUserId]) nt[targetUserId]={ chatUsername:target.username, chatDisplayName:target.displayName };
    if(newUsername)     nt[targetUserId].chatUsername    = newUsername.toLowerCase();
    if(newDisplayName)  nt[targetUserId].chatDisplayName = newDisplayName;
    saveNt();
    const pub=userPublic(target);
    socket.emit('dev_edit_user_ok',{user:pub});
    emitToUser(targetUserId,'profile_updated',pub);
    socket.emit('dev_users_list',{users:Object.values(db.users).map(u=>({...userPublic(u),online:userSockets.has(u.appwriteId),createdAt:u.createdAt}))});
  });

  socket.on('disconnect', ()=>{
    const uid=socket.data.userId;
    if(uid){
      userSockets.get(uid)?.delete(socket.id);
      if(!userSockets.get(uid)?.size){ userSockets.delete(uid); broadcastFriendPresence(uid,'friend_offline'); }
    }
    onlineSockets.delete(socket.id);
    console.log(`❌ ${socket.id}`);
  });
});

// ── Bootstrap ────────────────────────────────────────────────
async function main() {
  await connectMongo();
  await loadAll();
  server.listen(PORT, ()=>{
    console.log(`\n🚀 MyWeb Chat Server v4 on port ${PORT}`);
  });
}

main().catch(e => {
  console.error('❌ Failed to start:', e);
  process.exit(1);
});

process.on('SIGINT', async ()=>{
  console.log('\n💾 Flushing to MongoDB before exit…');
  try {
    await Promise.all([
      ...Object.keys(db.users).map(id => mdb.collection('users').replaceOne({_id:id},{_id:id,...db.users[id]},{upsert:true})),
      ...Object.keys(db.friendships).map(id => mdb.collection('friendships').replaceOne({_id:id},{_id:id,...db.friendships[id]},{upsert:true})),
      ...Object.keys(db.conversations).map(id => mdb.collection('conversations').replaceOne({_id:id},{_id:id,...db.conversations[id]},{upsert:true})),
      ...Object.keys(db.messages).map(id => mdb.collection('messages').replaceOne({_id:id},{_id:id,list:db.messages[id]},{upsert:true})),
      ...Object.keys(db.notifications).map(id => mdb.collection('notifications').replaceOne({_id:id},{_id:id,list:db.notifications[id]},{upsert:true})),
      mdb.collection('meta').replaceOne({_id:'nametables'},{_id:'nametables',data:nt},{upsert:true}),
      mdb.collection('meta').replaceOne({_id:'fcmtokens'},{_id:'fcmtokens',data:fcmTokens},{upsert:true}),
    ]);
    console.log('💾 Saved. Bye!');
  } catch(e) {
    console.error('Flush failed:', e.message);
  }
  await mongoClient?.close();
  process.exit(0);
});
