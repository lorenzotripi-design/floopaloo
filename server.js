const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Le pagine e gli script devono essere sempre quelli aggiornati: una versione vecchia
// rimasta in cache rende la pagina muta. Le immagini delle carte invece non cambiano mai.
app.use(
  express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
      if (/\.(html|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
      else res.setHeader('Cache-Control', 'public, max-age=604800');
    },
  })
);

const PORT = process.env.PORT || 3000;

const SUITS = ['denari', 'coppe', 'spade', 'bastoni'];
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 8;
const BOT_NAMES = ['Ciro', 'Peppe', 'Rosa', 'Nunzia', 'Gennaro', 'Assunta', 'Totò', 'Carmela'];
const TAVOLI = ['verde', 'blu', 'rosso', 'nero', 'legno'];
const MIN_VITE = 1;
const MAX_VITE = 5;

const rooms = new Map();

// ---------------------------------------------------------------- carte

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function makeDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (let value = 1; value <= 10; value++) deck.push({ suit, value });
  }
  return shuffle(deck);
}

function cardPoints(card) {
  return card.value === 10 ? 0 : card.value;
}

function cardName(card) {
  const names = { 1: 'Asso', 8: 'Fante', 9: 'Cavallo', 10: 'Re' };
  return `${names[card.value] || card.value} di ${card.suit}`;
}

function manoPunti(p) {
  return p.cards.reduce((s, c) => s + cardPoints(c), 0);
}

// ---------------------------------------------------------------- stanze

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += letters[Math.floor(Math.random() * letters.length)];
  } while (rooms.has(code));
  return code;
}

function normalizzaImpostazioni(richieste, attuali) {
  const base = attuali || { vite: 3, tavolo: 'verde' };
  const vite = parseInt(richieste && richieste.vite, 10);
  const tavolo = richieste && richieste.tavolo;
  return {
    vite: Number.isFinite(vite) ? Math.max(MIN_VITE, Math.min(MAX_VITE, vite)) : base.vite,
    tavolo: TAVOLI.includes(tavolo) ? tavolo : base.tavolo,
  };
}

function createRoom(socket, hostName) {
  const code = makeCode();
  const room = {
    code,
    hostId: socket.id,
    players: [],
    // lobby | playing (mano in corso) | handEnd (fra una mano e l'altra) | matchEnd (partita finita)
    state: 'lobby',
    impostazioni: { vite: 3, tavolo: 'verde' },
    deck: [],
    discard: [],
    turnIndex: 0,
    starterIndex: 0,
    numeroMano: 0,
    phase: null, // turn | decide | ability8 | ability9
    drawnCard: null,
    placedEightSlot: null,
    floopalooCallerId: null,
    risultatiMano: null,
    risultatiPartita: null,
    botTimer: null,
  };
  rooms.set(code, room);
  addPlayer(room, socket, hostName);
  return room;
}

function addPlayer(room, socket, name) {
  const player = {
    id: socket.id,
    name: String(name || 'Giocatore').slice(0, 20),
    cards: [],
    connected: true,
    isBot: false,
    vite: room.impostazioni.vite,
    eliminato: false,
  };
  room.players.push(player);
  socket.join(room.code);
  socket.data.roomCode = room.code;
  return player;
}

function addBot(room) {
  if (room.players.length >= MAX_PLAYERS) return null;
  const usati = new Set(room.players.map((p) => p.name));
  const nome = BOT_NAMES.find((n) => !usati.has(n)) || `Bot ${room.players.length + 1}`;
  const bot = {
    id: 'bot-' + Math.random().toString(36).slice(2, 10),
    name: nome,
    cards: [],
    connected: true,
    isBot: true,
    memoria: {},
    vite: room.impostazioni.vite,
    eliminato: false,
  };
  room.players.push(bot);
  return bot;
}

function removeBot(room) {
  for (let i = room.players.length - 1; i >= 0; i--) {
    if (room.players[i].isBot) return room.players.splice(i, 1)[0];
  }
  return null;
}

function getRoom(socket) {
  return rooms.get(socket.data.roomCode);
}

function getPlayer(room, id) {
  return room.players.find((p) => p.id === id);
}

// chi sta giocando la mano: collegato e non ancora eliminato dal torneo
function inGioco(p) {
  return p.connected && !p.eliminato;
}

function giocatoriInGioco(room) {
  return room.players.filter(inGioco);
}

function humansConnected(room) {
  return room.players.filter((p) => !p.isBot && p.connected);
}

function currentPlayer(room) {
  return room.players[room.turnIndex];
}

function destroyRoom(room) {
  if (room.botTimer) clearTimeout(room.botTimer);
  room.botTimer = null;
  rooms.delete(room.code);
}

function leaveCurrentRoom(socket) {
  const room = getRoom(socket);
  if (!room) return;
  socket.leave(room.code);
  socket.data.roomCode = null;
  const p = getPlayer(room, socket.id);
  if (!p) return;

  if (room.state === 'lobby') {
    room.players = room.players.filter((x) => x.id !== socket.id);
  } else {
    p.connected = false;
  }
  log(room, `${p.name} ha lasciato la stanza.`);

  if (humansConnected(room).length === 0) return destroyRoom(room);
  if (room.hostId === socket.id) room.hostId = humansConnected(room)[0].id;
  if (room.state === 'playing' && giocatoriInGioco(room).length < MIN_PLAYERS) {
    endHand(room);
    return;
  }
  broadcast(room);
}

// ---------------------------------------------------------------- messaggi

function log(room, text) {
  io.to(room.code).emit('log', text);
}

// Descrive visivamente una mossa: i client la animano prima di applicare il nuovo stato.
function anim(room, payload) {
  io.to(room.code).emit('anim', payload);
}

function publicStateFor(room, playerId) {
  const cur = currentPlayer(room);
  return {
    code: room.code,
    state: room.state,
    hostId: room.hostId,
    youId: playerId,
    impostazioni: room.impostazioni,
    numeroMano: room.numeroMano,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      cardCount: p.cards.length,
      connected: p.connected,
      isBot: p.isBot,
      vite: p.vite,
      eliminato: p.eliminato,
    })),
    turnPlayerId: room.state === 'playing' && cur ? cur.id : null,
    phase: room.phase,
    deckCount: room.deck.length,
    discardTop: room.discard.length ? room.discard[room.discard.length - 1] : null,
    discardCount: room.discard.length,
    drawnCard: room.state === 'playing' && cur && cur.id === playerId ? room.drawnCard : null,
    drawnPending: !!room.drawnCard,
    floopalooCallerId: room.floopalooCallerId,
    risultatiMano: room.risultatiMano,
    risultatiPartita: room.risultatiPartita,
    maxPlayers: MAX_PLAYERS,
    minPlayers: MIN_PLAYERS,
    minVite: MIN_VITE,
    maxVite: MAX_VITE,
    tavoli: TAVOLI,
  };
}

function broadcast(room) {
  for (const p of room.players) {
    if (p.isBot || !p.connected) continue;
    io.to(p.id).emit('state', publicStateFor(room, p.id));
  }
  scheduleBot(room);
}

// ---------------------------------------------------------------- partita e mani

function startMatch(room) {
  for (const p of room.players) {
    p.vite = room.impostazioni.vite;
    p.eliminato = false;
  }
  room.numeroMano = 0;
  room.risultatiPartita = null;
  room.starterIndex = Math.floor(Math.random() * room.players.length);
  log(room, `Nuova partita: ${room.impostazioni.vite} vite a testa. Chi fa più punti in una mano ne perde una.`);
  startHand(room);
}

// sposta l'indice sul primo giocatore ancora in gioco, partendo da quello indicato
function primoInGiocoDa(room, indice) {
  const n = room.players.length;
  for (let i = 0; i < n; i++) {
    const idx = (indice + i) % n;
    if (inGioco(room.players[idx])) return idx;
  }
  return indice;
}

function startHand(room) {
  room.state = 'playing';
  room.numeroMano++;
  room.deck = makeDeck();
  room.discard = [];
  room.drawnCard = null;
  room.placedEightSlot = null;
  room.floopalooCallerId = null;
  room.risultatiMano = null;

  for (const p of room.players) {
    p.cards = [];
    if (p.isBot) p.memoria = {};
  }

  room.starterIndex = primoInGiocoDa(room, room.starterIndex);
  const n = room.players.length;
  for (let giro = 0; giro < 3; giro++) {
    for (let i = 0; i < n; i++) {
      const p = room.players[(room.starterIndex + i) % n];
      if (inGioco(p)) p.cards.push(room.deck.pop());
    }
  }
  room.turnIndex = room.starterIndex;
  room.phase = 'turn';
  log(room, `Mano ${room.numeroMano}: comincia ${room.players[room.starterIndex].name}.`);
  broadcast(room);
}

function reshuffleIfNeeded(room) {
  if (room.deck.length === 0 && room.discard.length > 1) {
    const top = room.discard.pop();
    room.deck = shuffle(room.discard);
    room.discard = [top];
    log(room, "Il mazzo era finito: gli scarti sono stati rimischiati, tranne l'ultima carta scartata.");
    anim(room, { type: 'reshuffle' });
  }
}

function endTurn(room) {
  room.drawnCard = null;
  room.placedEightSlot = null;
  room.phase = 'turn';
  const n = room.players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (room.turnIndex + step) % n;
    const p = room.players[idx];
    if (!inGioco(p)) continue;
    if (room.floopalooCallerId && p.id === room.floopalooCallerId) {
      // il giro dopo la chiamata è completo, si rivelano le carte
      endHand(room);
      return;
    }
    room.turnIndex = idx;
    broadcast(room);
    return;
  }
  endHand(room);
}

// Fine di una mano: chi ha fatto più punti perde una vita, a zero vite si è fuori.
function endHand(room) {
  room.phase = null;
  room.drawnCard = null;
  if (room.botTimer) {
    clearTimeout(room.botTimer);
    room.botTimer = null;
  }

  const attivi = giocatoriInGioco(room);
  const punteggi = attivi.map((p) => ({ p, punti: manoPunti(p) }));
  const massimo = punteggi.length ? Math.max(...punteggi.map((x) => x.punti)) : 0;
  const minimo = punteggi.length ? Math.min(...punteggi.map((x) => x.punti)) : 0;

  const perdenti = punteggi.filter((x) => x.punti === massimo).map((x) => x.p);
  for (const p of perdenti) {
    p.vite = Math.max(0, p.vite - 1);
    if (p.vite === 0) p.eliminato = true;
  }

  room.risultatiMano = {
    numero: room.numeroMano,
    punteggioPeggiore: massimo,
    punteggioMigliore: minimo,
    giocatori: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      isBot: p.isBot,
      connected: p.connected,
      cards: p.cards,
      punti: attivi.includes(p) ? manoPunti(p) : null,
      vite: p.vite,
      haPersoVita: perdenti.includes(p),
      eliminatoOra: perdenti.includes(p) && p.eliminato,
      eliminato: p.eliminato,
      fuori: !attivi.includes(p),
    })),
  };

  for (const p of perdenti) {
    log(room, `${p.name} fa ${massimo} punti ed è il più alto: perde una vita${p.eliminato ? ' ed è eliminato!' : `, gliene restano ${p.vite}`}.`);
  }

  const superstiti = room.players.filter((p) => p.connected && !p.eliminato);
  if (superstiti.length <= 1) {
    room.state = 'matchEnd';
    const vincitori = superstiti.length === 1 ? superstiti : perdenti; // se cadono tutti insieme è un pari
    room.risultatiPartita = {
      vincitori: vincitori.map((p) => p.name),
      pari: superstiti.length === 0,
      classifica: room.players.map((p) => ({
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        vite: p.vite,
        eliminato: p.eliminato,
      })),
    };
    log(
      room,
      superstiti.length === 1
        ? `${superstiti[0].name} vince la partita!`
        : `Partita pari fra ${vincitori.map((p) => p.name).join(' e ')}.`
    );
  } else {
    room.state = 'handEnd';
  }
  broadcast(room);
}

function nextHand(room) {
  room.starterIndex = primoInGiocoDa(room, (room.starterIndex + 1) % room.players.length);
  startHand(room);
}

// ---------------------------------------------------------------- azioni

function isTurnOf(room, id) {
  return room && room.state === 'playing' && currentPlayer(room) && currentPlayer(room).id === id;
}

function doDraw(room, p) {
  reshuffleIfNeeded(room);
  if (room.deck.length === 0) return false;
  room.drawnCard = room.deck.pop();
  room.phase = 'decide';
  log(room, `${p.name} pesca una carta.`);
  anim(room, { type: 'draw', playerId: p.id, name: p.name });
  broadcast(room);
  return true;
}

function doSwapDrawn(room, p, slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= p.cards.length) return false;
  const old = p.cards[slot];
  const drawn = room.drawnCard;
  p.cards[slot] = drawn;
  room.drawnCard = null;
  room.discard.push(old);
  if (p.isBot) p.memoria[slot] = drawn;
  log(room, `${p.name} tiene la carta pescata e scarta ${cardName(old)}.`);
  // la carta entrata in mano resta segreta: si invia solo quella scartata
  anim(room, { type: 'swap', playerId: p.id, name: p.name, slot, oldCard: old });

  if (drawn.value === 8) {
    room.placedEightSlot = slot;
    room.phase = 'ability8';
    log(room, `${p.name} può guardare una delle sue carte grazie al Fante.`);
    broadcast(room);
  } else {
    endTurn(room);
  }
  return true;
}

function doDiscardDrawn(room, p) {
  const card = room.drawnCard;
  if (!card) return false;
  room.discard.push(card);
  room.drawnCard = null;
  log(room, `${p.name} scarta ${cardName(card)}.`);
  anim(room, { type: 'discard', playerId: p.id, name: p.name, card });

  if (card.value === 8) {
    room.phase = 'ability8';
    log(room, `${p.name} può guardare una delle sue carte grazie al Fante.`);
    broadcast(room);
  } else if (card.value === 9) {
    room.phase = 'ability9';
    log(room, `${p.name} può scambiare una carta con un altro giocatore grazie al Cavallo.`);
    broadcast(room);
  } else {
    endTurn(room);
  }
  return true;
}

function doPeek8(room, p, slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= p.cards.length) return false;
  const card = p.cards[slot];
  const placed = room.placedEightSlot;
  const hasPlaced = placed !== null && placed !== undefined;

  if (card.value === 8 && slot !== placed) {
    const slots = [slot];
    const cards = [card];
    p.cards.splice(slot, 1);
    room.discard.push(card);
    if (hasPlaced) {
      const placedIdx = placed > slot ? placed - 1 : placed;
      const placedCard = p.cards.splice(placedIdx, 1)[0];
      room.discard.push(placedCard);
      slots.push(placed);
      cards.push(placedCard);
    }
    if (p.isBot) p.memoria = {};
    io.to(p.id).emit('peekResult', { slot, card, removed: true });
    log(room, `${p.name} ha scoperto un altro Fante! Entrambi gli 8 vengono scartati, ora ha ${p.cards.length} carte.`);
    anim(room, { type: 'eights', playerId: p.id, name: p.name, slots, cards });
  } else {
    if (p.isBot) p.memoria[slot] = card;
    io.to(p.id).emit('peekResult', { slot, card, removed: false });
    log(room, `${p.name} guarda una delle sue carte.`);
    anim(room, { type: 'peek', playerId: p.id, name: p.name, slot });
  }
  endTurn(room);
  return true;
}

function doSwap9(room, p, mySlot, targetId, targetSlot) {
  const target = getPlayer(room, targetId);
  if (!target || target.id === p.id || !inGioco(target)) return false;
  if (!Number.isInteger(mySlot) || mySlot < 0 || mySlot >= p.cards.length) return false;
  if (!Number.isInteger(targetSlot) || targetSlot < 0 || targetSlot >= target.cards.length) return false;

  const tmp = p.cards[mySlot];
  p.cards[mySlot] = target.cards[targetSlot];
  target.cards[targetSlot] = tmp;
  if (p.isBot) delete p.memoria[mySlot];
  if (target.isBot) delete target.memoria[targetSlot];

  log(room, `${p.name} scambia alla cieca una sua carta con una di ${target.name}.`);
  anim(room, {
    type: 'swap9',
    playerId: p.id,
    name: p.name,
    mySlot,
    targetId: target.id,
    targetSlot,
    targetName: target.name,
  });
  endTurn(room);
  return true;
}

function doSkipAbility(room, p) {
  log(room, `${p.name} rinuncia all'abilità.`);
  endTurn(room);
  return true;
}

function doCallFloopaloo(room, p) {
  if (room.floopalooCallerId) return false;
  room.floopalooCallerId = p.id;
  log(room, `${p.name} chiama FLOOPALOO! Gli altri hanno un ultimo turno.`);
  anim(room, { type: 'floopaloo', playerId: p.id, name: p.name });
  endTurn(room);
  return true;
}

// ---------------------------------------------------------------- bot

function scheduleBot(room) {
  if (room.botTimer) {
    clearTimeout(room.botTimer);
    room.botTimer = null;
  }
  if (room.state !== 'playing') return;
  const p = currentPlayer(room);
  if (!p || !p.isBot) return;
  if (humansConnected(room).length === 0) return;

  const attesa = room.phase === 'turn' ? 1300 : 1000;
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    try {
      botAct(room);
    } catch (e) {
      console.error('errore del bot:', e);
    }
  }, attesa);
}

function botAct(room) {
  if (room.state !== 'playing') return;
  const p = currentPlayer(room);
  if (!p || !p.isBot) return;

  const slotACaso = () => Math.floor(Math.random() * p.cards.length);
  const noti = Object.keys(p.memoria || {})
    .map(Number)
    .filter((s) => s < p.cards.length);
  const ignoti = [];
  for (let i = 0; i < p.cards.length; i++) if (!noti.includes(i)) ignoti.push(i);
  const peggioreNoto = () => {
    let peggiore = null;
    for (const i of noti) {
      if (peggiore === null || cardPoints(p.memoria[i]) > cardPoints(p.memoria[peggiore])) peggiore = i;
    }
    return peggiore;
  };

  if (room.phase === 'turn') {
    const puntiNoti = noti.reduce((s, i) => s + cardPoints(p.memoria[i]), 0);
    const stima = puntiNoti + ignoti.length * 5.5;
    if (!room.floopalooCallerId && p.cards.length <= 3 && stima <= 7 && Math.random() < 0.6) {
      doCallFloopaloo(room, p);
    } else if (!doDraw(room, p)) {
      if (!doCallFloopaloo(room, p)) endTurn(room);
    }
    return;
  }

  if (room.phase === 'decide') {
    const valore = cardPoints(room.drawnCard);
    const peggiore = peggioreNoto();
    if (peggiore !== null && cardPoints(p.memoria[peggiore]) > valore) {
      doSwapDrawn(room, p, peggiore);
    } else if (valore <= 3 && ignoti.length) {
      doSwapDrawn(room, p, ignoti[Math.floor(Math.random() * ignoti.length)]);
    } else {
      doDiscardDrawn(room, p);
    }
    return;
  }

  if (room.phase === 'ability8') {
    const scelta = ignoti.length ? ignoti[Math.floor(Math.random() * ignoti.length)] : slotACaso();
    doPeek8(room, p, scelta);
    return;
  }

  if (room.phase === 'ability9') {
    const peggiore = peggioreNoto();
    const avversari = room.players.filter((x) => x.id !== p.id && inGioco(x) && x.cards.length > 0);
    const valePena = peggiore !== null && cardPoints(p.memoria[peggiore]) >= 6;
    if (avversari.length && (valePena || Math.random() < 0.5)) {
      const target = avversari[Math.floor(Math.random() * avversari.length)];
      doSwap9(room, p, peggiore !== null ? peggiore : slotACaso(), target.id, Math.floor(Math.random() * target.cards.length));
    } else {
      doSkipAbility(room, p);
    }
    return;
  }
}

// ---------------------------------------------------------------- socket

io.on('connection', (socket) => {
  const isHost = (room) => room && room.hostId === socket.id;

  socket.on('createRoom', ({ name, impostazioni } = {}, cb = () => {}) => {
    leaveCurrentRoom(socket);
    const room = createRoom(socket, name);
    room.impostazioni = normalizzaImpostazioni(impostazioni, room.impostazioni);
    room.players[0].vite = room.impostazioni.vite;
    cb({ ok: true, code: room.code });
    broadcast(room);
  });

  socket.on('joinRoom', ({ code, name } = {}, cb = () => {}) => {
    const room = rooms.get(String(code || '').toUpperCase().trim());
    if (!room) return cb({ ok: false, error: 'Stanza non trovata.' });
    if (room.state !== 'lobby') return cb({ ok: false, error: 'La partita è già iniziata.' });
    if (room.players.length >= MAX_PLAYERS) return cb({ ok: false, error: 'La stanza è piena.' });
    leaveCurrentRoom(socket);
    const p = addPlayer(room, socket, name);
    cb({ ok: true, code: room.code });
    log(room, `${p.name} è entrato nella stanza.`);
    broadcast(room);
  });

  // partita immediata contro i soli bot, con le impostazioni scelte
  socket.on('soloGame', ({ name, bots, impostazioni } = {}, cb = () => {}) => {
    leaveCurrentRoom(socket);
    const quanti = Math.max(1, Math.min(MAX_PLAYERS - 1, parseInt(bots, 10) || 1));
    const room = createRoom(socket, name);
    room.impostazioni = normalizzaImpostazioni(impostazioni, room.impostazioni);
    for (let i = 0; i < quanti; i++) addBot(room);
    cb({ ok: true, code: room.code });
    startMatch(room);
  });

  socket.on('setImpostazioni', (nuove = {}) => {
    const room = getRoom(socket);
    if (!isHost(room) || room.state !== 'lobby') return;
    room.impostazioni = normalizzaImpostazioni(nuove, room.impostazioni);
    for (const p of room.players) p.vite = room.impostazioni.vite;
    broadcast(room);
  });

  socket.on('addBot', () => {
    const room = getRoom(socket);
    if (!isHost(room) || room.state !== 'lobby') return;
    if (room.players.length >= MAX_PLAYERS) {
      io.to(socket.id).emit('errorMsg', `Si gioca al massimo in ${MAX_PLAYERS}.`);
      return;
    }
    const bot = addBot(room);
    if (bot) log(room, `${bot.name} (bot) si unisce alla partita.`);
    broadcast(room);
  });

  socket.on('removeBot', () => {
    const room = getRoom(socket);
    if (!isHost(room) || room.state !== 'lobby') return;
    const bot = removeBot(room);
    if (bot) log(room, `${bot.name} (bot) lascia la partita.`);
    else io.to(socket.id).emit('errorMsg', 'Non ci sono bot da togliere.');
    broadcast(room);
  });

  socket.on('startGame', () => {
    const room = getRoom(socket);
    if (!isHost(room) || room.state !== 'lobby') return;
    if (room.players.length < MIN_PLAYERS) {
      io.to(socket.id).emit('errorMsg', `Servono almeno ${MIN_PLAYERS} giocatori: aggiungi un bot o invita un amico.`);
      return;
    }
    startMatch(room);
  });

  socket.on('prossimaMano', () => {
    const room = getRoom(socket);
    if (!isHost(room) || room.state !== 'handEnd') return;
    nextHand(room);
  });

  socket.on('draw', () => {
    const room = getRoom(socket);
    if (!isTurnOf(room, socket.id) || room.phase !== 'turn') return;
    if (!doDraw(room, currentPlayer(room))) {
      io.to(socket.id).emit('errorMsg', 'Non ci sono carte da pescare.');
    }
  });

  socket.on('swapDrawn', ({ slot } = {}) => {
    const room = getRoom(socket);
    if (!isTurnOf(room, socket.id) || room.phase !== 'decide') return;
    doSwapDrawn(room, currentPlayer(room), slot);
  });

  socket.on('discardDrawn', () => {
    const room = getRoom(socket);
    if (!isTurnOf(room, socket.id) || room.phase !== 'decide') return;
    doDiscardDrawn(room, currentPlayer(room));
  });

  socket.on('peek8', ({ slot } = {}) => {
    const room = getRoom(socket);
    if (!isTurnOf(room, socket.id) || room.phase !== 'ability8') return;
    doPeek8(room, currentPlayer(room), slot);
  });

  socket.on('skipAbility', () => {
    const room = getRoom(socket);
    if (!isTurnOf(room, socket.id)) return;
    if (room.phase !== 'ability8' && room.phase !== 'ability9') return;
    doSkipAbility(room, currentPlayer(room));
  });

  socket.on('swap9', ({ mySlot, targetId, targetSlot } = {}) => {
    const room = getRoom(socket);
    if (!isTurnOf(room, socket.id) || room.phase !== 'ability9') return;
    doSwap9(room, currentPlayer(room), mySlot, targetId, targetSlot);
  });

  socket.on('callFloopaloo', () => {
    const room = getRoom(socket);
    if (!isTurnOf(room, socket.id) || room.phase !== 'turn') return;
    if (!doCallFloopaloo(room, currentPlayer(room))) {
      io.to(socket.id).emit('errorMsg', 'Floopaloo è già stato chiamato: gioca il tuo ultimo turno.');
    }
  });

  socket.on('rematch', () => {
    const room = getRoom(socket);
    if (!isHost(room) || room.state !== 'matchEnd') return;
    room.players = room.players.filter((p) => p.connected);
    if (!getPlayer(room, room.hostId) && room.players.length) room.hostId = room.players[0].id;

    if (room.players.length < MIN_PLAYERS) {
      room.state = 'lobby';
      room.risultatiMano = null;
      room.risultatiPartita = null;
      io.to(socket.id).emit('errorMsg', 'Servono almeno 2 giocatori: aggiungi un bot o invita un amico.');
      broadcast(room);
      return;
    }
    startMatch(room);
  });

  socket.on('backToLobby', () => {
    const room = getRoom(socket);
    if (!isHost(room) || (room.state !== 'matchEnd' && room.state !== 'handEnd')) return;
    room.players = room.players.filter((p) => p.connected);
    room.state = 'lobby';
    room.risultatiMano = null;
    room.risultatiPartita = null;
    for (const p of room.players) {
      p.eliminato = false;
      p.vite = room.impostazioni.vite;
    }
    broadcast(room);
  });

  socket.on('leaveRoom', () => {
    leaveCurrentRoom(socket);
  });

  socket.on('disconnect', () => {
    const room = getRoom(socket);
    if (!room) return;
    const p = getPlayer(room, socket.id);
    if (!p) return;

    if (room.state === 'lobby') {
      room.players = room.players.filter((x) => x.id !== socket.id);
      if (humansConnected(room).length === 0) return destroyRoom(room);
      if (room.hostId === socket.id) room.hostId = humansConnected(room)[0].id;
      log(room, `${p.name} ha lasciato la stanza.`);
      broadcast(room);
      return;
    }

    p.connected = false;
    log(room, `${p.name} si è disconnesso.`);

    if (humansConnected(room).length === 0) return destroyRoom(room);
    if (room.hostId === socket.id) room.hostId = humansConnected(room)[0].id;

    if (room.state === 'playing') {
      if (giocatoriInGioco(room).length < MIN_PLAYERS) {
        log(room, 'Giocatori insufficienti, la mano finisce qui.');
        endHand(room);
        return;
      }
      if (currentPlayer(room) && currentPlayer(room).id === socket.id) {
        if (room.drawnCard) {
          room.discard.push(room.drawnCard);
          room.drawnCard = null;
        }
        endTurn(room);
        return;
      }
    }
    broadcast(room);
  });
});

server.listen(PORT, () => {
  console.log(`Floopaloo in ascolto su http://localhost:${PORT}`);
});
