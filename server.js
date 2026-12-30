'use strict';
/**
 * EMBER — White Void v3
 * Zero-dependency HTTP + WebSocket (RFC 6455) authoritative duel server.
 * Usage: node server.js [port]   (default port: 8080)
 *
 * Implements:
 * - Server-owned room identity with 15-minute lobby expiry
 * - Separate public room code vs private scoped reconnectToken (never logged or shared)
 * - Idempotent create/join and exact slot restoration without duplicate players
 * - Ready-up + synchronized 3-2-1 round countdown
 * - Disconnect pause: 60s reconnect window, 120s total budget per player, frozen damage & timer
 * - Single authoritative forfeit & round-scoped hit/damage validation
 * - Full attack choreography relay (phase, origin, direction, charge, seed, castId, roundId)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.argv[2] || process.env.PORT || 8080);
const INDEX_PATH = path.join(__dirname, 'index.html');
const WORLD_W = 1280;
const GROUND_Y = 420;
const STAGE_PAD = 64;
const TICK_MS = 50; // 20 Hz authoritative loop
const LOBBY_TTL_MS = 15 * 60 * 1000;      // 15 minutes
const RECONNECT_WINDOW_MS = 60 * 1000;    // 60 seconds per disconnect
const RECONNECT_BUDGET_MS = 120 * 1000;   // 120 seconds total per player per match
const COUNTDOWN_SEC = 3;
const ROUND_TIME_SEC = 120;
const RESPAWN_TIME_SEC = 2.0;

// Server-authoritative ability specs (finite range, damage budget, cooldown, arrival delay)
const ABILITY_SPEC = {
  // Fire (Skyfall shares signature cd with Lightning Thunder Break)
  strike:      { dmg: 10, range: 132, kbX: 115, delay: 0.08, cd: 0.14, el: 'fire', maxCharge: 0 },
  fire_blast:  { dmg: 22, range: 360, kbX: 280, delay: 0.24, cd: 0.55, el: 'fire', maxCharge: 1.2, chargeBonus: 26 },
  fire_stream: { dmg: 7,  range: 310, kbX: 80,  delay: 0.16, cd: 0.28, el: 'fire', maxCharge: 0, sustained: true },
  flame_sweep: { dmg: 24, range: 148, kbX: 320, delay: 0.20, cd: 0.62, el: 'fire', maxCharge: 0 },
  skyfall:     { dmg: 24, range: 340, kbX: 180, delay: 0.28, cd: 3.5,  el: 'fire', maxCharge: 0, sigGroup: 'fire_lt' },

  // Lightning
  l_strike:    { dmg: 11, range: 140, kbX: 120, delay: 0.08, cd: 0.18, el: 'lightning', maxCharge: 0 },
  l_bolt:      { dmg: 20, range: 480, kbX: 220, delay: 0.16, cd: 0.72, el: 'lightning', maxCharge: 1.2, chargeBonus: 24 },
  l_stream:    { dmg: 7,  range: 340, kbX: 70,  delay: 0.14, cd: 0.38, el: 'lightning', maxCharge: 0, sustained: true },
  l_thunder:   { dmg: 32, range: 440, kbX: 340, delay: 0.36, cd: 3.5,  el: 'lightning', maxCharge: 0, sigGroup: 'fire_lt' },

  // Water
  w_strike:    { dmg: 10, range: 145, kbX: 160, delay: 0.10, cd: 0.20, el: 'water', maxCharge: 0 },
  w_shot:      { dmg: 16, range: 420, kbX: 260, delay: 0.24, cd: 0.58, el: 'water', maxCharge: 1.2, chargeBonus: 20 },
  w_wave:      { dmg: 18, range: 330, kbX: 300, delay: 0.22, cd: 0.68, el: 'water', maxCharge: 0, sustained: true },
  w_geyser:    { dmg: 20, range: 340, kbX: 110, delay: 0.24, cd: 0.85, el: 'water', maxCharge: 0 },

  // Ice
  i_strike:    { dmg: 10, range: 140, kbX: 140, delay: 0.10, cd: 0.22, el: 'ice', maxCharge: 0 },
  i_spear:     { dmg: 18, range: 480, kbX: 240, delay: 0.22, cd: 0.68, el: 'ice', maxCharge: 1.1, chargeBonus: 22 },
  i_ridge:     { dmg: 18, range: 380, kbX: 160, delay: 0.28, cd: 0.92, el: 'ice', maxCharge: 0 },
  i_shatter:   { dmg: 24, range: 360, kbX: 120, delay: 0.38, cd: 1.05, el: 'ice', maxCharge: 0 },

  // Earth (revised 4-power set + strike)
  e_strike:    { dmg: 11, range: 128, kbX: 170, delay: 0.10, cd: 0.22, el: 'earth', maxCharge: 0 },
  e_barrage:   { dmg: 26, range: 520, kbX: 280, delay: 0.42, cd: 1.25, el: 'earth', maxCharge: 0 },
  e_shard:     { dmg: 22, range: 480, kbX: 240, delay: 0.36, cd: 0.78, el: 'earth', maxCharge: 0 },
  e_breaker:   { dmg: 28, range: 420, kbX: 360, delay: 0.42, cd: 1.0,  el: 'earth', maxCharge: 0 },
  e_launch:    { dmg: 24, range: 340, kbX: 120, delay: 0.26, cd: 0.92, el: 'earth', maxCharge: 0 },

  // Lava
  v_strike:    { dmg: 12, range: 140, kbX: 160, delay: 0.10, cd: 0.24, el: 'lava', maxCharge: 0 },
  v_boulder:   { dmg: 24, range: 420, kbX: 300, delay: 0.38, cd: 0.92, el: 'lava', maxCharge: 1.1, chargeBonus: 18 },
  v_flow:      { dmg: 10, range: 310, kbX: 180, delay: 0.22, cd: 0.78, el: 'lava', maxCharge: 0, sustained: true },
  v_erupt:     { dmg: 28, range: 340, kbX: 120, delay: 0.34, cd: 1.15, el: 'lava', maxCharge: 0 },

  // Air (no Flight mode)
  a_strike:    { dmg: 9,  range: 140, kbX: 200, delay: 0.08, cd: 0.18, el: 'air', maxCharge: 0 },
  a_blast:     { dmg: 14, range: 380, kbX: 440, delay: 0.16, cd: 0.42, el: 'air', maxCharge: 1.1, chargeBonus: 10 },
  a_vortex:    { dmg: 6,  range: 340, kbX: 120, delay: 0.20, cd: 0.65, el: 'air', maxCharge: 0, sustained: true },
  a_tornado:   { dmg: 18, range: 380, kbX: 180, delay: 0.32, cd: 1.35, el: 'air', maxCharge: 0 },
};

const rooms = new Map();
const idempotencyCache = new Map(); // requestId -> { code, expiresAt }

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += chars[crypto.randomInt(chars.length)];
  } while (rooms.has(code));
  return code;
}

function makeCred() {
  return 'rc_' + crypto.randomBytes(18).toString('base64url');
}

function safePublicPlayer(p, idx) {
  return {
    slot: idx,
    id: p.publicId,
    x: p.x, y: p.y, vx: p.vx, facing: p.facing,
    element: p.element, hp: p.hp, maxHp: p.maxHp, dead: p.dead,
    connected: p.connected, ready: p.ready,
    reconnectLeftMs: p.connected ? null : Math.max(0, p.reconnectDeadline - Date.now()),
    budgetLeftMs: Math.max(0, p.reconnectBudgetMs),
  };
}

// RFC 6455 helpers
function wsEncodeText(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2); header[0] = 0x81; header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function wsEncodeControl(opcode, payload) {
  const buf = payload || Buffer.alloc(0);
  const header = Buffer.alloc(2); header[0] = 0x80 | opcode; header[1] = buf.length;
  return Buffer.concat([header, buf]);
}

function wsSend(client, obj) {
  if (!client || !client.socket || client.socket.destroyed) return;
  try { client.socket.write(wsEncodeText(JSON.stringify(obj))); } catch (_) {}
}

function wsSendToPlayer(p, obj) {
  if (!p || !p.connected || !p.socket || p.socket.destroyed) return;
  try { p.socket.write(wsEncodeText(JSON.stringify(obj))); } catch (_) {}
}

function broadcast(room, obj) {
  const frame = wsEncodeText(JSON.stringify(obj));
  for (const p of room.players) {
    if (p && p.connected && p.socket && !p.socket.destroyed) {
      try { p.socket.write(frame); } catch (_) {}
    }
  }
}

function sendSnapshot(room) {
  const now = Date.now();
  broadcast(room, {
    type: 'snapshot',
    code: room.code,
    phase: room.phase, // lobby | countdown | active | paused | finished
    roundId: room.roundId,
    roundTimer: Math.max(0, Math.ceil(room.roundTimer)),
    countdown: room.phase === 'countdown' ? Math.max(0, Math.ceil(room.countdownTimer)) : 0,
    expiresAt: room.expiresAt,
    ttlLeftSec: Math.max(0, Math.ceil((room.expiresAt - now) / 1000)),
    scores: room.scores,
    winnerSlot: room.winnerSlot,
    forfeitReason: room.forfeitReason || null,
    players: room.players.map((p, idx) => safePublicPlayer(p, idx)),
  });
}

function makePlayer(slot, cred, element, socket) {
  return {
    slot,
    cred,
    publicId: slot === 0 ? 'P1' : 'P2',
    socket,
    connected: true,
    ready: false,
    disconnectedAt: 0,
    reconnectDeadline: 0,
    reconnectBudgetMs: RECONNECT_BUDGET_MS,
    x: slot === 0 ? 340 : 940,
    y: GROUND_Y,
    vx: 0,
    facing: slot === 0 ? 1 : -1,
    element: typeof element === 'string' ? element : (slot === 0 ? 'fire' : 'water'),
    hp: 100,
    maxHp: 100,
    dead: false,
    respawnTimer: 0,
    cds: {},
    sigCdUntil: 0,
    activeSustained: null,
  };
}

function startCountdown(room, resume) {
  room.pendingHits = []; // Clear old pending attacks before starting/resuming!
  for (const p of room.players) p.activeSustained = null;
  room.phase = 'countdown';
  room.countdownTimer = COUNTDOWN_SEC;
  if (!resume) {
    room.roundId++;
    room.roundTimer = ROUND_TIME_SEC;
    room.winnerSlot = null;
    room.forfeitReason = null;
    room.players.forEach((p, idx) => {
      p.hp = p.maxHp; p.dead = false; p.respawnTimer = 0;
      p.x = idx === 0 ? 340 : 940; p.y = GROUND_Y; p.vx = 0;
      p.facing = idx === 0 ? 1 : -1;
      p.cds = {}; p.sigCdUntil = 0;
    });
  }
  sendSnapshot(room);
}

function finishMatch(room, winnerSlot, reason) {
  if (room.phase === 'finished') return; // Single authoritative forfeit/score guard!
  room.phase = 'finished';
  room.pendingHits = [];
  room.winnerSlot = winnerSlot;
  room.forfeitReason = reason || null;
  if (winnerSlot === 0 || winnerSlot === 1) {
    room.scores[winnerSlot] = (room.scores[winnerSlot] || 0) + 1;
  }
  for (const p of room.players) p.ready = false;
  sendSnapshot(room);
}

function detachSocketFromRooms(cred, keepCode) {
  for (const [code, room] of rooms.entries()) {
    if (code === keepCode) continue;
    const p = room.players.find(pl => pl.cred === cred);
    if (p) {
      if (room.phase === 'lobby' || room.phase === 'finished') {
        room.players = room.players.filter(pl => pl.cred !== cred);
        if (room.players.length === 0) rooms.delete(code);
        else sendSnapshot(room);
      }
    }
  }
}

function handleClientMsg(client, msg) {
  if (!msg || typeof msg.type !== 'string') return;
  const now = Date.now();

  if (msg.type === 'create_room') {
    const reqId = typeof msg.requestId === 'string' ? msg.requestId : null;
    if (reqId && idempotencyCache.has(reqId)) {
      const cached = idempotencyCache.get(reqId);
      const existingRoom = rooms.get(cached.code);
      if (existingRoom && cached.expiresAt > now) {
        const p = existingRoom.players[0];
        if (p && p.cred === cached.cred) {
          p.socket = client.socket; p.connected = true; p.disconnectedAt = 0; p.reconnectDeadline = 0;
          client.cred = p.cred; client.roomCode = existingRoom.code;
          wsSend(client, { type: 'room_joined', code: existingRoom.code, slot: 0, cred: p.cred, phase: existingRoom.phase, expiresAt: existingRoom.expiresAt });
          return sendSnapshot(existingRoom);
        }
      }
    }
    const cred = typeof msg.cred === 'string' && msg.cred.startsWith('rc_') ? msg.cred : makeCred();
    detachSocketFromRooms(cred, null);
    const code = makeRoomCode();
    const room = {
      code,
      createdAt: now,
      expiresAt: now + LOBBY_TTL_MS,
      phase: 'lobby',
      roundId: 0,
      roundTimer: ROUND_TIME_SEC,
      countdownTimer: 0,
      scores: [0, 0],
      winnerSlot: null,
      forfeitReason: null,
      players: [makePlayer(0, cred, msg.element, client.socket)],
      pendingHits: [],
    };
    rooms.set(code, room);
    if (reqId) idempotencyCache.set(reqId, { code, cred, expiresAt: now + 60000 });
    client.cred = cred; client.roomCode = code;
    wsSend(client, { type: 'room_joined', code, slot: 0, cred, phase: room.phase, expiresAt: room.expiresAt });
    sendSnapshot(room);
    return;
  }

  if (msg.type === 'join_room' || msg.type === 'resume_room') {
    const code = String(msg.code || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) {
      return wsSend(client, { type: 'error', code: 'ROOM_NOT_FOUND', message: `Room ${code || '----'} was closed or expired.` });
    }
    if (room.phase === 'lobby' && now > room.expiresAt) {
      rooms.delete(code);
      return wsSend(client, { type: 'error', code: 'ROOM_EXPIRED', message: `Room ${code} expired after 15 minutes.` });
    }

    const reqCred = typeof msg.cred === 'string' && msg.cred.startsWith('rc_') ? msg.cred : null;
    // Exact slot restoration using private reconnect credential (no duplicate players!)
    const existing = reqCred ? room.players.find(p => p.cred === reqCred) : null;
    if (existing) {
      if (existing.socket && existing.socket !== client.socket) {
        try { existing.socket.destroy(); } catch (_) {}
      }
      if (!existing.connected && existing.disconnectedAt) {
        const spent = now - existing.disconnectedAt;
        existing.reconnectBudgetMs = Math.max(0, existing.reconnectBudgetMs - spent);
      }
      existing.socket = client.socket;
      existing.connected = true;
      existing.disconnectedAt = 0;
      existing.reconnectDeadline = 0;
      if (typeof msg.element === 'string') existing.element = msg.element;
      client.cred = existing.cred;
      client.roomCode = code;
      wsSend(client, { type: 'room_joined', code, slot: existing.slot, cred: existing.cred, phase: room.phase, resumed: true, expiresAt: room.expiresAt });
      // If round was paused waiting for this player and both are now connected, resume with countdown!
      if (room.phase === 'paused' && room.players.length === 2 && room.players.every(pl => pl.connected)) {
        startCountdown(room, true);
      } else {
        sendSnapshot(room);
      }
      return;
    }

    if (msg.type === 'resume_room') {
      return wsSend(client, { type: 'error', code: 'SLOT_NOT_FOUND', message: `Could not restore your slot in room ${code}.` });
    }
    if (room.players.length >= 2) {
      return wsSend(client, { type: 'error', code: 'ROOM_FULL', message: `Room ${code} is full (2/2).` });
    }

    const cred = reqCred || makeCred();
    detachSocketFromRooms(cred, code);
    const p = makePlayer(1, cred, msg.element, client.socket);
    room.players.push(p);
    client.cred = cred; client.roomCode = code;
    wsSend(client, { type: 'room_joined', code, slot: 1, cred, phase: room.phase, expiresAt: room.expiresAt });
    sendSnapshot(room);
    return;
  }

  if (msg.type === 'leave_room') {
    const room = rooms.get(client.roomCode);
    if (room) {
      const idx = room.players.findIndex(p => p.cred === client.cred);
      if (idx >= 0) {
        if (room.phase === 'active' || room.phase === 'countdown' || room.phase === 'paused') {
          finishMatch(room, idx === 0 ? 1 : 0, 'opponent_left');
        }
        room.players.splice(idx, 1);
        if (room.players.length === 0) rooms.delete(client.roomCode);
        else {
          room.phase = 'lobby';
          room.players[0].slot = 0;
          room.players[0].publicId = 'P1';
          room.players[0].ready = false;
          sendSnapshot(room);
        }
      }
    }
    client.roomCode = null;
    return;
  }

  if (msg.type === 'ready') {
    const room = rooms.get(client.roomCode);
    if (!room) return;
    const p = room.players.find(pl => pl.cred === client.cred);
    if (!p) return;
    p.ready = !!msg.ready;
    if (typeof msg.element === 'string') p.element = msg.element;
    if ((room.phase === 'lobby' || room.phase === 'finished') && room.players.length === 2 && room.players.every(pl => pl.connected && pl.ready)) {
      startCountdown(room, false);
    } else {
      sendSnapshot(room);
    }
    return;
  }

  if (msg.type === 'state') {
    const room = rooms.get(client.roomCode);
    if (!room || room.phase === 'paused') return;
    const p = room.players.find(pl => pl.cred === client.cred);
    if (!p || p.dead) return;
    p.x = Math.max(STAGE_PAD, Math.min(WORLD_W - STAGE_PAD, Number(msg.x) || p.x));
    p.y = Math.max(80, Math.min(GROUND_Y, Number(msg.y) || p.y));
    p.vx = Math.max(-720, Math.min(720, Number(msg.vx) || 0));
    p.facing = msg.facing < 0 ? -1 : 1;
    if (typeof msg.element === 'string') p.element = msg.element;
    return;
  }

  if (msg.type === 'ability_stop') {
    const room = rooms.get(client.roomCode);
    if (!room) return;
    const p = room.players.find(pl => pl.cred === client.cred);
    if (!p) return;
    p.activeSustained = null;
    room.pendingHits = room.pendingHits.filter(h => !(h.attackerCred === p.cred && h.castId === msg.castId));
    broadcast(room, { type: 'ability', phase: 'release', slot: p.slot, castId: msg.castId, abilityId: msg.abilityId, element: p.element, roundId: room.roundId });
    return;
  }

  if (msg.type === 'ability') {
    const room = rooms.get(client.roomCode);
    if (!room || room.phase !== 'active') return;
    const attacker = room.players.find(pl => pl.cred === client.cred);
    if (!attacker || attacker.dead) return;
    if (msg.roundId !== undefined && Number(msg.roundId) !== room.roundId) return; // Reject stale round actions!

    const spec = ABILITY_SPEC[msg.abilityId];
    if (!spec) return;
    if ((attacker.cds[msg.abilityId] || 0) > now) return;
    if (spec.sigGroup && attacker.sigCdUntil > now) return;

    const charge = spec.maxCharge > 0 ? Math.max(0, Math.min(spec.maxCharge, Number(msg.charge) || 0)) : 0;
    const dir = msg.dir < 0 ? -1 : 1;
    const originX = Math.max(STAGE_PAD, Math.min(WORLD_W - STAGE_PAD, Number(msg.originX) || attacker.x));
    const originY = Math.max(80, Math.min(GROUND_Y, Number(msg.originY) || attacker.y));
    const castId = typeof msg.castId === 'string' ? msg.castId.slice(0, 32) : crypto.randomUUID().slice(0, 12);
    const seed = Number.isFinite(Number(msg.seed)) ? Number(msg.seed) : crypto.randomInt(100000);

    attacker.element = spec.el;
    attacker.facing = dir;
    attacker.cds[msg.abilityId] = now + spec.cd * 1000;
    if (spec.sigGroup) attacker.sigCdUntil = now + spec.cd * 1000;

    // Broadcast full choreography metadata (remote clients simulate locally!)
    broadcast(room, {
      type: 'ability',
      phase: msg.phase || 'start',
      slot: attacker.slot,
      roundId: room.roundId,
      castId,
      element: spec.el,
      abilityId: msg.abilityId,
      originX, originY, dir, charge, seed,
      startedAt: now,
    });

    if (spec.dmg > 0) {
      const dmg = Math.round(spec.dmg + (spec.chargeBonus ? (charge / spec.maxCharge) * spec.chargeBonus : 0));
      room.pendingHits.push({
        castId,
        roundId: room.roundId,
        fireAt: now + spec.delay * 1000,
        attackerCred: attacker.cred,
        attackerSlot: attacker.slot,
        dir, originX, originY,
        dmg,
        spec,
      });
    }
  }
}

// 20 Hz authoritative loop
setInterval(() => {
  const now = Date.now();
  for (const [id, v] of idempotencyCache.entries()) if (v.expiresAt < now) idempotencyCache.delete(id);

  for (const [code, room] of rooms.entries()) {
    // Expire idle lobby rooms after 15 minutes
    if (room.phase === 'lobby' && now > room.expiresAt) {
      broadcast(room, { type: 'error', code: 'ROOM_EXPIRED', message: `Room ${code} expired after 15 minutes.` });
      rooms.delete(code);
      continue;
    }

    // Handle active-round disconnect pause timeout (60s window / 120s budget)
    if (room.phase === 'paused') {
      const discIdx = room.players.findIndex(p => !p.connected);
      if (discIdx >= 0) {
        const disc = room.players[discIdx];
        if (now >= disc.reconnectDeadline) {
          disc.reconnectBudgetMs = 0;
          finishMatch(room, discIdx === 0 ? 1 : 0, 'disconnect_timeout');
        }
      }
      sendSnapshot(room);
      continue;
    }

    if (room.phase === 'countdown') {
      room.countdownTimer -= TICK_MS / 1000;
      if (room.countdownTimer <= 0) {
        room.phase = 'active';
        room.countdownTimer = 0;
      }
      sendSnapshot(room);
      continue;
    }

    if (room.phase === 'active') {
      room.roundTimer -= TICK_MS / 1000;
      if (room.roundTimer <= 0) {
        const [p0, p1] = room.players;
        const win = !p1 ? 0 : p0.hp > p1.hp ? 0 : p1.hp > p0.hp ? 1 : null;
        finishMatch(room, win, 'time_up');
        continue;
      }

      // Resolve authoritative pending hits (round-scoped, finite range, frozen when paused)
      for (let i = room.pendingHits.length - 1; i >= 0; i--) {
        const h = room.pendingHits[i];
        if (h.roundId !== room.roundId) { room.pendingHits.splice(i, 1); continue; }
        if (now < h.fireAt) continue;
        room.pendingHits.splice(i, 1);

        const target = room.players.find(p => p.cred !== h.attackerCred && !p.dead);
        if (!target) continue;
        const dx = (target.x - h.originX) * h.dir;
        const dy = Math.abs(target.y - h.originY);
        if (dx >= -24 && dx <= h.spec.range && dy <= 140) {
          target.hp = Math.max(0, target.hp - h.dmg);
          target.x = Math.max(STAGE_PAD, Math.min(WORLD_W - STAGE_PAD, target.x + h.dir * (h.spec.kbX * 0.14)));
          broadcast(room, {
            type: 'hit',
            roundId: room.roundId,
            castId: h.castId,
            attackerSlot: h.attackerSlot,
            targetSlot: target.slot,
            damage: h.dmg,
            element: h.spec.el,
            kbX: h.dir * h.spec.kbX,
          });
          if (target.hp <= 0) {
            target.dead = true;
            finishMatch(room, h.attackerSlot, 'ko');
            break;
          }
        }
      }
    }

    sendSnapshot(room);
  }
}, TICK_MS);

// HTTP server
const MAX_WS_PAYLOAD = 65536; // 64 KB guard against malformed frames

const openSockets = new Set();
setInterval(() => {
  const ping = wsEncodeControl(0x09, Buffer.from('hb'));
  for (const s of openSockets) {
    if (s.destroyed) { openSockets.delete(s); continue; }
    try { s.write(ping); } catch (_) { openSockets.delete(s); }
  }
}, 25000).unref();

// Privacy-friendly live player presence (in-memory only: no cookies, no IPs, no user-agents)
const SESSION_TTL_MS = 90 * 1000;
const MAX_SESSIONS = 10000;
const SERVER_STARTED_AT = Date.now();
const activeSessions = new Map(); // ephemeral tabId -> { mode, seenAt }
const VALID_MODES = new Set(['training', 'battlefield', 'duel']);
let peakOnline = 0;
let totalSessionsSeen = 0;

function pruneSessions(now) {
  for (const [sid, info] of activeSessions.entries()) {
    if (now - info.seenAt > SESSION_TTL_MS) activeSessions.delete(sid);
  }
}

function getStatsPayload() {
  const now = Date.now();
  pruneSessions(now);
  const byMode = { training: 0, battlefield: 0, duel: 0 };
  for (const info of activeSessions.values()) {
    if (byMode[info.mode] !== undefined) byMode[info.mode]++;
  }
  let duelConnected = 0;
  for (const room of rooms.values()) {
    for (const p of room.players) if (p.connected) duelConnected++;
  }
  const online = activeSessions.size;
  if (online > peakOnline) peakOnline = online;
  return {
    ok: true,
    online,
    byMode,
    duelRooms: rooms.size,
    duelConnected,
    peakOnline,
    totalSessions: totalSessionsSeen,
    uptimeSec: Math.floor((now - SERVER_STARTED_AT) / 1000),
    startedAt: new Date(SERVER_STARTED_AT).toISOString(),
    version: 4,
    note: 'Anonymous ephemeral counts only (no cookies, IPs, or personal data). Resets when the free server wakes from sleep.',
  };
}

function recordPing(sid, mode) {
  if (typeof sid !== 'string' || !/^p_[a-z0-9]{4,24}$/i.test(sid)) return;
  const now = Date.now();
  const cleanMode = VALID_MODES.has(mode) ? mode : 'training';
  if (!activeSessions.has(sid)) {
    if (activeSessions.size >= MAX_SESSIONS) pruneSessions(now);
    if (activeSessions.size >= MAX_SESSIONS) return;
    totalSessionsSeen++;
  }
  activeSessions.set(sid, { mode: cleanMode, seenAt: now });
  if (activeSessions.size > peakOnline) peakOnline = activeSessions.size;
}

const STATS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>EMBER — Live Stats</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23ffffff'/%3E%3Ccircle cx='16' cy='10' r='4' fill='%23111114'/%3E%3Cpath d='M16 14v10M12 28l4-4 4 4M11 19l5-3 5 3' stroke='%23111114' stroke-width='2.4' stroke-linecap='round' fill='none'/%3E%3C/svg%3E" />
<style>
  *,*::before,*::after{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:radial-gradient(circle at 50% 40%,#fff,#f3f2ee);color:#0f0f12;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",Roboto,system-ui,sans-serif}
  .card{width:min(94vw,460px);background:#fff;border:1.5px solid rgba(15,15,18,.14);border-radius:22px;padding:28px;box-shadow:0 20px 55px rgba(0,0,0,.06)}
  .top{display:flex;align-items:center;justify-content:space-between;margin-bottom:20px}
  .brand{font-size:11px;font-weight:800;letter-spacing:.24em;text-transform:uppercase}
  .dot-wrap{display:flex;align-items:center;gap:6px;font-size:10px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:rgba(15,15,18,.6)}
  .dot{width:8px;height:8px;border-radius:50%;background:#16a34a;box-shadow:0 0 0 4px rgba(22,163,74,.14)}
  .hero{text-align:center;padding:12px 0 22px;border-bottom:1px solid rgba(15,15,18,.1)}
  .big{font-size:68px;font-weight:900;line-height:1;letter-spacing:-.04em}
  .lbl{font-size:11px;font-weight:800;letter-spacing:.2em;text-transform:uppercase;color:rgba(15,15,18,.5);margin-top:8px}
  .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:20px 0}
  .stat{background:#f7f7f5;border:1px solid rgba(15,15,18,.08);border-radius:14px;padding:14px 10px;text-align:center}
  .val{font-size:24px;font-weight:800}
  .name{font-size:9.5px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:rgba(15,15,18,.5);margin-top:4px}
  .meta{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;font-size:12px;color:rgba(15,15,18,.68);margin-bottom:18px}
  .meta div{background:#fafafa;border:1px solid rgba(15,15,18,.08);border-radius:10px;padding:9px 12px;display:flex;justify-content:space-between}
  .meta strong{color:#0f0f12}
  .foot{font-size:11px;line-height:1.45;color:rgba(15,15,18,.48);text-align:center}
  .actions{display:flex;justify-content:center;gap:8px;margin-top:14px}
  a,button{appearance:none;border:1px solid rgba(15,15,18,.2);background:#fff;color:#0f0f12;border-radius:999px;padding:8px 14px;font:800 10px/1 inherit;letter-spacing:.12em;text-transform:uppercase;text-decoration:none;cursor:pointer}
  a.pri{background:#0f0f12;color:#fff;border-color:#0f0f12}
</style>
</head>
<body>
<main class="card">
  <div class="top">
    <div class="brand">EMBER · Live Stats</div>
    <div class="dot-wrap"><span class="dot" id="dot"></span><span id="status">LIVE</span></div>
  </div>
  <div class="hero">
    <div class="big" id="online">—</div>
    <div class="lbl">Players Online Right Now</div>
  </div>
  <div class="grid">
    <div class="stat"><div class="val" id="mTrain">0</div><div class="name">Train</div></div>
    <div class="stat"><div class="val" id="mBattle">0</div><div class="name">Battle</div></div>
    <div class="stat"><div class="val" id="mDuel">0</div><div class="name">Duel</div></div>
  </div>
  <div class="meta">
    <div><span>Duel Rooms</span><strong id="rooms">0</strong></div>
    <div><span>Peak Online</span><strong id="peak">0</strong></div>
    <div><span>Sessions</span><strong id="total">0</strong></div>
    <div><span>Uptime</span><strong id="uptime">0m</strong></div>
  </div>
  <p class="foot">Updates every 5 seconds. Counts anonymous active tabs only — no cookies, IPs, or personal data. Counters reset when the free Render server wakes from sleep.</p>
  <div class="actions">
    <a class="pri" href="https://conallbrown123.github.io/ember-white-void/">Open Game</a>
    <button onclick="load()">Refresh</button>
  </div>
</main>
<script>
function fmtUp(s){const h=Math.floor(s/3600),m=Math.floor((s%3600)/60),sec=s%60;return h?h+'h '+m+'m':m?m+'m '+sec+'s':sec+'s';}
async function load(){
  try{
    const r=await fetch('/stats.json',{cache:'no-store'});
    const d=await r.json();
    document.getElementById('online').textContent=d.online;
    document.getElementById('mTrain').textContent=d.byMode.training;
    document.getElementById('mBattle').textContent=d.byMode.battlefield;
    document.getElementById('mDuel').textContent=Math.max(d.byMode.duel,d.duelConnected);
    document.getElementById('rooms').textContent=d.duelRooms;
    document.getElementById('peak').textContent=d.peakOnline;
    document.getElementById('total').textContent=d.totalSessions;
    document.getElementById('uptime').textContent=fmtUp(d.uptimeSec);
    document.getElementById('status').textContent='LIVE';
    document.getElementById('dot').style.background='#16a34a';
  }catch(_){
    document.getElementById('status').textContent='RETRYING';
    document.getElementById('dot').style.background='#ea580c';
  }
}
load();setInterval(load,5000);
</script>
</body>
</html>`;

setInterval(() => pruneSessions(Date.now()), 30000).unref();

const server = http.createServer((req, res) => {
  const fullUrl = new URL(req.url || '/', 'http://localhost');
  const pathname = fullUrl.pathname;
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    return res.end();
  }
  if (pathname === '/health') {
    const st = getStatsPayload();
    res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
    return res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, rooms: st.duelRooms, online: st.online, duelConnected: st.duelConnected, version: 4 }));
  }
  if (pathname === '/stats.json') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
    return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(getStatsPayload()));
  }
  if (pathname === '/stats') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : STATS_HTML);
  }
  if (pathname === '/ping') {
    const sid = fullUrl.searchParams.get('s');
    const mode = fullUrl.searchParams.get('m');
    if (sid) {
      recordPing(sid, mode);
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
      return res.end(JSON.stringify({ ok: true, online: activeSessions.size }));
    }
    let body = '';
    req.on('data', c => { if (body.length < 512) body += c; });
    req.on('end', () => {
      try { const j = JSON.parse(body || '{}'); recordPing(j.s, j.m); } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
      res.end(JSON.stringify({ ok: true, online: activeSessions.size }));
    });
    return;
  }
  if (pathname === '/bye') {
    const sid = fullUrl.searchParams.get('s');
    if (sid) activeSessions.delete(sid);
    let body = '';
    req.on('data', c => { if (body.length < 512) body += c; });
    req.on('end', () => {
      try { const j = JSON.parse(body || '{}'); if (j.s) activeSessions.delete(j.s); } catch (_) {}
      res.writeHead(204, cors);
      res.end();
    });
    return;
  }
  const STATIC_ASSETS = {
    '/manifest.json': 'application/manifest+json; charset=utf-8',
    '/robots.txt': 'text/plain; charset=utf-8',
    '/sitemap.xml': 'application/xml; charset=utf-8',
    '/og-preview.png': 'image/png',
    '/icon-192.png': 'image/png',
    '/icon-512.png': 'image/png',
    '/apple-touch-icon.png': 'image/png',
  };
  if (STATIC_ASSETS[pathname]) {
    const assetPath = path.join(__dirname, pathname.slice(1));
    fs.readFile(assetPath, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': STATIC_ASSETS[pathname], 'Cache-Control': 'public, max-age=86400' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
    return;
  }
  fs.readFile(INDEX_PATH, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

// Prevent sporadic 502 Bad Gateway behind Cloudflare/Render keep-alive pools (Node default is 5s)
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

// RFC 6455 WebSocket upgrade
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  try {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
  } catch (_) { return socket.destroy(); }

  openSockets.add(socket);
  const client = { socket, cred: null, roomCode: null };
  let buffer = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    try {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const b0 = buffer[0], b1 = buffer[1];
        const opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f, offset = 2;
        if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
        else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        if (len < 0 || len > MAX_WS_PAYLOAD) { try { socket.destroy(); } catch (_) {} return; }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + len) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + len));
        buffer = buffer.subarray(offset + maskLen + len);
        if (masked && mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        if (opcode === 0x08) { try { socket.end(wsEncodeControl(0x08)); } catch (_) {} return; }
        if (opcode === 0x09) { try { socket.write(wsEncodeControl(0x0a, payload)); } catch (_) {} continue; }
        if (opcode === 0x0a) continue; // pong
        if (opcode === 0x01) { try { handleClientMsg(client, JSON.parse(payload.toString('utf8'))); } catch (_) {} }
      }
    } catch (_) {
      try { socket.destroy(); } catch (__) {}
    }
  });

  const onClose = () => {
    openSockets.delete(socket);
    if (!client.roomCode) return;
    const room = rooms.get(client.roomCode);
    if (!room) return;
    const p = room.players.find(pl => pl.cred === client.cred);
    if (p && p.socket === socket) {
      // Treat socket loss as interruption, NOT an explicit leave!
      const now = Date.now();
      p.connected = false;
      p.disconnectedAt = now;
      p.activeSustained = null;
      if (room.phase === 'active' || room.phase === 'countdown') {
        const allowMs = Math.min(RECONNECT_WINDOW_MS, p.reconnectBudgetMs);
        p.reconnectDeadline = now + allowMs;
        room.phase = 'paused';
        room.pendingHits = []; // Freeze & clear pending hits on disconnect
      }
      sendSnapshot(room);
    }
  };
  socket.on('close', onClose);
  socket.on('error', onClose);
});

process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err && err.message ? err.message : err);
});
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`EMBER — White Void v4 server listening on http://0.0.0.0:${PORT} (WebSocket /ws)`);
});
