/* NEXUS BRISÉ - jeu de cartes multijoueur en un seul fichier
   Installation : npm install express@4 socket.io@4 pg@8
   Lancement    : node server.js
   Variables    : PORT (fourni par Render), DATABASE_URL (PostgreSQL, facultatif) */
const express = require('express');
const app = express();
const server = require('http').createServer(app);
const io = require('socket.io')(server, { maxHttpBufferSize: 1e4 });

/* ---------- Données de jeu ---------- */
const CATS = [['Guerrier','⚔️','Lame'],['Magicien','🔮','Oracle'],['Créature','🐉','Wyrm'],['Robot','🤖','Automate'],['Titan','🗿','Colosse'],['Assassin','🗡️','Spectre'],['Protecteur','🛡️','Gardien'],['Légende','👑','Héraut']];
const EPI = ['des Cendres','du Givre','de l’Aube','du Néant','des Marées','de Cuivre','des Ronces','d’Orage','du Zénith','de Jade','des Abysses','d’Ambre','du Dernier Jour'];
const RAR = ['Commune','Rare','Épique','Légendaire','Mythique'];
const AB = [['',''],['ally','+2 aux autres alliés de la zone'],['destroy','Détruit la plus faible carte adverse ici'],['grow','+1 puissance à chaque manche'],['double','Double sa puissance si vous perdez ici'],['energy','+1 énergie à la prochaine manche'],['discount','Réduit de 1 le coût d’une carte en main'],['shield','Bloque les capacités adverses ici'],['weaken','-1 à chaque carte adverse ici'],['copy','Gagne la puissance de la plus forte carte adverse ici, max 6'],['draw','Piochez une carte']];
const PEN = [0,2,2,2,1,1,1,1,2,3,1];
const CARDS = Array.from({ length: 104 }, (_, i) => {
  const cat = i % 8, c = (i * 5) % 6 + 1, a = (i * 7) % 11;
  return { id: i, n: CATS[cat][2] + ' ' + EPI[Math.floor(i / 8)], cat, c, a: AB[a][0], t: AB[a][1], p: Math.max(0, [0,2,3,5,7,9,12][c] - PEN[a]), r: Math.floor(i / 8) % 5 };
});
const LOCS = [['Cité engloutie','Coût 2 ou moins : +2',200],['Laboratoire quantique','Coût 5 ou plus : +3',170],['Forêt des anciens','Chaque carte : +1',120],['Dimension obscure','Capacités désactivées',280],['Forteresse céleste','Aucune destruction',45],['Désert des titans','Coût 3 ou moins : -1',25],['Planète interdite','2 cartes maximum par joueur',340],['Royaume des ombres','+5 au camp ayant le moins de cartes',250]];
const AVA = ['🦊','🐺','🦁','🐯','🐸','🐙','🦉','🦅','🐲','🦄','👾','👻','🤖','🧙','🧝','🧛','🥷','🦂','🐍','🦈'];

const MIS = [['play','Jouer 3 parties',3,60],['win','Gagner 1 partie',1,80],['kill','Détruire 2 cartes',2,50]];
const today = () => new Date().toISOString().slice(0, 10);
const daily = p => p.day?.d === today() ? p.day : (p.day = { d: today(), play: 0, win: 0, kill: 0, done: [] });

/* ---------- Sauvegarde ---------- */
let db = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: /localhost|\.internal|@dpg-[^.\/]+[:\/]/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false } });
  db.on('error', e => console.error('Base', e.message));
}
const profiles = new Map();
const level = p => 1 + Math.floor(p.xp / 100);
const unlocked = p => Math.min(104, 40 + (level(p) - 1) * 8);
async function getProfile(token) {
  if (profiles.has(token)) return profiles.get(token);
  let p = null;
  if (db) p = (await db.query('SELECT data FROM players WHERE token=$1', [token])).rows[0]?.data;
  p = profiles.get(token) || p || { name: 'Voyageur', avatar: 0, wins: 0, losses: 0, draws: 0, xp: 0, deck: Array.from({ length: 12 }, (_, i) => i), history: [] };
  p.decks ||= [{ n: 'Deck 1', c: [...p.deck], g: 0, w: 0 }]; p.active ||= 0; p.kills ||= 0;
  profiles.set(token, p);
  return p;
}
function save(token) {
  if (db) db.query('INSERT INTO players VALUES($1,$2) ON CONFLICT(token) DO UPDATE SET data=$2', [token, profiles.get(token)]).catch(e => console.error('Sauvegarde', e.message));
}
const sendProfile = t => { const p = profiles.get(t); daily(p); io.to(t).emit('profile', { ...p, level: level(p), unlocked: unlocked(p) }); };

/* ---------- Moteur ---------- */
const rooms = new Map(), where = new Map();
let queue = null, uid = 0;
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
const online = t => io.sockets.adapter.rooms.has(t);
const blocked = (z, s) => z.loc === 3 || z.cards[1 - s].some(k => CARDS[k.id].a === 'shield');
const has = (z, s, a) => blocked(z, s) ? [] : z.cards[s].filter(k => CARDS[k.id].a === a);
function cardPower(z, s, k) {
  const d = CARDS[k.id];
  let v = d.p + k.bonus + has(z, s, 'ally').filter(x => x !== k).length * 2 - has(z, 1 - s, 'weaken').length;
  if (z.loc === 0 && d.c <= 2) v += 2;
  if (z.loc === 1 && d.c >= 5) v += 3;
  if (z.loc === 2) v += 1;
  if (z.loc === 5 && d.c <= 3) v -= 1;
  return Math.max(0, v);
}
const power = (z, s) => z.cards[s].reduce((n, k) => n + cardPower(z, s, k), 0) + (z.loc === 7 && z.cards[s].length < z.cards[1 - s].length ? 5 : 0);
const draw = pl => { if (pl.deck.length && pl.hand.length < 7) { const id = pl.deck.pop(); pl.hand.push({ u: ++uid, id, cost: CARDS[id].c }); } };

function newGame(seats) {
  const g = { round: 0, log: '', over: null, zones: shuffle([...LOCS.keys()]).slice(0, 3).map(loc => ({ loc, cards: [[], []] })) };
  g.players = seats.map(x => {
    const deck = x.bot !== undefined ? shuffle([...CARDS.keys()]).slice(0, 12) : shuffle([...profiles.get(x.token).deck]);
    const pl = { ...x, deck, hand: [], plays: null, extra: 0, next: 0, kills: 0, di: profiles.get(x.token)?.active };
    for (let i = 0; i < 3; i++) draw(pl);
    return pl;
  });
  g.players.forEach(p => { if (p.token) where.set(p.token, { game: g }); });
  nextRound(g);
}
function nextRound(g) {
  g.round++;
  g.players.forEach(p => { draw(p); p.extra = p.next; p.next = 0; p.plays = null; });
  g.deadline = Date.now() + 75000;
  clearTimeout(g.timer);
  g.timer = setTimeout(() => { g.players.forEach(p => { p.plays = p.plays || []; }); resolve(g); }, 75000);
  g.players.forEach((p, s) => { if (p.bot !== undefined) p.plays = botPlays(g, s); });
  sendGame(g);
}
function check(g, s, list) {
  const p = g.players[s], used = new Set(), count = g.zones.map(z => z.cards[s].length);
  let energy = g.round + p.extra;
  if (!Array.isArray(list) || list.length > 7) return false;
  return list.every(m => {
    const k = m && p.hand.find(h => h.u === m.u), z = k && g.zones[m.z];
    if (!k || !z || ![0, 1, 2].includes(m.z) || used.has(m.u) || (m.z >= g.round)) return false;
    used.add(m.u);
    energy -= k.cost;
    return energy >= 0 && ++count[m.z] <= (z.loc === 6 ? 2 : 4);
  });
}
function botPlays(g, s) {
  const me = g.players[s], lvl = me.bot;
  let best = [], top = -Infinity;
  for (let t = 0; t < (lvl === 2 ? 80 : 1); t++) {
    const hand = shuffle([...me.hand]), plays = [], add = [0, 0, 0];
    if (lvl === 1) hand.sort((a, b) => b.cost - a.cost);
    for (const k of hand) {
      const z = shuffle([0, 1, 2]).find(i => check(g, s, [...plays, { u: k.u, z: i }]));
      if (z !== undefined && (lvl || Math.random() < 0.7)) { plays.push({ u: k.u, z }); add[z] += CARDS[k.id].p + (CARDS[k.id].a ? 2 : 0); }
    }
    const score = g.zones.reduce((n, z, i) => n + Math.tanh((power(z, s) + add[i] - power(z, 1 - s)) / 6) + add[i] / 50, 0);
    if (score > top) { top = score; best = plays; }
  }
  if (lvl === 2 && g.round >= 5 && g.zones.filter(z => power(z, s) > power(z, 1 - s)).length >= 2) me.surged = true;
  return best;
}
function resolve(g) {
  if (g.over || g.players.some(p => !p.plays)) return;
  const log = [];
  const order = g.round % 2 ? [0, 1] : [1, 0];
  for (const s of order) for (const m of g.players[s].plays) {
    const p = g.players[s], i = p.hand.findIndex(h => h.u === m.u);
    if (i < 0) continue;
    const [h] = p.hand.splice(i, 1), d = CARDS[h.id], z = g.zones[m.z];
    const k = { u: h.u, id: h.id, bonus: 0 };
    z.cards[s].push(k);
    log.push(d.n);
    if (blocked(z, s)) continue;
    const foes = [...z.cards[1 - s]].sort((a, b) => cardPower(z, 1 - s, a) - cardPower(z, 1 - s, b));
    if (d.a === 'destroy' && z.loc !== 4 && foes[0]) { z.cards[1 - s].splice(z.cards[1 - s].indexOf(foes[0]), 1); p.kills++; log.push('💥 ' + CARDS[foes[0].id].n + ' détruit'); }
    if (d.a === 'copy' && foes.length) k.bonus += Math.min(6, cardPower(z, 1 - s, foes[foes.length - 1]));
    if (d.a === 'double' && power(z, s) < power(z, 1 - s)) k.bonus += d.p;
    if (d.a === 'energy') p.next++;
    if (d.a === 'draw') draw(p);
    if (d.a === 'discount') { const t = p.hand.find(x => x.cost > 1); if (t) t.cost--; }
  }
  g.zones.forEach(z => z.cards.forEach((side, s) => has(z, s, 'grow').forEach(k => k.bonus++)));
  g.log = log.join(' • ');
  if (g.round < 6) return nextRound(g);
  const won = [0, 1].map(s => g.zones.filter(z => power(z, s) > power(z, 1 - s)).length);
  const total = [0, 1].map(s => g.zones.reduce((n, z) => n + power(z, s), 0));
  finish(g, won[0] !== won[1] ? +(won[1] > won[0]) : total[0] !== total[1] ? +(total[1] > total[0]) : -1);
}
function finish(g, winner) {
  if (g.over) return;
  g.over = { winner };
  clearTimeout(g.timer);
  sendGame(g);
  g.players.forEach((p, s) => {
    if (!p.token) return;
    const pr = profiles.get(p.token), res = winner < 0 ? 'Égalité' : winner === s ? 'Victoire' : 'Défaite';
    pr[winner < 0 ? 'draws' : winner === s ? 'wins' : 'losses']++;
    const m = 2 ** g.players.filter(x => x.surged).length;
    pr.xp += winner < 0 ? 30 : winner === s ? 50 * m : Math.round(20 / m);
    pr.history = [today() + ' : ' + res + ' contre ' + g.players[1 - s].name, ...pr.history].slice(0, 10);
    const dk = pr.decks[p.di], day = daily(pr);
    if (dk) { dk.g++; if (winner === s) dk.w++; }
    day.play++; day.kill += p.kills; pr.kills += p.kills; if (winner === s) day.win++;
    MIS.forEach(([k, , n, xp]) => { if (day[k] >= n && !day.done.includes(k)) { day.done.push(k); pr.xp += xp; } });
    where.delete(p.token);
    save(p.token);
    sendProfile(p.token);
  });
}
function sendGame(g, only) {
  g.players.forEach((p, s) => {
    if (!p.token || (only && only !== p.token)) return;
    const o = g.players[1 - s];
    io.to(p.token).emit('game', {
      stake: 2 ** g.players.filter(x => x.surged).length, surged: !!p.surged, level: o.bot, round: g.round, left: Math.max(0, g.deadline - Date.now()), energy: g.round + p.extra, hand: p.hand, sent: !!p.plays, log: g.log,
      me: { name: p.name, avatar: p.avatar }, foe: { name: o.name, avatar: o.avatar, online: !o.token || online(o.token), sent: !!o.plays },
      result: g.over && (g.over.winner < 0 ? 'Égalité' : g.over.winner === s ? 'Victoire' : 'Défaite'),
      zones: g.zones.map((z, i) => ({ loc: i < g.round ? z.loc : null, open: i < g.round, power: [power(z, s), power(z, 1 - s)], cards: [s, 1 - s].map(t => z.cards[t].map(k => ({ id: k.id, p: cardPower(z, t, k) }))) }))
    });
  });
}

/* ---------- Salles et réseau ---------- */
function sendRoom(r) {
  r.seats.forEach((x, i) => io.to(x.token).emit('room', { code: r.code, host: i === 0, seats: r.seats.map(y => ({ name: y.name, avatar: y.avatar, ready: y.ready, online: online(y.token) })) }));
}
function leave(t) {
  if (queue === t) queue = null;
  const w = where.get(t);
  if (w?.game) finish(w.game, 1 - w.game.players.findIndex(p => p.token === t));
  if (w?.room) {
    w.room.seats = w.room.seats.filter(x => x.token !== t);
    where.delete(t);
    if (w.room.seats.length) sendRoom(w.room); else rooms.delete(w.room.code);
  }
}
const seat = t => { const p = profiles.get(t); return { token: t, name: p.name, avatar: p.avatar, ready: false }; };

io.on('connection', socket => {
  let token = null;
  const on = (ev, fn) => socket.on(ev, async d => {
    try { if (token || ev === 'hello') await fn(d || {}); }
    catch (e) { console.error(ev, e); socket.emit('err', 'Action impossible, réessayez.'); }
  });
  on('hello', async d => {
    if (typeof d.token !== 'string' || d.token.length < 20 || d.token.length > 60) return;
    await getProfile(d.token);
    token = d.token;
    socket.join(token);
    socket.emit('data', { CARDS, LOCS, AVA, CATS, RAR, MIS });
    sendProfile(token);
    const w = where.get(token);
    if (w?.game) sendGame(w.game);
    else if (w?.room) sendRoom(w.room);
    else socket.emit('home');
  });
  on('profile', d => {
    const p = profiles.get(token);
    p.name = String(d.name || '').replace(/[<>&"']/g, '').trim().slice(0, 16) || p.name;
    if (AVA[d.avatar]) p.avatar = d.avatar;
    save(token); sendProfile(token);
  });
  on('deck', d => {
    const p = profiles.get(token), i = d.i, k = d.c;
    if (d.op === 'new') {
      if (p.decks.length >= 6) return socket.emit('err', '6 decks maximum.');
      p.decks.push({ n: 'Deck ' + (p.decks.length + 1), c: [...p.deck], g: 0, w: 0 });
    } else {
      if (!Number.isInteger(i) || !p.decks[i]) return;
      if (d.op === 'del') {
        if (p.decks.length < 2) return socket.emit('err', 'Gardez au moins un deck.');
        p.decks.splice(i, 1);
        if (p.active > i || p.active >= p.decks.length) p.active--;
      } else if (d.op === 'use') p.active = i;
      else {
        if (!Array.isArray(k) || k.length !== 12 || new Set(k).size !== 12 || !k.every(c => Number.isInteger(c) && c >= 0 && c < unlocked(p))) return socket.emit('err', 'Le deck doit contenir 12 cartes débloquées.');
        p.decks[i].c = k;
        p.decks[i].n = String(d.name || '').replace(/[<>&"']/g, '').slice(0, 16) || p.decks[i].n;
        socket.emit('err', 'Deck enregistré.');
      }
    }
    p.deck = [...p.decks[p.active].c]; save(token); sendProfile(token);
  });
  on('surge', () => {
    const g = where.get(token)?.game;
    if (!g) return;
    g.players.find(p => p.token === token).surged = true;
    sendGame(g);
  });
  on('emote', d => {
    const g = where.get(token)?.game, e = ['👋','😎','😮','🔥','🤝'][d.i];
    if (!g || !e) return;
    g.players.forEach(p => { if (p.token && p.token !== token) io.to(p.token).emit('err', profiles.get(token).name + ' : ' + e); });
  });
  on('create', () => {
    leave(token);
    let code;
    do code = Math.random().toString(36).slice(2, 7).toUpperCase(); while (code.length < 5 || rooms.has(code));
    const r = { code, seats: [seat(token)], at: Date.now() };
    rooms.set(code, r); where.set(token, { room: r }); sendRoom(r);
  });
  on('join', d => {
    const r = rooms.get(String(d.code || '').trim().toUpperCase());
    if (!r) return socket.emit('err', 'Code introuvable.');
    if (r.seats.some(x => x.token === token)) return sendRoom(r);
    if (r.seats.length >= 2) return socket.emit('err', 'Cette salle est complète.');
    leave(token); r.seats.push(seat(token)); where.set(token, { room: r }); sendRoom(r);
  });
  on('ready', () => { const r = where.get(token)?.room; if (!r) return; const x = r.seats.find(y => y.token === token); x.ready = !x.ready; sendRoom(r); });
  on('start', () => {
    const r = where.get(token)?.room;
    if (!r || r.seats[0].token !== token || r.seats.length !== 2 || !r.seats.every(x => x.ready && online(x.token))) return socket.emit('err', 'Les deux joueurs doivent être prêts.');
    rooms.delete(r.code); newGame(r.seats);
  });
  on('quick', () => {
    leave(token);
    if (queue && queue !== token && online(queue)) { const other = queue; queue = null; newGame([seat(other), seat(token)]); }
    else { queue = token; socket.emit('waiting'); }
  });
  on('train', d => { leave(token); const l = [0, 1, 2].includes(d.level) ? d.level : 0; newGame([seat(token), { bot: l, name: ['IA novice', 'IA aguerrie', 'IA stratège'][l], avatar: 12 }]); });
  on('play', d => {
    const g = where.get(token)?.game;
    if (!g) return;
    const s = g.players.findIndex(p => p.token === token);
    if (d.round !== g.round || g.players[s].plays) return;
    if (!check(g, s, d.plays)) return socket.emit('err', 'Coup refusé par le serveur.');
    g.players[s].plays = d.plays.map(m => ({ u: m.u, z: m.z }));
    sendGame(g); resolve(g);
  });
  on('leave', () => { leave(token); socket.emit('home'); });
  socket.on('disconnect', () => {
    const t = token;
    if (!t || online(t)) return;
    if (queue === t) queue = null;
    const w = where.get(t);
    if (w?.game) sendGame(w.game);
    if (w?.room) sendRoom(w.room);
    if (w) setTimeout(() => { if (!online(t) && where.get(t) === w) leave(t); }, 90000);
  });
});
setInterval(() => rooms.forEach(r => { if (Date.now() - r.at > 3600000) r.seats.map(x => x.token).forEach(leave); }), 60000);

/* ---------- Client ---------- */
function client() {
  const $ = s => document.querySelector(s), socket = io();
  let D, P, G, R, pick = null, plays = [], deck = [], screen = 'home', ac, end = 0;
  let token, mv = 0.5, sv = 0.7, music = true, sfx = true, edit = 0, dname = '', cat = -1, beat = 0;
  const seen = new Set();
  try { token = localStorage.nx; mv = +(localStorage.nxm || 0.5); sv = +(localStorage.nxs || 0.7); } catch (e) {}
  if (!token) { token = Array.from(crypto.getRandomValues(new Uint32Array(5)), n => n.toString(36)).join('-'); try { localStorage.nx = token; } catch (e) {} }
  const tone = (f, t, type, v) => {
    if (!ac || v <= 0) return;
    const o = ac.createOscillator(), a = ac.createGain();
    o.type = type; o.frequency.value = f;
    a.gain.setValueAtTime(v * 0.2, ac.currentTime);
    a.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + t);
    o.connect(a); a.connect(ac.destination); o.start(); o.stop(ac.currentTime + t);
  };
  const fx = (...f) => sfx && f.forEach((x, i) => setTimeout(() => tone(x, 0.25, 'triangle', sv), i * 90));
  const boom = () => { if (sfx) [90, 67, 51, 43].forEach((f, i) => setTimeout(() => tone(f, 0.4, 'sawtooth', sv), i * 40)); navigator.vibrate?.(150); };
  setInterval(() => {
    if (!music || document.hidden) return;
    const n = beat++, root = (G ? [110, 87, 98, 82] : [131, 110, 87, 98])[(n >> 3) % 4];
    tone(root * [2, 3, 4, 3][n % 4], 0.3, 'sine', mv * 0.6);
    if (n % (G ? 2 : 4) === 0) tone(root / 2, 0.6, 'triangle', mv * 0.7);
  }, 320);
  // Effets de particules et illustrations
  let parts = [];
  function tick() {
    const c = $('#fx'), x = c.getContext('2d');
    x.clearRect(0, 0, c.width, c.height);
    parts = parts.filter(p => p.l-- > 0);
    parts.forEach(p => { p.x += p.dx; p.y += p.dy; p.dy += 0.12; x.globalAlpha = Math.min(1, p.l / 30); x.fillStyle = p.c; x.fillRect(p.x, p.y, p.s, p.s); });
    if (parts.length) requestAnimationFrame(tick);
  }
  function burst(x, y, color, n = 30) {
    const c = $('#fx'), idle = !parts.length;
    c.width = innerWidth; c.height = innerHeight;
    for (let i = 0; i < n && parts.length < 400; i++) parts.push({ x, y, dx: (Math.random() - 0.5) * 9, dy: (Math.random() - 0.7) * 9, s: 2 + Math.random() * 4, l: 30 + Math.random() * 40, c: color });
    if (idle) requestAnimationFrame(tick);
  }
  const SHAPES = ['M20 4l3 5v17h6v4h-7v7h-4v-7h-7v-4h6V9z','M20 4a7 7 0 110 14 7 7 0 110-14M18 18h4l2 19h-8z','M5 5l10 10h10L35 5l-4 19-11 13L9 24z','M19 4h2v6h9v20H10V10h9zM14 17v5h4v-5zm8 0v5h4v-5z','M15 6h10v8l11 4v19h-8V26l-3 11H15l-3-11v11H4V18l11-4z','M20 3c11 6 13 20 11 34l-11-9-11 9C7 23 9 9 20 3zm-6 14l5 3zm12 0l-5 3z','M20 3l15 6c0 15-5 23-15 29C10 32 5 24 5 9z','M4 11l9 9 7-15 7 15 9-9-4 24H8z'];
  const art = c => {
    let k = c.id * 97 + 13;
    const rnd = m => (k = (k * 73 + 41) % 1009) % m;
    const stars = Array.from({ length: 7 }, () => `<circle cx="${rnd(40)}" cy="${rnd(40)}" r="${rnd(3) / 2 + 0.4}" fill="#fff"/>`).join('');
    return `<svg viewBox="0 0 40 40">${stars}<circle cx="20" cy="20" r="${13 + rnd(6)}" fill="none" stroke="hsl(${rnd(360)} 90% 75%)" stroke-dasharray="${2 + rnd(9)} ${2 + rnd(5)}"/><path d="${SHAPES[c.cat]}" fill="hsl(${c.id * 47 % 360} 80% 88%)" stroke="#160d33"/></svg>`;
  };
  const toast = m => { $('#toast').textContent = m; $('#toast').className = 'on'; setTimeout(() => $('#toast').className = '', 2500); };
  const btn = (a, label, v = '') => `<button data-a="${a}" data-v="${v}">${label}</button>`;
  const card = (id, a, v, o = {}) => {
    const c = D.CARDS[id];
    return `<div class="card r${c.r} ${o.cls || ''} ${seen.has(a + v) ? '' : (seen.add(a + v), 'new')}" data-a="${a}" data-v="${v}" style="--h:${id * 47 % 360}" title="${c.t}"><b class="c">${o.cost ?? c.c}</b><b class="p">${o.p ?? c.p}</b>${art(c)}<span>${c.n}</span>${o.full ? `<small>${D.RAR[c.r]}. ${c.t}</small>` : ''}</div>`;
  };
  function render() {
    if (!D || !P) return;
    let h = '';
    if (G) {
      const spent = plays.reduce((n, m) => n + G.hand.find(k => k.u === m.u).cost, 0);
      h = `<header><span>${D.AVA[G.foe.avatar]} ${G.foe.name} ${G.foe.online ? (G.foe.sent ? '✅' : '') : '⚠️ déconnecté'}</span><span>Manche ${G.round}/6 <em id="clock"></em></span></header><div class="board">` +
        G.zones.map((z, i) => {
          const l = z.loc === null ? null : D.LOCS[z.loc];
          return `<section class="${z.power[0] > z.power[1] ? 'lead' : z.power[0] < z.power[1] ? 'behind' : ''}" data-a="zone" data-v="${i}" style="--h:${l ? l[2] : 230}"><u>${l ? ['🌊','⚛️','🌳','🌀','🏰','🏜️','🪐','💀'][z.loc] : '❔'}</u><div class="side">${z.cards[1].map(k => card(k.id, 'info', k.id, { p: k.p })).join('')}</div><div class="loc"><strong>${z.power[1]}</strong><span>${l ? l[0] : 'Zone voilée'}<small>${l ? l[1] : 'Révélée bientôt'}</small></span><strong>${z.power[0]}</strong></div><div class="side">${z.cards[0].map(k => card(k.id, 'info', k.id, { p: k.p })).join('')}${plays.filter(m => m.z === i).map(m => card(G.hand.find(k => k.u === m.u).id, 'undo', m.u, { cls: 'ghost' })).join('')}</div></section>`;
        }).join('') +
        `</div><p>${G.log}</p><div class="hand">${G.hand.filter(k => !plays.some(m => m.u === k.u)).map(k => card(k.id, 'pick', k.u, { cost: k.cost, cls: (pick === k.u ? 'sel ' : '') + (!G.sent && k.cost <= G.energy - spent ? 'ok' : ''), full: 1 })).join('')}</div><footer><span>${D.AVA[G.me.avatar]} ⚡ ${G.energy - spent}</span>${G.result || G.surged ? `<span>Mise ×${G.stake}</span>` : btn('surge', `Surtension ×${G.stake * 2}`)}${G.result ? '' : G.sent ? '<span>En attente de l’adversaire…</span>' : btn('send', 'Terminer la manche')}${btn('leave', G.result ? 'Menu' : 'Abandonner')}</footer><div class="bar">${['👋','😎','😮','🔥','🤝'].map((x, i) => btn('emote', x, i)).join('')}</div>` +
        (G.result ? `<div class="end ${G.result === 'Victoire' ? 'win' : ''}"><h1>${G.result}</h1>${G.level >= 0 ? btn('train', 'Rejouer', G.level) : ''}${btn('leave', 'Retour au menu')}</div>` : '');
    } else if (R) {
      h = `<h1>Salle ${R.code}</h1><p>Envoyez ce code à votre ami.</p>${R.seats.map(s => `<p class="row">${D.AVA[s.avatar]} ${s.name} ${s.online ? '🟢' : '🔴'} ${s.ready ? 'Prêt' : 'Pas prêt'}</p>`).join('')}${btn('ready', 'Prêt / pas prêt')}${R.host ? btn('start', 'Démarrer la partie') : ''}${btn('leave', 'Quitter la salle')}`;
    } else if (screen === 'wait') {
      h = `<div class="spin"></div><p>Recherche d’un adversaire…</p>${btn('leave', 'Annuler')}`;
    } else if (screen !== 'home') {
      const back = btn('go', 'Retour au menu', 'home'), n = P.wins + P.losses + P.draws;
      if (screen === 'play') h = `<h1>Jouer</h1>${btn('quick', 'Partie rapide')}${btn('go', 'Salle privée', 'private')}<h2>Entraînement</h2><div class="bar">${btn('train', 'Facile', 0)}${btn('train', 'Moyen', 1)}${btn('train', 'Difficile', 2)}</div>`;
      if (screen === 'private') h = `<h1>Salle privée</h1>${btn('create', 'Créer une salle privée')}<h2>Rejoindre</h2><input id="code" maxlength="5" placeholder="Code de la salle">${btn('join', 'Rejoindre la salle')}`;
      if (screen === 'deck') h = `<h1>Mes decks</h1>${P.decks.map((d, i) => `<div class="row"><p>${i === P.active ? '⭐ ' : ''}${d.n}: coût moyen ${(d.c.reduce((t, c) => t + D.CARDS[c].c, 0) / 12).toFixed(1)}, ${d.g} parties, ${d.g ? Math.round(d.w * 100 / d.g) : 0}% de victoires</p><div class="bar">${btn('use', 'Choisir', i)}${btn('edit', 'Modifier', i)}${btn('del', 'Supprimer', i)}</div></div>`).join('')}${btn('new', 'Créer un deck')}`;
      if (screen === 'edit' || screen === 'cards') {
        const ed = screen === 'edit';
        h = `<h1>${ed ? 'Modifier le deck' : 'Collection'}</h1>${ed ? `<input id="dname" maxlength="16" value="${dname}">${btn('save', `Enregistrer (${deck.length}/12)`)}` : `<p>${P.unlocked}/104 cartes. 8 de plus par niveau.</p>`}<div class="avas">${btn('cat', 'Tout', -1)}${D.CATS.map((c, i) => btn('cat', c[1], i)).join('')}</div><div class="grid">${D.CARDS.filter(c => cat < 0 || c.cat === cat).map(c => card(c.id, ed ? 'deck' : 'info', c.id, { full: 1, cls: c.id >= P.unlocked ? 'lock' : ed && deck.includes(c.id) ? 'sel' : '' })).join('')}</div>`;
      }
      if (screen === 'profile') h = `<h1>${D.AVA[P.avatar]} ${P.name}</h1><p>Niveau ${P.level}, ${n} parties<br>${P.wins} victoires, ${P.losses} défaites, ${P.draws} nulles<br>${n ? Math.round(P.wins * 100 / n) : 0}% de réussite</p><progress max="100" value="${P.xp % 100}"></progress><div class="bar"><input id="name" maxlength="16" value="${P.name}">${btn('name', 'Enregistrer le pseudo')}</div><div class="avas">${D.AVA.map((a, i) => btn('ava', a, i)).join('')}</div>`;
      if (screen === 'quests') h = `<h1>Missions du jour</h1>${D.MIS.map(([k, t, m, xp]) => `<p class="row">${P.day.done.includes(k) ? '✅' : '⬜'} ${t} (${Math.min(P.day[k], m)}/${m}), ${xp} XP</p>`).join('')}<h2>Succès</h2>${[['Première victoire', P.wins, 1], ['Champion : 10 victoires', P.wins, 10], ['Vétéran : 25 parties', n, 25], ['Démolisseur : 20 destructions', P.kills, 20], ['Ascension : niveau 5', P.level, 5]].map(([t, v, m]) => `<p class="row">${v >= m ? '🏆' : '🔒'} ${t} (${Math.min(v, m)}/${m})</p>`).join('')}`;
      if (screen === 'history') h = `<h1>Historique</h1>${P.history.map(x => `<p class="row">${x}</p>`).join('') || '<p>Jouez une première partie.</p>'}`;
      if (screen === 'settings') h = `<h1>Paramètres</h1>${btn('music', music ? 'Couper la musique' : 'Activer la musique')}<label>Volume de la musique <input id="mv" type="range" min="0" max="1" step="0.1" value="${mv}"></label>${btn('sfx', sfx ? 'Couper les effets' : 'Activer les effets')}<label>Volume des effets <input id="sv" type="range" min="0" max="1" step="0.1" value="${sv}"></label>`;
      if (screen === 'rules') h = `<h1>Règles</h1><p class="row">6 manches. Vous recevez autant d’énergie que le numéro de la manche. Touchez une carte puis une zone, et terminez la manche (75 s). Les deux joueurs révèlent ensemble. Une zone s’ouvre à chacune des 3 premières manches. Gagnez 2 zones sur 3 ; sinon la puissance totale départage.</p>`;
      h += back;
    } else {
      h = `<h1>Nexus Brisé</h1><p>${D.AVA[P.avatar]} ${P.name}, niveau ${P.level}</p>` + [['play','Jouer'],['deck','Mes decks'],['cards','Collection'],['quests','Missions et succès'],['profile','Profil'],['history','Historique'],['settings','Paramètres'],['rules','Règles']].map(([k, t]) => btn('go', t, k)).join('');
    }
    $('#app').innerHTML = h;
  }
  document.addEventListener('click', e => {
    ac = ac || new (window.AudioContext || window.webkitAudioContext)();
    ac.resume();
    $('#zoom').innerHTML = '';
    const el = e.target.closest('[data-a]');
    if (!el) return;
    let a = el.dataset.a, v = +el.dataset.v;
    const zone = el.closest('section');
    if (pick && zone) { a = 'zone'; v = +zone.dataset.v; }
    fx(440);
    if (['quick', 'create', 'ready', 'start', 'leave', 'surge'].includes(a)) socket.emit(a);
    else if (a === 'join') socket.emit('join', { code: $('#code').value });
    else if (a === 'train') socket.emit('train', { level: v });
    else if (a === 'go') { screen = el.dataset.v; deck = [...P.deck]; }
    else if (a === 'deck') { if (deck.includes(v)) deck = deck.filter(x => x !== v); else if (v < P.unlocked && deck.length < 12) deck.push(v); }
    else if (a === 'save') socket.emit('deck', { i: edit, name: dname, c: deck });
    else if (a === 'name') socket.emit('profile', { name: $('#name').value });
    else if (a === 'ava') socket.emit('profile', { avatar: v });
    else if (a === 'music') music = !music;
    else if (a === 'sfx') sfx = !sfx;
    else if (a === 'info') { $('#zoom').innerHTML = card(v, 'shut', v, { full: 1 }); }
    else if (G && !G.sent && !G.result) {
      if (a === 'pick') pick = v;
      if (a === 'undo') plays = plays.filter(m => m.u !== v);
      if (a === 'zone' && !pick && G.zones[v].loc !== null) toast(D.LOCS[G.zones[v].loc].slice(0, 2).join(' : '));
      if (a === 'zone' && pick) {
        const k = G.hand.find(x => x.u === pick), z = G.zones[v];
        const spent = plays.reduce((n, m) => n + G.hand.find(x => x.u === m.u).cost, 0);
        if (!z.open) toast('Cette zone est encore voilée.');
        else if (spent + k.cost > G.energy) toast('Énergie insuffisante.');
        else if (z.cards[0].length + plays.filter(m => m.z === v).length >= (z.loc === 6 ? 2 : 4)) toast('Zone pleine.');
        else { plays.push({ u: pick, z: v }); pick = null; fx(220, 660); }
      }
      if (a === 'send') socket.emit('play', { round: G.round, plays });
    }
    render();
  });
  document.addEventListener('input', e => {
    const { id, value } = e.target;
    if (id === 'dname') dname = value;
    if (id === 'mv') mv = +value;
    if (id === 'sv') sv = +value;
    try { localStorage.nxm = mv; localStorage.nxs = sv; } catch (x) {}
  });
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-a]');
    if (!el) return;
    const a = el.dataset.a, v = +el.dataset.v;
    if (a === 'emote') socket.emit('emote', { i: v });
    if (a === 'new') socket.emit('deck', { op: 'new' });
    if (a === 'use' || a === 'del') socket.emit('deck', { op: a, i: v });
    if (a === 'edit') { edit = v; deck = [...P.decks[v].c]; dname = P.decks[v].n; screen = 'edit'; }
    if (a === 'cat') cat = v;
    if (['edit', 'cat', 'go'].includes(a)) { seen.clear(); render(); }
  });
  let drag;
  const drop = () => { drag?.g?.remove(); drag = null; };
  document.addEventListener('pointerdown', e => { const el = e.target.closest('.hand [data-a=pick]'); if (el) drag = { el, x: e.clientX, y: e.clientY }; });
  document.addEventListener('pointermove', e => {
    if (!drag) return;
    if (!drag.g && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 15) { drag.g = drag.el.cloneNode(true); drag.g.id = 'drag'; document.body.append(drag.g); }
    if (drag.g) { drag.g.style.left = e.clientX - 48 + 'px'; drag.g.style.top = e.clientY - 100 + 'px'; }
  });
  document.addEventListener('pointerup', e => {
    const d = drag;
    drop();
    const z = d?.g && document.elementFromPoint(e.clientX, e.clientY)?.closest('section');
    if (z) { pick = +d.el.dataset.v; z.click(); }
  });
  document.addEventListener('pointercancel', drop);
  setInterval(() => { if (G && !G.result && !G.sent && plays.length && end - Date.now() < 3000) { G.sent = true; socket.emit('play', { round: G.round, plays }); render(); } }, 500);
  socket.on('connect', () => socket.emit('hello', { token }));
  socket.on('disconnect', () => toast('Connexion perdue, reconnexion…'));
  socket.on('data', d => D = d);
  socket.on('profile', p => { P = p; render(); });
  socket.on('home', () => { G = R = null; screen = 'home'; render(); });
  socket.on('waiting', () => { G = R = null; screen = 'wait'; render(); });
  socket.on('room', r => { R = r; G = null; render(); });
  socket.on('game', g => {
    const old = G && !G.result ? G : null, fresh = !old || old.round !== g.round;
    if (!old) seen.clear();
    if (fresh) { plays = []; pick = null; fx(330, 440, 550); }
    G = g; R = null; screen = 'home'; end = Date.now() + g.left; render();
    if (fresh && !g.result) { const b = $('#banner'); b.textContent = 'Manche ' + g.round; b.className = ''; void b.offsetWidth; b.className = 'on'; }
    if (old && g.stake > old.stake) { const b = $('#banner'); b.textContent = 'Surtension ×' + g.stake; b.className = ''; void b.offsetWidth; b.className = 'on'; boom(); }
    let delay = 0;
    document.querySelectorAll('section').forEach((el, i) => {
      const z = g.zones[i], o = old?.zones[i], r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (!o) return;
      if (z.open && !o.open) { burst(x, y, '#9fe8ff', 50); fx(660, 880); }
      z.cards.forEach((side, s) => {
        const before = o.cards[s].map(k => k.id), after = side.map(k => k.id);
        after.filter(id => !before.includes(id)).forEach(id => {
          const c = D.CARDS[id], d = delay, node = el.querySelectorAll('.side')[s ? 0 : 1].querySelector(`[data-v="${id}"]`);
          delay += 550;
          if (node) node.style.animation = `flip .5s ${d}ms backwards`;
          setTimeout(() => {
            burst(x, y, ['#ddd', '#4ab6ff', '#c065ff', '#ffbd3d', '#ff4d8d'][c.r], 20 + c.r * 15);
            fx(c.a ? 780 : 390);
            if (c.r > 2) { fx(523, 659, 784, 1047); el.classList.add('zap'); }
          }, d);
        });
        if (before.some(id => !after.includes(id))) { burst(x, y, '#ff5a1f', 90); boom(); $('#app').classList.add('shake'); setTimeout(() => $('#app').classList.remove('shake'), 500); }
      });
      if (z.power.join() !== o.power.join()) el.querySelectorAll('.loc strong').forEach(n => n.classList.add('bump'));
    });
    if (g.result && !old?.result) {
      const win = g.result === 'Victoire';
      fx(...(win ? [523, 659, 784, 1047, 1319] : [330, 262, 196, 147]));
      for (let i = 0; i < 6; i++) setTimeout(() => burst(Math.random() * innerWidth, win ? Math.random() * innerHeight / 2 : 0, win ? `hsl(${i * 60} 100% 65%)` : '#667', 60), i * 250);
    }
  });
  socket.on('err', toast);
  setInterval(() => { const c = $('#clock'); if (c && G && !G.result) c.textContent = Math.max(0, Math.ceil((end - Date.now()) / 1000)) + ' s'; }, 500);
}

const CSS = `
*{box-sizing:border-box;margin:0}
body{background:radial-gradient(circle at 50% 0,#35246b,#0d0a24 70%) fixed;color:#f1edff;font:15px Barlow,sans-serif;min-height:100vh}
#app{max-width:520px;margin:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
h1,h2{font-family:'Grenze Gotisch',serif;text-align:center}h1{font-size:46px;color:#ffd36b;text-shadow:0 0 24px #b56bff}p{text-align:center;min-height:1em}
button,input{font:inherit;color:inherit;background:#2c2260;border:1px solid #7866d6;border-radius:10px;padding:12px;min-width:0}
button:active{transform:scale(.96);background:#5a3fc0}
.bar,header,footer{display:flex;gap:6px;justify-content:space-between;align-items:center}.bar>*{flex:1}
.avas{display:grid;grid-template-columns:repeat(5,1fr);gap:6px}.row{background:#241b52;padding:12px;border-radius:10px}
.board{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px}
section{background:linear-gradient(hsl(var(--h) 60% 20%),hsl(var(--h) 70% 35%),hsl(var(--h) 60% 20%));background-size:100% 200%;animation:flow 7s ease-in-out infinite alternate;border-radius:45px 45px 12px 12px;padding:5px}
.side{display:grid;grid-template-columns:1fr 1fr;gap:3px;height:154px;align-content:center}
.loc{display:flex;flex-direction:column;align-items:center;text-align:center;min-height:120px;justify-content:space-between}.loc strong{font-size:28px}.loc small{display:block;font-size:11px}
.card{position:relative;height:74px;border:2px solid #aaa;border-radius:8px;background:radial-gradient(circle at 50% 30%,hsl(var(--h) 90% 65%),hsl(var(--h) 60% 18%) 75%);display:flex;flex-direction:column;align-items:center;justify-content:center;overflow:hidden;animation:pop .4s}
.card i{font-size:22px;font-style:normal}.card span{font-size:9px;text-align:center;line-height:1}.card small{font-size:10px;text-align:center;padding:2px}
.card b{position:absolute;top:0;padding:0 4px;background:#000b}.c{left:0;color:#6cf}.p{right:0;color:#fd5}
.r1{border-color:#4ab6ff}.r2{border-color:#c065ff}.r3{border-color:#ffbd3d;box-shadow:0 0 10px #ffbd3d}.r4{border-color:#ff4d8d;animation:pop .4s,glow 1.5s infinite alternate}
.hand{display:flex;gap:6px;overflow-x:auto;padding:10px 2px}.hand .card{flex:0 0 96px;height:146px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:7px}.grid .card{height:155px}
.sel{transform:translateY(-6px);outline:3px solid #fff}.ghost{opacity:.6}.lock{filter:grayscale(1);opacity:.35}
.end{position:fixed;inset:0;background:#0b0820dd;display:flex;flex-direction:column;justify-content:center;align-items:center;gap:20px;animation:pop .8s}.end h1{color:#f66;font-size:64px}.end.win h1{color:#ffd36b;animation:glow 1s infinite alternate}
#toast{position:fixed;bottom:80px;left:10%;right:10%;background:#fff;color:#1b1240;padding:12px;border-radius:10px;text-align:center;opacity:0;pointer-events:none;transition:.2s}#toast.on{opacity:1}
.card{animation:none}.card.new{animation:pop .4s}.r4,.r4.new{animation:glow 1.5s infinite alternate}
.card svg{width:70%;height:55%}.card::after{content:'';position:absolute;inset:0;pointer-events:none}
.r2::after,.r3::after,.r4::after{background:linear-gradient(115deg,#0000 40%,#fff5 50%,#0000 60%) 0 0/300% 100%;animation:shine 3s infinite}
.card:hover{filter:brightness(1.2)}
section{position:relative;overflow:hidden}section u{position:absolute;top:35%;left:20%;font-size:60px;text-decoration:none;opacity:.2;animation:float 4s ease-in-out infinite alternate;pointer-events:none}
.zap{box-shadow:inset 0 0 30px #7df;animation:zap .15s 8}.shake{animation:shake .1s 5}.bump{animation:bump .6s}
#fx{position:fixed;inset:0;pointer-events:none;z-index:5}
#banner{position:fixed;top:40%;left:0;right:0;text-align:center;font:52px 'Grenze Gotisch',serif;color:#ffd36b;opacity:0;pointer-events:none;z-index:4}#banner.on{animation:banner 1.2s}
.spin{width:70px;height:70px;margin:30px auto;border:6px solid #7866d6;border-top-color:#ffd36b;border-radius:50%;animation:spin 1s linear infinite}
label{display:flex;flex-direction:column}progress{width:100%}
@keyframes shine{to{background-position:-300% 0}}
@keyframes float{to{transform:translateY(-20px) rotate(8deg)}}
@keyframes zap{50%{filter:brightness(2)}}
@keyframes shake{50%{transform:translateX(7px)}}
@keyframes bump{50%{transform:scale(1.7);color:#ffd36b}}
@keyframes banner{20%,70%{opacity:1;transform:scale(1.15)}}
@keyframes spin{to{transform:rotate(360deg)}}
.hand .card{touch-action:pan-x;user-select:none}.card.ok{box-shadow:0 0 12px #6f8}
#drag{position:fixed;width:96px;height:146px;z-index:9;pointer-events:none;transform:rotate(6deg) scale(1.1);animation:none}
section.lead{outline:3px solid #ffd36b}section.behind{outline:3px solid #f65}
#zoom:not(:empty){position:fixed;inset:0;background:#080618e0;display:flex;align-items:center;justify-content:center;z-index:8}
#zoom .card{width:230px;height:340px}#zoom .card span{font-size:22px}#zoom .card small{font-size:15px;padding:10px}#zoom .card b{font-size:26px}
@keyframes flip{from{transform:rotateY(90deg) scale(2);filter:brightness(3)}}
@keyframes pop{from{transform:scale(.3) rotate(-12deg);opacity:0}}
@keyframes glow{to{box-shadow:0 0 22px #ff4d8d;filter:brightness(1.25)}}
@keyframes flow{to{background-position:0 100%}}
@media(prefers-reduced-motion:reduce){*{animation:none!important}}`;

const PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nexus Brisé</title>
<link href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;700&family=Grenze+Gotisch:wght@700&display=swap" rel="stylesheet"><style>${CSS}</style></head>
<body><main id="app"><div class="spin"></div><p>Chargement…</p></main><div id="toast" role="status"></div><div id="banner"></div><div id="zoom"></div><canvas id="fx"></canvas><script src="/socket.io/socket.io.js"></script><script>(${client.toString()})()</script></body></html>`;

app.get('/', (req, res) => res.send(PAGE));
app.get('/health', (req, res) => res.send('ok'));
process.on('unhandledRejection', e => console.error(e));
(async () => {
  if (db) await db.query('CREATE TABLE IF NOT EXISTS players(token TEXT PRIMARY KEY, data JSONB)');
  server.listen(process.env.PORT || 3000, () => console.log('Nexus Brisé en ligne'));
})().catch(e => { console.error('Démarrage impossible', e); process.exit(1); });
