# Floopaloo

Gioco di carte online con le carte napoletane. Vince chi resta con il punteggio più basso, ma le proprie carte non si possono guardare.

## Come si avvia

```bash
npm install
npm start
```

Poi apri http://localhost:3000.

## I tre modi di giocare

**Da solo contro i bot.** Scrivi il nome, scegli quanti bot vuoi al tavolo (da 1 a 7) e premi "Parti contro i bot". La partita comincia subito.

**Con gli amici.** Crea una stanza: ti compare un codice di 4 lettere e un link da copiare. Chi apre il link trova già il codice inserito e deve solo scrivere il nome. In alternativa gli amici possono digitare il codice a mano.

**Amici e bot insieme.** Nella lobby, chi ha creato la stanza può aggiungere o togliere bot con i pulsanti più e meno. Così se siete in due potete giocare in cinque aggiungendo tre bot. Il massimo è 8 giocatori in tutto.

Per giocare fra computer diversi sulla stessa rete di casa, gli altri devono aprire `http://INDIRIZZO-IP-DEL-MAC:3000`. Per giocare via internet serve pubblicare il progetto su un servizio di hosting.

## Le regole

- Ogni giocatore riceve 3 carte coperte che non può guardare. Chi inizia si decide a caso e si distribuisce verso destra.
- Al proprio turno si pesca una carta: si può tenerla al posto di una delle proprie (quella vecchia va negli scarti) oppure scartarla.
- **Fante (8)**: vale 8 e permette di guardare una delle proprie carte. Se si scopre un altro 8, entrambi vanno negli scarti e si resta con una carta in meno.
- **Cavallo (9)**: vale 9 e, quando viene scartato, permette di scambiare alla cieca una propria carta con quella di un altro giocatore.
- **Re (10)**: vale 0 punti.
- Le abilità si attivano sempre quando la carta viene pescata, e sono facoltative.
- Al posto di pescare si può chiamare **Floopaloo**: gli altri giocatori hanno un ultimo turno, poi si rivelano tutte le carte.
- Se il mazzo finisce, si rimischiano gli scarti tranne l'ultima carta scartata.

## Struttura

- `server.js`: regole del gioco, stanze, turni e bot (Node + Express + Socket.IO). I bot vivono dentro al server, quindi non serve avviare nulla a parte.
- `public/`: interfaccia web (`index.html`, `client.js`, `style.css`).
- `public/cards/`: immagini del mazzo napoletano, di pubblico dominio da Wikimedia Commons (autore: Trocche100).

## Note tecniche

Il server manda ai client un evento per ogni mossa prima del nuovo stato di gioco. Il client li mette in coda e li anima uno alla volta, così le mosse degli avversari restano leggibili invece di apparire di colpo. Le carte si ridimensionano da sole in base all'altezza della finestra e al numero di giocatori.
