'use strict';

/**
 * Det, der skal holde, når noget går galt: musik der ikke kommer i gang, en
 * husstand der ikke er der endnu, forbindelser der er døde, en gruppe der er
 * ændret bag om ryggen på os.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const { MockHousehold, quietLog } = require('./mock-sonos');
const { SonosSystem } = require('../src/sonos/system');
const { SonosPlayer } = require('../src/sonos/player');
const { SceneRunner } = require('../src/engine/runner');
const { SceneStore } = require('../src/store');
const { setLanguage } = require('../src/i18n');

setLanguage('da');

const STATION = { title: 'City Radio', description: '', uri: 'x-sonosapi-stream:city-radio?sid=1', container: false };
const PLAYLIST = { title: 'Jazz', description: '', uri: 'x-rincon-cpcontainer:1006206cjazz', container: true };
const FAST = { pollMs: 5, settleMs: 200, retryDelays: [15, 15, 15], regroupMs: 5 };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await wait(3);
  }
  throw new Error(`ventede forgæves på ${label}`);
}

const music = (params = {}, step = {}) => ({
  name: 'Musik',
  steps: [
    {
      action: 'groupAndPlay',
      params: { coordinator: 'Kitchen', source: { type: 'favorite', value: 'City Radio' }, membersMode: 'all', ...params },
      ...step,
    },
  ],
});

async function harness(scenes, { rooms = ['Kitchen', 'Study', 'Bedroom'], confirm = FAST } = {}) {
  const household = new MockHousehold(rooms);
  household.favorites = [{ ...STATION }, { ...PLAYLIST }];
  await household.listen();
  const lines = [];
  const note = (level) => (line) => lines.push({ level, line: String(line) });
  const log = { info: note('info'), warn: note('warn'), error: note('error'), debug() {} };
  const system = new SonosSystem({
    log,
    seedHosts: household.players.map((player) => `${player.host}:${player.port}`),
    discoveryTimeout: 50,
    describeTimeoutMs: 300,
    discoverFn: async () => [],
  });
  await system.discover({ force: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonos-rel-'));
  const store = new SceneStore({ storagePath: dir, log: quietLog });
  store.load();
  store.replaceAll(scenes);
  const runner = new SceneRunner({ system, log, getScenes: () => store.scenes, confirm });
  const id = (name) => [...store.scenes.values()].find((scene) => scene.name === name).id;
  return {
    household, system, runner, lines, id,
    kitchen: household.byName('Kitchen'),
    run: (name) => runner.run(id(name), { trigger: 'test' }),
    async close() {
      runner.cancelAll();
      system.stop();
      await household.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Lad de første `times` tryk på play ende som de fem morgener i september:
 * højttaleren svarer OK, buffer, og giver så op uden at sige det.
 */
function failsToStart(household, name, times, { bufferMs = 25 } = {}) {
  const real = household.execute.bind(household);
  let left = times;
  household.execute = (player, action, args) => {
    if (player.name !== name || action !== 'Play' || left <= 0) return real(player, action, args);
    left -= 1;
    player.transportState = 'TRANSITIONING';
    setTimeout(() => {
      if (player.transportState === 'TRANSITIONING') player.transportState = 'STOPPED';
    }, bufferMs);
    return '';
  };
}

const count = (player, action) => player.calls.filter((call) => call.action === action).length;

// ───────────────────────────────────────────────────────── kom der lyd?

test('en station der svarer OK og aldrig spiller, bliver startet igen', async (t) => {
  const h = await harness([music()]);
  t.after(() => h.close());
  failsToStart(h.household, 'Kitchen', 1);

  const result = await h.run('Musik');
  assert.equal(h.kitchen.transportState, 'PLAYING', 'der er musik i køkkenet');
  assert.equal(result.ok, true);
  assert.match(result.steps[0].detail, /spillede i forsøg 2/);
  assert.equal(count(h.kitchen, 'SetAVTransportURI'), 2, 'kilden er indlæst forfra, ikke bare trykket play på');
  assert.ok(h.lines.some((entry) => entry.level === 'warn' && /begyndte aldrig at spille/.test(entry.line)));
});

test('også når stationen stod på højttaleren i forvejen', async (t) => {
  // Den vej, morgenradioen gik: transporten stod på stationen fra aftenen før,
  // så den blev kun trykket play på. Andet forsøg skal hente den forfra.
  const h = await harness([music()]);
  t.after(() => h.close());
  await h.run('Musik');
  h.kitchen.transportState = 'STOPPED';
  h.kitchen.calls.length = 0;
  failsToStart(h.household, 'Kitchen', 1);

  const result = await h.run('Musik');
  assert.equal(result.ok, true);
  assert.equal(h.kitchen.transportState, 'PLAYING');
  assert.equal(count(h.kitchen, 'SetAVTransportURI'), 1);
});

test('en scene der aldrig får lyd, siger det', async (t) => {
  const h = await harness([music()]);
  t.after(() => h.close());
  failsToStart(h.household, 'Kitchen', Infinity);

  const result = await h.run('Musik');
  assert.equal(result.ok, false);
  assert.match(result.steps[0].detail, /Kitchen tog imod "City Radio", men begyndte aldrig at spille/);
  assert.equal(count(h.kitchen, 'Play'), 4, 'ét forsøg og tre til, ikke i det uendelige');
  assert.equal(h.runner.running.size, 0);
});

test('en kilde der bliver afvist flere gange, får lov at komme sig', async (t) => {
  const h = await harness([music({ source: { type: 'favorite', value: 'Jazz' } })]);
  t.after(() => h.close());
  h.household.failOnce('Kitchen', 'AddURIToQueue', 501, 2);

  const result = await h.run('Musik');
  assert.equal(result.ok, true, result.steps[0].detail);
  assert.equal(h.kitchen.transportState, 'PLAYING');
  assert.equal(h.household.membersOf(h.kitchen.uuid).length, 3, 'og gruppen blev samlet imens');
});

test('et trin der skal stoppe scenen ved fejl, gør det med det samme', async (t) => {
  const h = await harness([
    {
      name: 'Stop',
      mode: 'sequential',
      steps: [
        { action: 'playFavorite', stopOnError: true, target: { type: 'players', names: ['Kitchen'] }, params: { favorite: 'Jazz' } },
        { action: 'setVolume', target: { type: 'players', names: ['Study'] }, params: { volume: 77 } },
      ],
    },
  ]);
  t.after(() => h.close());
  h.household.failOn('Kitchen', 'AddURIToQueue', 501);

  const result = await h.run('Stop');
  assert.equal(result.ok, false);
  assert.notEqual(h.household.byName('Study').volume, 77);
  assert.equal(count(h.kitchen, 'AddURIToQueue'), 1);
});

test('trykker nogen pause imens, bliver der stille', async (t) => {
  const h = await harness(
    [music(), { name: 'Stilhed', steps: [{ action: 'pause', target: { type: 'all' } }] }],
    { confirm: { ...FAST, retryDelays: [80, 80] } },
  );
  t.after(() => h.close());
  failsToStart(h.household, 'Kitchen', 1);

  const running = h.run('Musik');
  await until(() => h.lines.some((entry) => /prøver igen/.test(entry.line)), 'første nye forsøg');
  await h.run('Stilhed');
  const result = await running;
  await wait(120);
  assert.equal(count(h.kitchen, 'Play'), 1, 'scenen startede ikke musikken igen');
  assert.notEqual(h.kitchen.transportState, 'PLAYING');
  assert.equal(result.ok, true, 'det var ikke en fejl');
});

test('sætter nogen andet på i Sonos-appen imens, får det lov at spille', async (t) => {
  const h = await harness([music()], { confirm: { ...FAST, retryDelays: [80, 80] } });
  t.after(() => h.close());
  failsToStart(h.household, 'Kitchen', 1);

  const running = h.run('Musik');
  await until(() => h.lines.some((entry) => /prøver igen/.test(entry.line)), 'første nye forsøg');
  h.kitchen.currentUri = 'x-sonosapi-stream:noget-andet';
  h.kitchen.transportState = 'PLAYING';
  await running;
  assert.equal(h.kitchen.currentUri, 'x-sonosapi-stream:noget-andet');
});

test('en scene der selv sætter på pause til sidst, bliver ikke startet igen', async (t) => {
  const h = await harness([
    {
      name: 'Kort',
      mode: 'sequential',
      steps: [
        { action: 'playFavorite', target: { type: 'players', names: ['Kitchen'] }, params: { favorite: 'City Radio' } },
        { action: 'pause', target: { type: 'all' } },
      ],
    },
  ]);
  t.after(() => h.close());
  const result = await h.run('Kort');
  await wait(60);
  assert.equal(result.ok, true);
  assert.equal(h.kitchen.transportState, 'PAUSED_PLAYBACK');
  assert.equal(count(h.kitchen, 'Play'), 1);
});

test('et nyt tryk under ventetiden prøver med det samme', async (t) => {
  const h = await harness([music()], { confirm: { ...FAST, retryDelays: [5000] } });
  t.after(() => h.close());
  failsToStart(h.household, 'Kitchen', 1);

  const first = h.run('Musik');
  await until(() => h.lines.some((entry) => /prøver igen/.test(entry.line)), 'første nye forsøg');
  const started = Date.now();
  const second = await h.run('Musik');
  await first;
  assert.equal(second.ok, true);
  assert.equal(h.kitchen.transportState, 'PLAYING');
  assert.ok(Date.now() - started < 2000, 'uden at vente de fem sekunder ud');
});

// ─────────────────────────────────────────────────────────── grupperingen

test('et rum der afviser at komme med i gruppen, bliver spurgt igen', async (t) => {
  const h = await harness([music()]);
  t.after(() => h.close());
  h.household.failOnce('Study', 'SetAVTransportURI', 501);

  await h.run('Musik');
  assert.equal(h.household.membersOf(h.kitchen.uuid).length, 3);
});

test('et rum der siger ja til gruppen og alligevel ikke er med, bliver sat ind igen', async (t) => {
  const h = await harness([music()]);
  t.after(() => h.close());
  const study = h.household.byName('Study');
  const real = h.household.execute.bind(h.household);
  let lied = false;
  h.household.execute = (player, action, args) => {
    if (player === study && action === 'SetAVTransportURI' && !lied) {
      lied = true;
      return '';
    }
    return real(player, action, args);
  };

  await h.run('Musik');
  assert.equal(h.household.coordinatorOf(study.uuid), h.kitchen.uuid);
  assert.ok(h.lines.some((entry) => /sat ind igen: Study/.test(entry.line)));
});

test('pause rammer den, der leder gruppen nu — ikke den der gjorde det før', async (t) => {
  // Grupperingen ændres i Sonos-appen, og vi ved det ikke endnu. Pause gik til
  // de gamle ledere, som svarede "intet at pause", og musikken fortsatte.
  const h = await harness([
    { name: 'Stilhed', steps: [{ action: 'pause', target: { type: 'players', names: ['Study'] } }] },
  ]);
  t.after(() => h.close());
  h.household.grouping.set(h.household.byName('Study').uuid, h.kitchen.uuid);
  h.kitchen.transportState = 'PLAYING';
  h.system.lastTopologyAt = Date.now() - 20000;

  const result = await h.run('Stilhed');
  assert.equal(result.ok, true);
  assert.equal(h.kitchen.transportState, 'PAUSED_PLAYBACK');
});

test('pause midt i en opstart standser den, i stedet for at blive afvist i stilhed', async (t) => {
  const h = await harness([{ name: 'Stilhed', steps: [{ action: 'pause', target: { type: 'all' } }] }]);
  t.after(() => h.close());
  h.kitchen.transportState = 'TRANSITIONING';
  await h.run('Stilhed');
  assert.equal(h.kitchen.transportState, 'STOPPED');
  assert.equal(count(h.household.byName('Study'), 'Stop'), 0, 'en stille højttaler får fred');
});

test('TV-lyd overlever "pause alt"', async (t) => {
  // En soundbar på TV-indgangen melder PLAYING og afviser Pause. Et Stop ville
  // tage lyden fra fjernsynet.
  const h = await harness([{ name: 'Stilhed', steps: [{ action: 'pause', target: { type: 'all' } }] }]);
  t.after(() => h.close());
  h.kitchen.transportState = 'PLAYING';
  h.household.failOn('Kitchen', 'Pause', 701);
  await h.run('Stilhed');
  assert.equal(h.kitchen.transportState, 'PLAYING');
  assert.equal(count(h.kitchen, 'Stop'), 0);
});

test('et topologisvar fra før vores egen ændring overskriver den ikke', async (t) => {
  const h = await harness([music()]);
  t.after(() => h.close());
  const study = h.system.resolve('Study');
  // Svaret bliver til nu — uden ændringen — og kommer først frem bagefter.
  for (const player of h.household.players) h.household.answerLateFor(player.name, 'GetZoneGroupState', 60);
  const refresh = h.system.refreshTopology();
  await wait(20);
  h.household.grouping.set(study.uuid, h.kitchen.uuid);
  h.system.noteGrouping(study.uuid, h.kitchen.uuid);
  let contradicted = false;
  h.system.on('topology', () => {
    if (study.coordinatorUuid !== h.kitchen.uuid) contradicted = true;
  });
  await refresh;
  assert.equal(contradicted, false);
  assert.equal(study.coordinatorUuid, h.kitchen.uuid);
});

// ───────────────────────────────────────────────────── en højttaler er væk

test('en slukket højttaler holder ikke musikken tilbage i flere sekunder', async (t) => {
  const h = await harness([music({ defaultVolume: 12 })]);
  t.after(() => h.close());
  h.household.asleep.add('Study');
  // Ikke den, topologien hentes fra; det er næste test.
  h.system._topologySource = h.system.resolve('Kitchen');

  const started = Date.now();
  const running = h.run('Musik');
  await until(() => h.kitchen.transportState === 'PLAYING', 'musik i køkkenet', 6000);
  const heard = Date.now() - started;
  assert.ok(heard < 2500, `der gik ${heard} ms`);
  assert.ok(h.lines.some((entry) => /lydstyrke ikke bekræftet på: Study/.test(entry.line)), 'og det står i loggen');
  h.runner.cancelAll();
  await running;
});

test('sover den højttaler topologien hentes fra, bliver de andre spurgt hurtigt', async (t) => {
  const h = await harness([music()]);
  t.after(() => h.close());
  h.system._topologySource = h.system.resolve('Study');
  h.household.asleep.add('Study');
  const started = Date.now();
  await h.system.refreshTopology();
  const took = Date.now() - started;
  assert.ok(took < 2500, `der gik ${took} ms`);
  assert.notEqual(h.system._topologySource?.name, 'Study');
});

test('en leder der er glemt, bliver ledt efter, før scenen giver op', async (t) => {
  const h = await harness([music()]);
  t.after(() => h.close());
  h.system.players.delete(h.kitchen.uuid);
  h.system.lastTopologyAt = Date.now() + 60000; // topologien regnes for frisk
  const result = await h.run('Musik');
  assert.equal(result.ok, true, result.steps[0].detail);
  assert.equal(h.kitchen.transportState, 'PLAYING');
});

test('huset findes, selv om det først vågner efter Homebridge', async (t) => {
  const household = new MockHousehold(['Kitchen', 'Study']);
  await household.listen();
  t.after(() => household.close());
  household.failEverything = true;
  const warnings = [];
  const announced = [];
  const system = new SonosSystem({
    log: { ...quietLog, warn: (line) => warnings.push(line) },
    seedHosts: household.players.map((player) => `${player.host}:${player.port}`),
    describeTimeoutMs: 30,
    emptyRetryMs: 10,
    discoverFn: async () => [],
  });
  t.after(() => system.stop());
  system.on('newPlayers', (names) => announced.push(names));
  system.startDiscoveryWatch();

  await system.discover({ force: true });
  assert.equal(system.list().length, 0);
  await wait(150); // flere forgæves forsøg
  household.failEverything = false;
  await until(() => system.list().length > 0, 'at huset bliver fundet');
  await wait(20);

  assert.equal(system.list().length, 2, 'fundet uden genstart og uden at vente fem minutter');
  assert.equal(warnings.length, 1, 'advaret én gang, ikke ved hvert forsøg');
  assert.deepEqual(announced, [], 'og ikke meldt som nye højttalere');
});

test('pluginet overvåger huset, også når ingen svarede ved opstart', async (t) => {
  // Overvågningen blev kun startet, hvis nogen svarede. Var Pi'en hurtigst oppe
  // efter et strømsvigt, blev grupperingen aldrig opdateret igen.
  const { EventEmitter } = require('node:events');
  const { SonosControlPlatform } = require('../src/platform');
  const household = new MockHousehold(['Kitchen']);
  await household.listen();
  t.after(() => household.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonos-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = Object.assign(new EventEmitter(), {
    hap: { uuid: { generate: (seed) => seed }, Service: {}, Characteristic: {} },
    user: { storagePath: () => dir },
  });
  const lines = [];
  const log = { ...quietLog, info: (line) => lines.push(line) };
  const platform = new SonosControlPlatform(log, { platform: 'SonosControlPro', language: 'da' }, api);
  t.after(() => platform.stop());
  platform.system.discoverFn = async () => [];
  await platform.start();
  assert.ok(platform.system._topologyTimer, 'grupperingen holdes ved lige');
  assert.ok(platform.system._rediscoverTimer, 'og der bliver ledt videre');

  platform.system.seedHosts = [`127.0.0.1:${household.players[0].port}`];
  await platform.system.discover({ force: true });
  await platform.system.discover({ force: true });
  assert.equal(lines.filter((line) => /Fandt 1 Sonos/.test(line)).length, 1, 'huset meldes, når det er der');
});

// ─────────────────────────────────────────────────────────── forbindelsen

test('"næste nummer" overlever, at højttaleren har lukket forbindelsen imens', async (t) => {
  // En højttaler lukker en ledig forbindelse efter lidt tid. Rammer vores næste
  // kommando lige dér, har den aldrig nået frem — og må gerne sendes igen.
  let nexts = 0;
  const seen = new Set();
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const action = String(request.headers.soapaction).split('#')[1].replace('"', '');
      if (action === 'Next' && seen.has(request.socket)) {
        request.socket.resetAndDestroy();
        return;
      }
      seen.add(request.socket);
      if (action === 'Next') nexts += 1;
      response.end(`<s:Envelope><s:Body><u:${action}Response/></s:Body></s:Envelope>`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const player = new SonosPlayer({ host: '127.0.0.1', port: server.address().port });
  await player.getVolume();
  await wait(10);
  await player.next();
  assert.equal(nexts, 1);
});

test('"næste" på en radiostation er ikke en fejl, og loggen siger hvorfor', async (t) => {
  const h = await harness([
    music(),
    { name: 'Næste', steps: [{ action: 'next', target: { type: 'all', filter: 'playing' } }] },
  ]);
  t.after(() => h.close());
  await h.run('Musik');
  h.household.failOn('Kitchen', 'Next', 711);
  const result = await h.run('Næste');
  assert.equal(result.ok, true);
  assert.ok(h.lines.some((entry) => /Kitchen spiller radio/.test(entry.line)));
});

test('afviser alle højttalere, står årsagen i loggen', async (t) => {
  const h = await harness([
    { name: 'Lyd', steps: [{ action: 'setVolume', target: { type: 'all' }, params: { volume: 10 } }] },
  ]);
  t.after(() => h.close());
  for (const player of h.household.players) h.household.failOn(player.name, 'SetVolume', 501);
  const result = await h.run('Lyd');
  assert.equal(result.ok, false);
  assert.match(result.steps[0].detail, /Action failed/);
});

// ─────────────────────────────────────────────────────────── aktiviteten

test('aktiviteten overlever en genstart, og en ødelagt fil gør ingen skade', async (t) => {
  const { ActivityLog } = require('../src/activity');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonos-act-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = await harness([music()]);
  t.after(() => h.close());

  const before = new ActivityLog({ dir, log: quietLog });
  await h.run('Musik');
  before.save(h.runner.history);
  before.flush();

  const runner = new SceneRunner({ system: h.system, log: quietLog, getScenes: () => new Map() });
  runner.restoreHistory(new ActivityLog({ dir, log: quietLog }).load());
  assert.equal(runner.history[0].sceneName, 'Musik');

  fs.writeFileSync(path.join(dir, 'activity.json'), '{ halv');
  assert.deepEqual(new ActivityLog({ dir, log: quietLog }).load(), []);
  fs.writeFileSync(path.join(dir, 'activity.json'), '{"history":[null,{"sceneName":"x"}]}');
  assert.deepEqual(new ActivityLog({ dir, log: quietLog }).load(), []);
});
