const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

// Minimal in-memory stand-in for the Realtime Database API used by models/game.js,
// so the game rules can be exercised without Firebase credentials.
const segments = (p) => p.split('/').filter(Boolean);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isEmpty = (v) =>
  v === null || v === undefined || (typeof v === 'object' && Object.keys(v).length === 0);

class FakeDb {
  constructor() {
    this.root = {};
    this.pushCount = 0;
  }

  get(p) {
    let node = this.root;
    for (const key of segments(p)) {
      if (node === null || typeof node !== 'object' || !(key in node)) return null;
      node = node[key];
    }
    return clone(node);
  }

  write(p, value) {
    const keys = segments(p);
    const last = keys.pop();
    let node = this.root;
    for (const key of keys) {
      if (node[key] === null || typeof node[key] !== 'object') node[key] = {};
      node = node[key];
    }
    if (isEmpty(value)) delete node[last];
    else node[last] = clone(value);
  }

  ref(p) {
    return new FakeRef(this, p);
  }
}

class FakeRef {
  constructor(db, p) {
    this.db = db;
    this.path = p;
  }

  child(p) {
    return new FakeRef(this.db, `${this.path}/${p}`);
  }

  async once() {
    const value = this.db.get(this.path);
    return { exists: () => value !== null, val: () => value };
  }

  async set(value) {
    this.db.write(this.path, value);
  }

  async update(values) {
    for (const [key, value] of Object.entries(values)) {
      this.db.write(`${this.path}/${key}`, value);
    }
  }

  async push(value) {
    const ref = this.child(`k${String(++this.db.pushCount).padStart(6, '0')}`);
    await ref.set(value);
    return ref;
  }

  async remove() {
    this.db.write(this.path, null);
  }

  // Firebase runs the update function against the latest server value and
  // commits atomically; returning undefined aborts the transaction.
  async transaction(update) {
    const next = update(this.db.get(this.path));
    if (next === undefined) {
      return { committed: false, snapshot: await this.once() };
    }
    this.db.write(this.path, next);
    return { committed: true, snapshot: await this.once() };
  }
}

const db = new FakeDb();
require.cache[require.resolve('../config/firebase')] = {
  id: path.resolve(__dirname, '../config/firebase.js'),
  filename: path.resolve(__dirname, '../config/firebase.js'),
  loaded: true,
  exports: { db },
};
const gameModel = require('../models/game');
const { GUESS_POINTS, DRAWER_POINTS } = gameModel.GAME_CONFIG;

// Capture the delayed round advance instead of waiting for real time to pass,
// and tick the clock so consecutive rounds never share a start time.
let scheduled;
const realSetTimeout = global.setTimeout;
const realNow = Date.now;
beforeEach(() => {
  db.root = {};
  scheduled = [];
  global.setTimeout = (fn) => {
    scheduled.push(fn);
    return scheduled.length;
  };
  let clock = 1700000000000;
  Date.now = () => (clock += 1000);
});
afterEach(() => {
  global.setTimeout = realSetTimeout;
  Date.now = realNow;
});

const runScheduled = async () => {
  const pending = scheduled.splice(0);
  for (const fn of pending) await fn();
};

const startedGame = async (playerNames) => {
  const { gameId, playerId: hostId } = await gameModel.createGame('host');
  const players = [hostId];
  for (const name of playerNames) {
    players.push((await gameModel.joinGame(gameId, name)).playerId);
  }
  await gameModel.startGame(gameId, hostId);
  return { gameId, players, game: await gameModel.getGameById(gameId) };
};

test('awards points once when the same player repeats the correct word', async () => {
  const { gameId, players, game } = await startedGame(['alice']);
  const [drawer, guesser] = players;

  await gameModel.addGuess(gameId, guesser, game.currentWord);
  await gameModel.addGuess(gameId, guesser, game.currentWord);

  const after = await gameModel.getGameById(gameId);
  assert.strictEqual(after.players[guesser].score, GUESS_POINTS);
  assert.strictEqual(after.players[drawer].score, DRAWER_POINTS);
  assert.strictEqual(scheduled.length, 1, 'round advance should be scheduled once');
  const guesses = Object.values(after.guesses);
  assert.strictEqual(guesses.length, 2);
  assert.ok(guesses.every((g) => g.isCorrect), 'both guesses still show as correct in chat');
});

test('only the first of two simultaneous correct guesses scores', async () => {
  const { gameId, players, game } = await startedGame(['alice', 'bob']);
  const [drawer, alice, bob] = players;

  await Promise.all([
    gameModel.addGuess(gameId, alice, game.currentWord),
    gameModel.addGuess(gameId, bob, game.currentWord),
  ]);

  const after = await gameModel.getGameById(gameId);
  const scores = [after.players[alice].score, after.players[bob].score].sort();
  assert.deepStrictEqual(scores, [0, GUESS_POINTS]);
  assert.strictEqual(after.players[drawer].score, DRAWER_POINTS);
});

test('every player still gets a turn to draw after a doubled correct guess', async () => {
  const { gameId, players, game } = await startedGame(['alice', 'bob']);
  const [, alice, bob] = players;

  await Promise.all([
    gameModel.addGuess(gameId, alice, game.currentWord),
    gameModel.addGuess(gameId, bob, game.currentWord),
  ]);
  await runScheduled();

  const after = await gameModel.getGameById(gameId);
  assert.strictEqual(after.currentDrawer, alice, 'the next drawer must not be skipped');
  assert.strictEqual(after.currentRound, 1);
});

test('a correct guess in the next round scores again', async () => {
  const { gameId, players, game } = await startedGame(['alice', 'bob']);
  const [, alice, bob] = players;

  await gameModel.addGuess(gameId, bob, game.currentWord);
  await runScheduled();
  const next = await gameModel.getGameById(gameId);
  await gameModel.addGuess(gameId, bob, next.currentWord);

  const after = await gameModel.getGameById(gameId);
  assert.strictEqual(after.currentDrawer, alice);
  assert.strictEqual(after.players[bob].score, 2 * GUESS_POINTS);
  assert.strictEqual(after.players[alice].score, DRAWER_POINTS);
});

test('a delayed advance does not fire after the round already moved on', async () => {
  const { gameId, players, game } = await startedGame(['alice', 'bob']);
  const [, alice, bob] = players;

  await gameModel.addGuess(gameId, bob, game.currentWord);
  // The round timer can expire inside the 3 second celebration window.
  await gameModel.nextRound(gameId);
  await runScheduled();

  const after = await gameModel.getGameById(gameId);
  assert.strictEqual(after.currentDrawer, alice);
});

test('the round timer and the next-round route still advance without a round check', async () => {
  const { gameId, players } = await startedGame(['alice']);
  const [host, alice] = players;

  await gameModel.nextRound(gameId);
  let after = await gameModel.getGameById(gameId);
  assert.strictEqual(after.currentDrawer, alice);
  assert.strictEqual(after.currentRound, 1);

  await gameModel.nextRound(gameId);
  after = await gameModel.getGameById(gameId);
  assert.strictEqual(after.currentDrawer, host);
  assert.strictEqual(after.currentRound, 2);
});

test('a delayed advance does not touch a finished game', async () => {
  const { gameId, players, game } = await startedGame(['alice']);
  const [host, alice] = players;

  await gameModel.addGuess(gameId, alice, game.currentWord);
  await db.ref(`games/${gameId}`).update({ status: 'finished' });
  await runScheduled();

  const after = await gameModel.getGameById(gameId);
  assert.strictEqual(after.status, 'finished');
  assert.strictEqual(after.currentDrawer, host);
});

test('wrong guesses are recorded without scoring', async () => {
  const { gameId, players } = await startedGame(['alice']);
  const [drawer, guesser] = players;

  const result = await gameModel.addGuess(gameId, guesser, 'definitely-not-a-word');

  const after = await gameModel.getGameById(gameId);
  assert.strictEqual(result.isCorrect, false);
  assert.strictEqual(after.players[guesser].score, 0);
  assert.strictEqual(after.players[drawer].score, 0);
  assert.strictEqual(Object.keys(after.guesses).length, 1);
  assert.strictEqual(scheduled.length, 0);
});
