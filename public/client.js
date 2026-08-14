// Se la libreria del server non è arrivata (server spento o riavviato mentre si apriva la
// pagina) senza questa rete di sicurezza tutto il file morirebbe qui e ogni pulsante
// resterebbe muto. Meglio una finta connessione che risponde spiegando il problema.
function socketFinto() {
  return {
    connected: false,
    finto: true,
    on() {},
    emit(evento, payload, cb) {
      if (typeof cb === 'function') {
        cb({ ok: false, error: 'Non sono collegato al server. Controlla che sia acceso e ricarica la pagina.' });
      }
    },
  };
}

let socket;
try {
  socket = typeof io === 'function' ? io() : socketFinto();
} catch (e) {
  socket = socketFinto();
}

let state = null;
let selectedMySlot = null;   // usato per lo scambio del Cavallo
let flipDrawnOnRender = false; // la carta pescata si gira quando compare sul tavolo

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// In una scheda in secondo piano requestAnimationFrame non scatta: senza il timeout
// di riserva la coda delle animazioni resterebbe bloccata e la partita si pianterebbe.
const raf = () =>
  new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, 80);
  });

const VALUE_NAME = { 1: 'Asso', 8: 'Fante', 9: 'Cavallo', 10: 'Re' };
const ORD = ['1ª', '2ª', '3ª', '4ª'];

function cardLabel(c) {
  return `${VALUE_NAME[c.value] || c.value} di ${c.suit}`;
}
function cardSrc(c) {
  return `cards/${c.suit}-${c.value}.jpg`;
}
function ord(i) {
  return ORD[i] || `${i + 1}ª`;
}

// precarica le immagini così le animazioni non sfarfallano
(function preload() {
  for (const s of ['denari', 'coppe', 'spade', 'bastoni']) {
    for (let v = 1; v <= 10; v++) new Image().src = `cards/${s}-${v}.jpg`;
  }
  new Image().src = 'cards/back.jpg';
})();

function makeCard(card, { faceUp = true, size = '' } = {}) {
  const el = document.createElement('div');
  el.className = 'card' + (size ? ' ' + size : '') + (faceUp ? '' : ' is-back');
  const inner = document.createElement('div');
  inner.className = 'card-inner';

  const front = document.createElement('div');
  front.className = 'face front';
  if (card) {
    const img = document.createElement('img');
    img.src = cardSrc(card);
    img.alt = cardLabel(card);
    front.appendChild(img);
  }

  const back = document.createElement('div');
  back.className = 'face back';
  const bimg = document.createElement('img');
  bimg.src = 'cards/back.jpg';
  bimg.alt = 'carta coperta';
  back.appendChild(bimg);

  inner.appendChild(front);
  inner.appendChild(back);
  el.appendChild(inner);
  return el;
}

function showScreen(name) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $('screen-' + name).classList.add('active');
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 3500);
}

function addLog(text) {
  const div = document.createElement('div');
  div.textContent = text;
  $('log').appendChild(div);
  $('log').scrollTop = $('log').scrollHeight;
}

function announce(text, big = false) {
  const a = $('announce');
  a.innerHTML = '';
  if (!text) return;
  const s = document.createElement('span');
  if (big) s.classList.add('big');
  s.textContent = text;
  a.appendChild(s);
}

// ---------- Coda: le animazioni scorrono in ordine, poi si applica lo stato ----------

const queue = [];
let pumping = false;
const flyEls = [];

function enqueue(item) {
  queue.push(item);
  pump();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  document.body.classList.add('is-animating');
  // il finally garantisce che i comandi tornino cliccabili qualunque cosa vada storta
  try {
    while (queue.length) {
      const item = queue.shift();
      try {
        // nessuna animazione può bloccare la partita: dopo 9 secondi si prosegue comunque
        if (item.kind === 'state') applyState(item.s);
        else if (item.kind === 'anim') await Promise.race([playAnim(item.a), sleep(9000)]);
        else if (item.kind === 'peekself') await Promise.race([animPeekSelf(item.p), sleep(9000)]);
      } catch (e) {
        console.error('animazione fallita', e);
      }
    }
  } finally {
    clearFlyLayer();
    document.body.classList.remove('is-animating');
    pumping = false;
  }
}

function clearFlyLayer() {
  while (flyEls.length) flyEls.pop().remove();
}

// ---------- Volo delle carte ----------

function rectOf(el) {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function slotEl(playerId, slot) {
  if (!playerId) return null;
  return document.querySelector(`[data-owner="${CSS.escape(playerId)}"][data-slot="${slot}"]`);
}

function rectOrFallback(el) {
  return rectOf(el || $('deck'));
}

// posizione della carta pescata: il proprio banco oppure il posto accanto all'avversario
function drawnRectFor(playerId) {
  if (state && playerId === state.youId) return rectOf($('drawn-slot'));
  const pod = document.querySelector(`[data-drawn="${CSS.escape(playerId)}"]`);
  return rectOrFallback(pod);
}

function drawnElFor(playerId) {
  if (state && playerId === state.youId) return $('drawn-slot').firstElementChild;
  const pod = document.querySelector(`[data-drawn="${CSS.escape(playerId)}"]`);
  return pod ? pod.firstElementChild : null;
}

async function fly({ from, to, card, startUp, endUp, duration = 620, tilt = 0 }) {
  const el = makeCard(card, { faceUp: startUp });
  el.style.transition = 'none';
  el.style.width = from.width + 'px';
  el.style.height = from.height + 'px';
  el.style.transform = `translate(${from.left}px, ${from.top}px)`;
  $('fly-layer').appendChild(el);
  flyEls.push(el);

  await raf();
  el.style.transition =
    `transform ${duration}ms cubic-bezier(.25,.8,.35,1), width ${duration}ms ease, height ${duration}ms ease`;
  el.style.width = to.width + 'px';
  el.style.height = to.height + 'px';
  el.style.transform = `translate(${to.left}px, ${to.top}px) rotate(${tilt}deg)`;
  if (endUp !== undefined && endUp !== startUp) {
    setTimeout(() => el.classList.toggle('is-back', !endUp), duration * 0.3);
  }
  await sleep(duration + 40);
  return el;
}

function hide(el) {
  if (el) el.style.visibility = 'hidden';
}

// ---------- Le singole animazioni ----------

async function playAnim(a) {
  switch (a.type) {
    case 'draw': return animDraw(a);
    case 'discard': return animDiscard(a);
    case 'swap': return animSwap(a);
    case 'swap9': return animSwap9(a);
    case 'peek': return animPeek(a);
    case 'eights': return animEights(a);
    case 'floopaloo': return animFloopaloo(a);
    case 'reshuffle': return animReshuffle(a);
  }
}

function isMine(a) {
  return state && a.playerId === state.youId;
}

async function animDraw(a) {
  const mine = isMine(a);
  announce(mine ? 'Peschi una carta' : `${a.name} pesca una carta`);
  await fly({
    from: rectOf($('deck')),
    to: drawnRectFor(a.playerId),
    startUp: false,
    duration: 560,
  });
  if (mine) flipDrawnOnRender = true;
  await sleep(mine ? 100 : 320);
}

async function animDiscard(a) {
  const mine = isMine(a);
  const src = drawnElFor(a.playerId);
  const from = src ? rectOf(src) : drawnRectFor(a.playerId);
  hide(src);
  announce(`${mine ? 'Scarti' : a.name + ' scarta'} ${cardLabel(a.card)}`);
  await fly({
    from,
    to: rectOf($('discard-slot')),
    card: a.card,
    startUp: mine,
    endUp: true,
    duration: 600,
  });
  await sleep(mine ? 450 : 1000);
}

async function animSwap(a) {
  const mine = isMine(a);
  const handEl = slotEl(a.playerId, a.slot);
  const handRect = handEl ? rectOf(handEl) : rectOrFallback(null);
  const src = drawnElFor(a.playerId);
  const drawnRect = src ? rectOf(src) : drawnRectFor(a.playerId);
  hide(src);
  hide(handEl);

  announce(
    `${mine ? 'Metti la carta' : a.name + ' mette la carta'} al posto della ${ord(a.slot)} e ` +
    `${mine ? 'scarti' : 'scarta'} ${cardLabel(a.oldCard)}`
  );

  // la carta vecchia esce verso gli scarti, quella pescata entra in mano: insieme
  await Promise.all([
    fly({
      from: handRect,
      to: rectOf($('discard-slot')),
      card: a.oldCard,
      startUp: false,
      endUp: true,
      duration: 640,
    }),
    fly({
      from: drawnRect,
      to: handRect,
      card: mine && state.drawnCard ? state.drawnCard : null,
      startUp: mine,
      endUp: false,
      duration: 640,
      tilt: -4,
    }),
  ]);
  await sleep(mine ? 500 : 1050);
}

async function animSwap9(a) {
  const mine = isMine(a);
  const aEl = slotEl(a.playerId, a.mySlot);
  const bEl = slotEl(a.targetId, a.targetSlot);
  const aRect = aEl ? rectOf(aEl) : rectOrFallback(null);
  const bRect = bEl ? rectOf(bEl) : rectOrFallback(null);
  hide(aEl);
  hide(bEl);

  const meIsTarget = state && a.targetId === state.youId;
  if (mine) {
    announce(`Scambi la tua ${ord(a.mySlot)} carta con la ${ord(a.targetSlot)} di ${a.targetName}`);
  } else if (meIsTarget) {
    announce(`${a.name} scambia la sua ${ord(a.mySlot)} carta con la tua ${ord(a.targetSlot)}`);
  } else {
    announce(`${a.name} scambia la sua ${ord(a.mySlot)} con la ${ord(a.targetSlot)} di ${a.targetName}`);
  }

  await Promise.all([
    fly({ from: aRect, to: bRect, startUp: false, duration: 720, tilt: 8 }),
    fly({ from: bRect, to: aRect, startUp: false, duration: 720, tilt: -8 }),
  ]);
  await sleep(1050);
}

async function animPeek(a) {
  if (isMine(a)) return; // per se stessi ci pensa animPeekSelf
  const el = slotEl(a.playerId, a.slot);
  announce(`${a.name} guarda la sua ${ord(a.slot)} carta`);
  if (el) el.classList.add('glow');
  await sleep(1000);
  if (el) el.classList.remove('glow');
}

async function animPeekSelf(p) {
  if (p.removed) {
    announce(`Era un altro Fante!`);
    await sleep(600);
    return;
  }
  const el = slotEl(state.youId, p.slot);
  announce(`Ricorda: ${cardLabel(p.card)}`);
  if (!el) { await sleep(1200); return; }

  // si gira la carta sul posto, senza coprire il tavolo
  const front = el.querySelector('.face.front');
  if (front && !front.firstChild) {
    const img = document.createElement('img');
    img.src = cardSrc(p.card);
    img.alt = cardLabel(p.card);
    front.appendChild(img);
  }
  el.classList.add('glow');
  el.classList.remove('is-back');
  for (let s = 4; s >= 1; s--) {
    announce(`Ricorda: ${cardLabel(p.card)} — si copre tra ${s}`);
    await sleep(1000);
  }
  el.classList.add('is-back');
  el.classList.remove('glow');
  await sleep(420);
  if (front) front.innerHTML = '';
}

async function animEights(a) {
  const mine = isMine(a);
  announce(`${mine ? 'Hai scoperto' : a.name + ' ha scoperto'} un altro Fante: via entrambi gli 8!`);
  const flights = a.slots.map((slot, i) => {
    const el = slotEl(a.playerId, slot);
    const from = el ? rectOf(el) : rectOrFallback(null);
    hide(el);
    return fly({
      from,
      to: rectOf($('discard-slot')),
      card: a.cards[i],
      startUp: false,
      endUp: true,
      duration: 640,
      tilt: i === 0 ? -6 : 6,
    });
  });
  await Promise.all(flights);
  await sleep(1200);
}

async function animFloopaloo(a) {
  announce(`${isMine(a) ? 'Hai chiamato' : a.name + ' chiama'} FLOOPALOO!`, true);
  await sleep(1600);
}

async function animReshuffle() {
  announce('Mazzo finito: si rimischiano gli scarti');
  const deck = $('deck');
  deck.classList.add('shaking');
  await sleep(850);
  deck.classList.remove('shaking');
}

// ---------- Eventi dal server ----------

socket.on('state', (s) => enqueue({ kind: 'state', s }));
socket.on('anim', (a) => enqueue({ kind: 'anim', a }));
socket.on('peekResult', (p) => enqueue({ kind: 'peekself', p }));
socket.on('log', addLog);
socket.on('errorMsg', toast);

// ---------- Connessione ----------

let giaCollegato = false;

function banner(testo) {
  const b = $('conn-banner');
  if (!b) return;
  if (!testo) return b.classList.add('hidden');
  b.textContent = testo;
  b.classList.remove('hidden');
}

// Un elemento mancante non deve azzerare tutta la pagina lasciando i pulsanti muti.
function on(id, evento, fn) {
  const el = $(id);
  if (!el) {
    console.warn('Elemento mancante nella pagina:', id);
    return;
  }
  el.addEventListener(evento, fn);
}

// Se qualcosa si rompe l'utente deve vederlo, invece di trovarsi i pulsanti che non rispondono.
window.addEventListener('error', (e) => {
  banner('Errore nella pagina. Ricarica con Cmd+R. (' + (e.message || 'errore') + ')');
});

socket.on('connect', () => {
  banner('');
  if (giaCollegato) {
    // dopo una riconnessione il server non ci riconosce più: si riparte da capo
    tornaAllaHome();
    toast('Eri stato disconnesso: la partita è stata chiusa.');
  }
  giaCollegato = true;
});
socket.on('disconnect', () => banner('Connessione persa, sto riprovando...'));
socket.on('connect_error', () => banner('Non riesco a contattare il server. È ancora acceso?'));

// una pagina ripresa dalla cronaca del browser ha un collegamento morto: si ricarica
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});

function tornaAllaHome() {
  state = null;
  queue.length = 0;
  clearFlyLayer();
  document.body.classList.remove('is-animating');
  $('log').innerHTML = '';
  showScreen('home');
}

// se il server non risponde, l'utente deve saperlo invece di restare col pulsante muto
function emitConRisposta(evento, payload, onOk) {
  let risposto = false;
  const timer = setTimeout(() => {
    if (!risposto) $('home-error').textContent = 'Il server non risponde. Controlla che sia acceso e riprova.';
  }, 6000);
  socket.emit(evento, payload, (res) => {
    risposto = true;
    clearTimeout(timer);
    if (!res || !res.ok) $('home-error').textContent = (res && res.error) || 'Errore imprevisto.';
    else if (onOk) onOk(res);
  });
}

// ---------- Schermata iniziale ----------

function nomeScelto() {
  const name = $('input-name').value.trim();
  if (!name) {
    $('home-error').textContent = 'Inserisci il tuo nome.';
    $('input-name').focus();
    return null;
  }
  localStorage.setItem('floopaloo-nome', name);
  return name;
}

on('btn-create', 'click', () => {
  const name = nomeScelto();
  if (!name) return;
  $('home-error').textContent = '';
  emitConRisposta('createRoom', { name });
});

on('btn-join', 'click', () => {
  const name = nomeScelto();
  if (!name) return;
  const code = $('input-code').value.trim().toUpperCase();
  if (code.length !== 4) return ($('home-error').textContent = 'Il codice della stanza ha 4 lettere.');
  $('home-error').textContent = '';
  emitConRisposta('joinRoom', { code, name });
});

// Si può fare tutto anche da tastiera, senza dipendere dal clic del mouse.
function invio(id, azione) {
  on(id, 'keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      azione();
    }
  });
}
invio('input-name', () => {
  const code = $('input-code').value.trim();
  if (code.length === 4) $('btn-join').click();
  else $('btn-create').click();
});
invio('input-code', () => $('btn-join').click());

let numeroBot = 3;
function aggiornaBot() {
  $('bots-count').textContent = numeroBot;
}
on('bots-minus', 'click', () => {
  numeroBot = Math.max(1, numeroBot - 1);
  aggiornaBot();
});
on('bots-plus', 'click', () => {
  numeroBot = Math.min(7, numeroBot + 1);
  aggiornaBot();
});
on('btn-solo', 'click', () => {
  const name = nomeScelto();
  if (!name) return;
  $('home-error').textContent = '';
  emitConRisposta('soloGame', { name, bots: numeroBot });
});

// ---------- Lobby, invito, fine partita ----------

on('btn-start', 'click', () => socket.emit('startGame'));
on('btn-add-bot', 'click', () => socket.emit('addBot'));
on('btn-remove-bot', 'click', () => socket.emit('removeBot'));
on('btn-rematch', 'click', () => socket.emit('rematch'));
on('btn-lobby', 'click', () => socket.emit('backToLobby'));

function esci() {
  socket.emit('leaveRoom');
  tornaAllaHome();
}
on('btn-leave', 'click', esci);
on('btn-leave-end', 'click', esci);

on('btn-copy', 'click', async () => {
  const campo = $('invite-link');
  try {
    await navigator.clipboard.writeText(campo.value);
    toast('Link copiato! Mandalo ai tuoi amici.');
  } catch (e) {
    campo.select();
    document.execCommand('copy');
    toast('Link copiato! Mandalo ai tuoi amici.');
  }
});

// I pulsanti partono spenti nella pagina: si accendono solo ora, a codice caricato.
// Se questo file non gira, restano spenti con la scritta di caricamento, invece di
// sembrare funzionanti e non fare niente.
for (const id of ['btn-create', 'btn-join', 'btn-solo']) {
  const b = $(id);
  if (b) b.disabled = false;
}
if ($('loading-note')) $('loading-note').classList.add('hidden');

// se il collegamento non parte, l'utente deve saperlo subito invece di cliccare a vuoto
if (socket.finto) {
  banner('Gioco non caricato del tutto: il server non risponde. Ricarica la pagina con Cmd+R.');
} else {
  setTimeout(() => {
    if (!socket.connected) banner('Non riesco a collegarmi al server. Controlla che sia acceso, poi ricarica.');
  }, 4000);
}

// invito arrivato per link: si precompila il codice
(function invitoDaLink() {
  const salvato = localStorage.getItem('floopaloo-nome');
  if (salvato) $('input-name').value = salvato;
  const codice = new URLSearchParams(location.search).get('stanza');
  if (!codice) return;
  $('input-code').value = codice.toUpperCase().slice(0, 4);
  const hint = $('join-hint');
  hint.textContent = `Ti hanno invitato nella stanza ${codice.toUpperCase()}: scrivi il tuo nome e premi Entra.`;
  hint.classList.remove('hidden');
})();

// ---------- Applicazione dello stato ----------

function applyState(s) {
  state = s;
  if (s.state === 'lobby') renderLobby();
  else if (s.state === 'playing') renderGame();
  else if (s.state === 'ended') renderEnd();
  clearFlyLayer();
}

function renderLobby() {
  showScreen('lobby');
  $('lobby-code').textContent = state.code;
  $('invite-link').value = `${location.origin}/?stanza=${state.code}`;

  const list = $('lobby-players');
  list.innerHTML = '';
  for (const p of state.players) {
    const li = document.createElement('li');
    li.textContent = (p.isBot ? '🤖 ' : '') + p.name + (p.id === state.youId ? ' (tu)' : '');
    if (p.isBot) li.classList.add('is-bot');
    if (p.id === state.hostId) {
      const tag = document.createElement('span');
      tag.className = 'host-tag';
      tag.textContent = ' ★ host';
      li.appendChild(tag);
    }
    list.appendChild(li);
  }

  const isHost = state.hostId === state.youId;
  const bot = state.players.filter((p) => p.isBot).length;
  const max = state.maxPlayers || 8;
  $('bot-count').textContent = bot;
  $('bot-controls').classList.toggle('hidden', !isHost);
  $('btn-add-bot').disabled = state.players.length >= max;
  $('btn-remove-bot').disabled = bot === 0;
  $('btn-start').classList.toggle('hidden', !isHost);
  $('lobby-wait').classList.toggle('hidden', isHost);
  $('btn-start').disabled = state.players.length < (state.minPlayers || 2);
  $('btn-start').textContent =
    state.players.length < (state.minPlayers || 2)
      ? 'Servono almeno 2 giocatori'
      : `Inizia la partita in ${state.players.length}`;
}

function me() {
  return state.players.find((p) => p.id === state.youId);
}
function isMyTurn() {
  return state.turnPlayerId === state.youId;
}

function renderGame() {
  showScreen('game');
  if (selectedMySlot !== null && !(isMyTurn() && state.phase === 'ability9')) selectedMySlot = null;
  renderOpponents();
  renderCenter();
  renderDrawn();
  renderActions();
  renderMyCards();
  renderTurnText();
  adattaTavolo();
}

// Rimpicciolisce le carte finché il tavolo non entra tutto nello schermo:
// con 8 giocatori servono carte più piccole che con 2.
function adattaTavolo() {
  const radice = document.documentElement;
  let w = Math.min(104, Math.max(58, Math.round(window.innerHeight / 8.2)));
  radice.style.setProperty('--base-w', w + 'px');
  let giri = 0;
  while (radice.scrollHeight > window.innerHeight + 2 && w > 40 && giri++ < 24) {
    w -= 4;
    radice.style.setProperty('--base-w', w + 'px');
  }
}

window.addEventListener('resize', () => {
  if (state && state.state === 'playing') adattaTavolo();
});

function renderTurnText() {
  const turnP = state.players.find((p) => p.id === state.turnPlayerId);
  let text = '';
  if (isMyTurn()) {
    if (state.phase === 'turn') text = 'Tocca a te: pesca oppure chiama Floopaloo';
    else if (state.phase === 'decide') text = 'Clicca una tua carta per sostituirla, oppure scarta';
    else if (state.phase === 'ability8') text = 'Fante: clicca una tua carta per guardarla';
    else if (state.phase === 'ability9')
      text = selectedMySlot === null
        ? 'Cavallo: scegli una tua carta da scambiare'
        : 'Ora scegli la carta di un avversario';
  } else if (turnP) {
    text = `Turno di ${turnP.name}`;
  }
  announce(text);
}

function renderOpponents() {
  const box = $('opponents');
  box.innerHTML = '';
  for (const p of state.players) {
    if (p.id === state.youId) continue;
    const div = document.createElement('div');
    div.className = 'opponent';
    div.dataset.pod = p.id;
    if (p.id === state.turnPlayerId) div.classList.add('active-turn');
    if (!p.connected) div.classList.add('disconnected');

    const name = document.createElement('div');
    name.className = 'opp-name';
    name.textContent = p.name + (p.id === state.floopalooCallerId ? ' 📣' : '');
    div.appendChild(name);

    const row = document.createElement('div');
    row.className = 'opp-row';

    const cards = document.createElement('div');
    cards.className = 'opp-cards';
    for (let i = 0; i < p.cardCount; i++) {
      const c = makeCard(null, { faceUp: false, size: 'small' });
      c.dataset.owner = p.id;
      c.dataset.slot = i;
      // durante l'abilità del Cavallo si sceglie la carta dell'avversario
      if (isMyTurn() && state.phase === 'ability9' && selectedMySlot !== null && p.connected) {
        c.classList.add('clickable');
        c.addEventListener('click', () => {
          socket.emit('swap9', { mySlot: selectedMySlot, targetId: p.id, targetSlot: i });
          selectedMySlot = null;
        });
      }
      cards.appendChild(c);
    }
    row.appendChild(cards);

    // posto della carta pescata dell'avversario: serve anche come bersaglio delle animazioni
    const drawn = document.createElement('div');
    drawn.className = 'opp-drawn';
    drawn.dataset.drawn = p.id;
    if (state.drawnPending && state.turnPlayerId === p.id) {
      drawn.appendChild(makeCard(null, { faceUp: false, size: 'small' }));
    } else {
      const ghost = makeCard(null, { faceUp: false, size: 'small' });
      ghost.style.visibility = 'hidden';
      drawn.appendChild(ghost);
    }
    row.appendChild(drawn);

    div.appendChild(row);
    box.appendChild(div);
  }
}

function renderCenter() {
  $('deck-count').textContent = state.deckCount;
  const slot = $('discard-slot');
  slot.innerHTML = '';
  slot.classList.toggle('has-card', !!state.discardTop);
  if (state.discardTop) slot.appendChild(makeCard(state.discardTop, { faceUp: true }));
}

function renderDrawn() {
  const slot = $('drawn-slot');
  const label = $('drawn-label');
  slot.innerHTML = '';
  const mineTurn = state.turnPlayerId === state.youId;

  if (mineTurn && state.drawnCard) {
    slot.classList.add('has-card');
    const shouldFlip = flipDrawnOnRender;
    flipDrawnOnRender = false;
    const c = makeCard(state.drawnCard, { faceUp: !shouldFlip });
    slot.appendChild(c);
    if (shouldFlip) raf().then(() => c.classList.remove('is-back'));
    label.textContent = 'La tua carta pescata';
  } else {
    slot.classList.remove('has-card');
    label.textContent = '';
  }
}

function renderActions() {
  const box = $('actions');
  box.innerHTML = '';
  if (!isMyTurn()) return;

  const mk = (label, cls, fn) => {
    const btn = document.createElement('button');
    btn.className = 'btn ' + cls;
    btn.textContent = label;
    btn.addEventListener('click', fn);
    box.appendChild(btn);
    return btn;
  };

  if (state.phase === 'turn') {
    mk('Pesca una carta', 'primary', () => socket.emit('draw'));
    if (!state.floopalooCallerId) {
      mk('FLOOPALOO!', 'danger', (ev) => {
        const btn = ev.currentTarget;
        if (btn.dataset.armed) return socket.emit('callFloopaloo');
        btn.dataset.armed = '1';
        btn.textContent = 'Confermi? Clicca di nuovo';
        setTimeout(() => {
          if (btn.isConnected) {
            delete btn.dataset.armed;
            btn.textContent = 'FLOOPALOO!';
          }
        }, 3000);
      });
    }
  } else if (state.phase === 'decide') {
    mk('Scarta la carta pescata', '', () => socket.emit('discardDrawn'));
  } else if (state.phase === 'ability8') {
    mk('Non guardare', '', () => socket.emit('skipAbility'));
  } else if (state.phase === 'ability9') {
    mk('Non scambiare', '', () => {
      selectedMySlot = null;
      socket.emit('skipAbility');
    });
  }
}

function renderMyCards() {
  const m = me();
  const box = $('my-cards');
  box.innerHTML = '';
  if (!m) return;
  $('my-label').textContent = 'Le tue carte' + (state.youId === state.floopalooCallerId ? ' 📣' : '');

  for (let i = 0; i < m.cardCount; i++) {
    const c = makeCard(null, { faceUp: false });
    c.dataset.owner = state.youId;
    c.dataset.slot = i;
    if (isMyTurn()) {
      if (state.phase === 'decide') {
        c.classList.add('clickable');
        c.addEventListener('click', () => socket.emit('swapDrawn', { slot: i }));
      } else if (state.phase === 'ability8') {
        c.classList.add('clickable');
        c.addEventListener('click', () => socket.emit('peek8', { slot: i }));
      } else if (state.phase === 'ability9') {
        c.classList.add('clickable');
        if (selectedMySlot === i) c.classList.add('selected');
        c.addEventListener('click', () => {
          selectedMySlot = selectedMySlot === i ? null : i;
          renderGame();
        });
      }
    }
    box.appendChild(c);
  }
}

function renderEnd() {
  showScreen('end');
  const r = state.results;
  if (!r) return;
  $('winner-banner').textContent =
    (r.winners.length > 1 ? '🏆 Vincono ' : '🏆 Vince ') + r.winners.join(' e ') + ` con ${r.best} punti!`;
  const box = $('results');
  box.innerHTML = '';
  for (const p of r.players) {
    const row = document.createElement('div');
    row.className = 'result-row';
    if (r.winners.includes(p.name)) row.classList.add('winner-row');

    const name = document.createElement('div');
    name.className = 'r-name';
    name.textContent =
      (p.isBot ? '🤖 ' : '') + p.name + (p.id === state.youId ? ' (tu)' : '') + (p.connected ? '' : ' (uscito)');
    row.appendChild(name);

    const cards = document.createElement('div');
    cards.className = 'r-cards';
    for (const c of p.cards) cards.appendChild(makeCard(c, { faceUp: true, size: 'tiny' }));
    row.appendChild(cards);

    const total = document.createElement('div');
    total.className = 'r-total';
    total.textContent = p.total + ' punti';
    row.appendChild(total);
    box.appendChild(row);
  }
  const isHost = state.hostId === state.youId;
  $('btn-rematch').classList.toggle('hidden', !isHost);
  $('btn-lobby').classList.toggle('hidden', !isHost);
  $('end-wait').classList.toggle('hidden', isHost);
}
