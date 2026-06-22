'use strict';

/**
 * MoonLight "Community" markers backend (minimal reference — `site/` is the full thing).
 *
 * Zero-dependency Node.js HTTP server. Same party-scoped marker logic as the site, without the
 * web dashboard. Markers are PRIVATE: a marker is only shown to a viewer who shares the owner's
 * party AND is on the same game mode. Markers always expire 120 seconds after placement.
 *
 *   POST /api/markers          { server, owner, mode?, x, y, z, color?, label? }  -> { ok, id, expiresAt }
 *   GET  /api/markers?server=&viewer=&mode=                                        -> { ok, markers: [...] }
 *   POST /api/markers/delete   { server, id, viewer? }                            -> { ok }
 *   POST /api/party/invite     { server, player, target }                         -> { ok }
 *   POST /api/party/accept     { server, player, target }                         -> { ok, party }
 *   POST /api/party/decline    { server, player, target }                         -> { ok }
 *   POST /api/party/leave      { server, player }                                 -> { ok }
 *   GET  /api/party?server=&player=                                               -> { ok, party, invites }
 *
 * Run:   PORT=8080 node server.js
 * Health check:  GET /            -> { ok, markers, servers, parties }
 */

const http = require('http');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const MARKER_TTL_SECONDS = parseInt(process.env.MARKER_TTL || '120', 10); // hard 120s lifetime
const INVITE_TTL_SECONDS = parseInt(process.env.INVITE_TTL || '120', 10);
const MAX_MARKERS_PER_SERVER = parseInt(process.env.MAX_PER_SERVER || '256', 10);
const MAX_BODY_BYTES = 16 * 1024;

const START_TIME = Date.now();

// server-id -> ServerState { markers, parties, memberOf, invites, display }
const STORE = new Map();

function now() {
   return Date.now();
}

function getState(server) {
   let st = STORE.get(server);
   if (!st) {
      st = { markers: new Map(), parties: new Map(), memberOf: new Map(), invites: new Map(), display: new Map() };
      STORE.set(server, st);
   }
   return st;
}

function stateIsEmpty(st) {
   return st.markers.size === 0 && st.parties.size === 0 && st.memberOf.size === 0 && st.invites.size === 0;
}

function sweep() {
   const t = now();
   for (const [server, st] of STORE) {
      for (const [id, marker] of st.markers) {
         if (marker.expiresAt > 0 && t >= marker.expiresAt) {
            st.markers.delete(id);
         }
      }
      for (const [target, byInviter] of st.invites) {
         for (const [inviter, expiresAt] of byInviter) {
            if (t >= expiresAt) {
               byInviter.delete(inviter);
            }
         }
         if (byInviter.size === 0) {
            st.invites.delete(target);
         }
      }
      if (stateIsEmpty(st)) {
         STORE.delete(server);
      }
   }
}

setInterval(sweep, 5000).unref();

function clampNumber(value, fallback) {
   const n = Number(value);
   return Number.isFinite(n) ? n : fallback;
}

function sanitizeString(value, maxLen) {
   if (typeof value !== 'string') {
      return '';
   }
   let out = '';
   for (const ch of value) {
      const code = ch.codePointAt(0);
      if (code >= 32 && code !== 127) {
         out += ch;
      }
   }
   return out.trim().slice(0, maxLen);
}

function nickKey(display) {
   return display.toLowerCase();
}

function rememberDisplay(st, display) {
   const lower = nickKey(display);
   if (display && !st.display.has(lower)) {
      st.display.set(lower, display);
   }
   return lower;
}

function displayOf(st, lower) {
   return st.display.get(lower) || lower;
}

function blockKey(marker) {
   return Math.floor(marker.x) + ':' + Math.floor(marker.y) + ':' + Math.floor(marker.z);
}

// ------------------------------ party model ------------------------------

function newPartyId() {
   return crypto.randomBytes(6).toString('hex');
}

function familyOf(st, viewerLower) {
   const pid = st.memberOf.get(viewerLower);
   if (pid) {
      const members = st.parties.get(pid);
      if (members && members.size > 0) {
         return members;
      }
   }
   return new Set([viewerLower]);
}

function joinParty(st, playerLower, targetLower) {
   let tid = st.memberOf.get(targetLower);
   if (!tid) {
      tid = newPartyId();
      st.parties.set(tid, new Set([targetLower]));
      st.memberOf.set(targetLower, tid);
   }
   const pid = st.memberOf.get(playerLower);
   if (pid === tid) {
      return tid;
   }
   if (pid) {
      removeFromParty(st, playerLower);
   }
   st.parties.get(tid).add(playerLower);
   st.memberOf.set(playerLower, tid);
   return tid;
}

function removeFromParty(st, playerLower) {
   const pid = st.memberOf.get(playerLower);
   if (!pid) {
      return false;
   }
   const members = st.parties.get(pid);
   st.memberOf.delete(playerLower);
   if (members) {
      members.delete(playerLower);
      if (members.size <= 1) {
         for (const remaining of members) {
            st.memberOf.delete(remaining);
         }
         st.parties.delete(pid);
      }
   }
   return true;
}

function partySnapshot(st, playerLower) {
   const pid = st.memberOf.get(playerLower);
   if (!pid) {
      return { id: '', members: [displayOf(st, playerLower)] };
   }
   const members = st.parties.get(pid) || new Set([playerLower]);
   return { id: pid, members: [...members].map((m) => displayOf(st, m)) };
}

function pendingInvitesFor(st, playerLower) {
   const byInviter = st.invites.get(playerLower);
   if (!byInviter) {
      return [];
   }
   return [...byInviter.keys()].map((inviter) => displayOf(st, inviter));
}

// ------------------------------ HTTP plumbing ----------------------------

function sendJson(res, status, payload) {
   const body = JSON.stringify(payload);
   res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store',
   });
   res.end(body);
}

function readBody(req) {
   return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
         size += chunk.length;
         if (size > MAX_BODY_BYTES) {
            reject(new Error('body too large'));
            req.destroy();
            return;
         }
         chunks.push(chunk);
      });
      req.on('end', () => {
         const raw = Buffer.concat(chunks).toString('utf8');
         if (!raw) {
            resolve({});
            return;
         }
         try {
            resolve(JSON.parse(raw));
         } catch (err) {
            reject(err);
         }
      });
      req.on('error', reject);
   });
}

// ------------------------------ marker logic -----------------------------

function publicMarker(st, m) {
   return {
      id: m.id,
      owner: m.owner,
      mode: m.mode,
      party: st.memberOf.get(m.ownerLower) || '',
      x: m.x,
      y: m.y,
      z: m.z,
      color: m.color,
      label: m.label,
      createdAt: m.createdAt,
      expiresAt: m.expiresAt,
   };
}

function listVisibleMarkers(server, viewer, mode) {
   sweep();
   const st = STORE.get(server);
   if (!st) {
      return [];
   }
   const viewerLower = nickKey(viewer);
   if (!viewerLower) {
      return [];
   }
   const family = familyOf(st, viewerLower);
   const wantMode = mode || '';
   const out = [];
   for (const m of st.markers.values()) {
      if (!family.has(m.ownerLower)) {
         continue;
      }
      if ((m.mode || '') !== wantMode) {
         continue;
      }
      out.push(publicMarker(st, m));
   }
   return out;
}

function placeMarker(input) {
   const server = sanitizeString(input.server, 128).toLowerCase();
   if (!server) {
      return { error: 'missing server' };
   }
   const owner = sanitizeString(input.owner, 32);
   if (!owner) {
      return { error: 'missing owner' };
   }

   const st = getState(server);
   const ownerLower = rememberDisplay(st, owner);

   const marker = {
      id: crypto.randomBytes(8).toString('hex'),
      owner,
      ownerLower,
      mode: sanitizeString(input.mode, 64),
      x: clampNumber(input.x, 0),
      y: clampNumber(input.y, 0),
      z: clampNumber(input.z, 0),
      color: Math.trunc(clampNumber(input.color, -1)),
      label: sanitizeString(input.label, 48),
      createdAt: now(),
      expiresAt: 0,
   };
   marker.expiresAt = marker.createdAt + MARKER_TTL_SECONDS * 1000;

   const key = blockKey(marker);
   for (const [id, existing] of st.markers) {
      if (existing.ownerLower === ownerLower && existing.mode === marker.mode && blockKey(existing) === key) {
         st.markers.delete(id);
      }
   }

   while (st.markers.size >= MAX_MARKERS_PER_SERVER) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, existing] of st.markers) {
         if (existing.createdAt < oldestAt) {
            oldestAt = existing.createdAt;
            oldestId = id;
         }
      }
      if (oldestId === null) {
         break;
      }
      st.markers.delete(oldestId);
   }

   st.markers.set(marker.id, marker);
   return { marker };
}

function deleteMarker(input) {
   const server = sanitizeString(input.server, 128).toLowerCase();
   const id = sanitizeString(input.id, 32);
   if (!server || !id) {
      return false;
   }
   const st = STORE.get(server);
   if (!st) {
      return false;
   }
   const marker = st.markers.get(id);
   if (!marker) {
      return false;
   }
   // Owner-only when a viewer is supplied; otherwise allowed (markers self-destruct in 120s).
   const viewer = sanitizeString(input.viewer, 32);
   if (viewer && nickKey(viewer) !== marker.ownerLower) {
      return false;
   }
   return st.markers.delete(id);
}

// ------------------------------ party logic ------------------------------

function partyInvite(input) {
   const server = sanitizeString(input.server, 128).toLowerCase();
   const player = sanitizeString(input.player, 32);
   const target = sanitizeString(input.target, 32);
   if (!server || !player || !target) {
      return { error: 'missing fields' };
   }
   const playerLower = nickKey(player);
   const targetLower = nickKey(target);
   if (playerLower === targetLower) {
      return { error: 'cannot invite yourself' };
   }

   const st = getState(server);
   rememberDisplay(st, player);
   rememberDisplay(st, target);

   const pp = st.memberOf.get(playerLower);
   if (pp && st.memberOf.get(targetLower) === pp) {
      return { error: 'already in your party' };
   }

   let byInviter = st.invites.get(targetLower);
   if (!byInviter) {
      byInviter = new Map();
      st.invites.set(targetLower, byInviter);
   }
   byInviter.set(playerLower, now() + INVITE_TTL_SECONDS * 1000);
   return { ok: true };
}

function partyAccept(input) {
   const server = sanitizeString(input.server, 128).toLowerCase();
   const player = sanitizeString(input.player, 32);
   const target = sanitizeString(input.target, 32);
   if (!server || !player || !target) {
      return { error: 'missing fields' };
   }
   const playerLower = nickKey(player);
   const targetLower = nickKey(target);

   const st = STORE.get(server);
   const byInviter = st && st.invites.get(playerLower);
   const expiresAt = byInviter && byInviter.get(targetLower);
   if (!expiresAt || now() >= expiresAt) {
      return { error: 'no pending invite' };
   }

   byInviter.delete(targetLower);
   if (byInviter.size === 0) {
      st.invites.delete(playerLower);
   }
   rememberDisplay(st, player);
   rememberDisplay(st, target);

   joinParty(st, playerLower, targetLower);
   return { ok: true, party: partySnapshot(st, playerLower) };
}

function partyDecline(input) {
   const server = sanitizeString(input.server, 128).toLowerCase();
   const player = sanitizeString(input.player, 32);
   const target = sanitizeString(input.target, 32);
   if (!server || !player) {
      return { error: 'missing fields' };
   }
   const st = STORE.get(server);
   if (!st) {
      return { ok: true };
   }
   const byInviter = st.invites.get(nickKey(player));
   if (byInviter) {
      if (target) {
         byInviter.delete(nickKey(target));
      } else {
         byInviter.clear();
      }
      if (byInviter.size === 0) {
         st.invites.delete(nickKey(player));
      }
   }
   return { ok: true };
}

function partyLeave(input) {
   const server = sanitizeString(input.server, 128).toLowerCase();
   const player = sanitizeString(input.player, 32);
   if (!server || !player) {
      return { error: 'missing fields' };
   }
   const st = STORE.get(server);
   if (st) {
      removeFromParty(st, nickKey(player));
   }
   return { ok: true };
}

function partyInfo(server, player) {
   sweep();
   const st = STORE.get(server);
   const playerLower = nickKey(player);
   if (!st || !playerLower) {
      return { party: { id: '', members: player ? [player] : [] }, invites: [] };
   }
   return { party: partySnapshot(st, playerLower), invites: pendingInvitesFor(st, playerLower) };
}

// ------------------------------- router ---------------------------------

const server = http.createServer(async (req, res) => {
   try {
      const url = new URL(req.url, 'http://localhost');

      if (req.method === 'OPTIONS') {
         sendJson(res, 204, {});
         return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
         let total = 0;
         let parties = 0;
         for (const st of STORE.values()) {
            total += st.markers.size;
            parties += st.parties.size;
         }
         sendJson(res, 200, { ok: true, markers: total, servers: STORE.size, parties, uptime: Math.floor((now() - START_TIME) / 1000) });
         return;
      }

      if (req.method === 'GET' && url.pathname === '/api/markers') {
         const serverId = sanitizeString(url.searchParams.get('server') || '', 128).toLowerCase();
         if (!serverId) {
            sendJson(res, 400, { ok: false, error: 'missing server' });
            return;
         }
         const viewer = sanitizeString(url.searchParams.get('viewer') || '', 32);
         const mode = sanitizeString(url.searchParams.get('mode') || '', 64);
         sendJson(res, 200, { ok: true, markers: listVisibleMarkers(serverId, viewer, mode) });
         return;
      }

      if (req.method === 'POST' && url.pathname === '/api/markers') {
         const result = placeMarker(await readBody(req));
         if (result.error) {
            sendJson(res, 400, { ok: false, error: result.error });
            return;
         }
         sendJson(res, 200, { ok: true, id: result.marker.id, expiresAt: result.marker.expiresAt });
         return;
      }

      if (req.method === 'POST' && url.pathname === '/api/markers/delete') {
         const removed = deleteMarker(await readBody(req));
         sendJson(res, 200, { ok: removed });
         return;
      }

      if (req.method === 'POST' && url.pathname === '/api/party/invite') {
         const result = partyInvite(await readBody(req));
         sendJson(res, result.error ? 400 : 200, result.error ? { ok: false, error: result.error } : result);
         return;
      }

      if (req.method === 'POST' && url.pathname === '/api/party/accept') {
         const result = partyAccept(await readBody(req));
         sendJson(res, result.error ? 400 : 200, result.error ? { ok: false, error: result.error } : result);
         return;
      }

      if (req.method === 'POST' && url.pathname === '/api/party/decline') {
         const result = partyDecline(await readBody(req));
         sendJson(res, result.error ? 400 : 200, result.error ? { ok: false, error: result.error } : result);
         return;
      }

      if (req.method === 'POST' && url.pathname === '/api/party/leave') {
         const result = partyLeave(await readBody(req));
         sendJson(res, result.error ? 400 : 200, result.error ? { ok: false, error: result.error } : result);
         return;
      }

      if (req.method === 'GET' && url.pathname === '/api/party') {
         const serverId = sanitizeString(url.searchParams.get('server') || '', 128).toLowerCase();
         const player = sanitizeString(url.searchParams.get('player') || '', 32);
         if (!serverId || !player) {
            sendJson(res, 400, { ok: false, error: 'missing server or player' });
            return;
         }
         sendJson(res, 200, { ok: true, ...partyInfo(serverId, player) });
         return;
      }

      sendJson(res, 404, { ok: false, error: 'not found' });
   } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err && err.message ? err.message : err) });
   }
});

server.listen(PORT, () => {
   console.log(`MoonLight Community backend listening on :${PORT} · markers expire after ${MARKER_TTL_SECONDS}s · party-scoped`);
});
