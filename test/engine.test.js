'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { MockHousehold, quietLog } = require('./mock-sonos');
const { SonosSystem } = require('../src/sonos/system');
const { SceneRunner } = require('../src/engine/runner');
const { SceneStore } = require('../src/store');
const { resolveTargets } = require('../src/engine/targets');
const fixture = require('./fixtures/household');
const { setLanguage } = require('../src/i18n');

/** Samme forløb som i drift, bare uden ventetiden. */
const FAST_CONFIRM = { pollMs: 5, settleMs: 300, retryDelays: [10, 10], regroupMs: 5 };

const ROOMS = fixture.ROOMS;

// These tests read the engine's own words back, and they were written in
// Danish. Pin it, so they assert what they mean rather than whatever the
// machine's locale happens to make the default resolve to.
setLanguage('da');

/**
 * Wait until `condition` is true, or give up.
 *
 * A fixed `setTimeout` is a guess about how fast the machine is, and on a
 * machine running five test files at once the guess is wrong often enough to
 * matter — a scene that was supposed to still be running has already finished,
 * and the test fails for a reason that has nothing to do with the plugin.
 */
async function waitFor(condition, { timeoutMs = 4000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Spin up a household, a system pointed at it, a store and a runner. */
async function harness({ scenes = fixture.SCENES, fast = true } = {}) {
  const household = new MockHousehold(ROOMS);
  household.favorites = fixture.FAVORITES;
  household.playlists = fixture.PLAYLISTS;
  await household.listen();

  const system = new SonosSystem({
    log: quietLog,
    // Each mock player answers on its own port on 127.0.0.1, so the seed
    // has to name the port — the same "host:port" form a real config accepts.
    seedHosts: household.players.map((player) => `${player.host}:${player.port}`),
    discoveryTimeout: 200,
    // Never broadcast on the machine's real network. Run this suite in a house
    // that owns Sonos speakers and they answer the sweep, join the fixture,
    // and become candidates for whatever the test is about to do.
    discoverFn: async () => [],
  });
  await system.discover({ force: true });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonos-control-'));
  const store = new SceneStore({ storagePath: dir, log: quietLog });
  store.load();
  store.replaceAll(JSON.parse(JSON.stringify(scenes)));

  if (fast) {
    // Same shape, a tenth of the wall-clock.
    for (const scene of store.scenes.values()) {
      for (const step of scene.steps) {
        step.delayMs = Math.round(step.delayMs / 10);
        if (step.params.volumeDelayMs) step.params.volumeDelayMs = Math.round(step.params.volumeDelayMs / 10);
        if (step.params.groupDelayMs) step.params.groupDelayMs = Math.round(step.params.groupDelayMs / 10);
        if (step.params.modeDelayMs) step.params.modeDelayMs = Math.round(step.params.modeDelayMs / 10);
      }
    }
  }

  const runner = new SceneRunner({ system, log: quietLog, getScenes: () => store.scenes, confirm: FAST_CONFIRM });
  const sceneByName = (name) => [...store.scenes.values()].find((scene) => scene.name === name);

  return {
    household,
    system,
    store,
    runner,
    sceneByName,
    dir,
    async close() {
      runner.cancelAll();
      system.stop();
      await household.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a room name with an accent resolves without one', async (t) => {
  // Sonos room names are whatever the user typed; a scene referring to
  // "Garden Cafe" must still find "Garden Café", or the step silently skips it.
  const h = await harness();
  t.after(() => h.close());

  await h.household.addPlayer('Garden Café');
  await h.system.discover({ force: true });

  assert.equal(h.system.resolve('Garden Café')?.name, 'Garden Café');
  assert.equal(h.system.resolve('garden cafe')?.name, 'Garden Café');
  assert.equal(h.system.resolve('GARDEN CAFÉ')?.name, 'Garden Café');
  assert.equal(h.system.resolve('Garden Cafe '), h.system.resolve('Garden Café'));
});

test('discovery finds every room and reports the topology', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  assert.equal(h.system.list().length, ROOMS.length);
  for (const room of ROOMS) {
    assert.ok(h.system.resolve(room), `${room} should resolve`);
  }
  // Case and punctuation drift should still resolve.
  assert.equal(h.system.resolve('UPSTAIRS LOUNGE')?.name, 'Upstairs Lounge');
  assert.equal(h.system.resolve('upstairs  lounge')?.name, 'Upstairs Lounge');
  assert.equal(h.system.resolve('Findes Ikke'), null);
});

test('"Play City Radio" streams to the leader, drops Living Room and Garage, groups the rest', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.error || 'scene should succeed');

  const kitchen = h.household.byName('Kitchen');
  // A radio favourite is set directly, never queued.
  assert.equal(kitchen.currentUri, 'x-sonosapi-hls:city-radio');
  assert.equal(kitchen.queue.length, 0);
  assert.equal(kitchen.transportState, 'PLAYING');

  // Living Room and Garage stay out of the group.
  const members = h.household.membersOf(kitchen.uuid).map((player) => player.name).sort();
  assert.equal(members.includes('Living Room'), false);
  assert.equal(members.includes('Garage'), false);
  assert.equal(members.length, 12, 'leader plus eleven rooms');

  // Volumes match the fixture exactly.
  assert.equal(h.household.byName('Pantry').volume, 8);
  assert.equal(h.household.byName('Kitchen').volume, 8);
  assert.equal(h.household.byName('Utility Room').volume, 12);
  assert.equal(h.household.byName('Guest Room').volume, 13);
  assert.equal(h.household.byName('Bedroom').volume, 14);
  assert.equal(h.household.byName('Playroom').volume, 13);
  assert.equal(h.household.byName('Upstairs Lounge').volume, 10);
  // Rooms that left the group keep whatever they had.
  assert.equal(h.household.byName('Living Room').volume, 20);
  assert.equal(h.household.byName('Garage').volume, 20);
});

test('volume is set before the group forms, so each room keeps its own level', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });

  const bryggers = h.household.byName('Utility Room');
  const setVolumeAt = bryggers.calls.findIndex((call) => call.action === 'SetVolume');
  const joinAt = bryggers.calls.findIndex(
    (call) => call.action === 'SetAVTransportURI' && String(call.args.CurrentURI).startsWith('x-rincon:'),
  );
  assert.ok(setVolumeAt !== -1 && joinAt !== -1, 'both operations must have happened');
  assert.ok(setVolumeAt < joinAt, 'volume must be set before joining');
});

test('"Background music" queues the Spotify container and turns shuffle on', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Background music').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.error || '');

  const kitchen = h.household.byName('Kitchen');
  // A container favourite goes through the queue.
  assert.deepEqual(kitchen.queue, ['x-rincon-cpcontainer:1006206cjazz']);
  assert.equal(kitchen.currentUri, `x-rincon-queue:${kitchen.uuid}#0`);
  assert.equal(kitchen.playMode, 'SHUFFLE_NOREPEAT');
  assert.equal(h.household.byName('Pantry').volume, 9, 'Pantry has its own level in this flow');
});

test('"Party mode" pulls in every room, including Living Room and Garage', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Party mode').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.error || '');

  const kitchen = h.household.byName('Kitchen');
  const members = h.household.membersOf(kitchen.uuid);
  assert.equal(members.length, ROOMS.length, 'the whole household is one group');
  assert.equal(h.household.byName('Living Room').volume, 40);
  assert.equal(h.household.byName('Garage').volume, 40);
  assert.equal(h.household.byName('Bedroom').volume, 46);
  assert.equal(h.household.byName('Pantry').volume, 39);
});

test('"Pause everything" pauses what is playing and ignores what is not', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  await h.runner.run(h.sceneByName('Party mode').id, { trigger: 'test' });
  const result = await h.runner.run(h.sceneByName('Pause everything').id, { trigger: 'test' });

  assert.equal(result.ok, true, 'idle speakers answering 701 must not fail the scene');
  assert.equal(h.household.byName('Kitchen').transportState, 'PAUSED_PLAYBACK');
});

test('volume up only touches speakers that are actually playing', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  // Two groups: the kitchen trio is playing, everything else is silent.
  const kitchen = h.household.byName('Kitchen');
  for (const name of ['Pantry', 'Dining Room']) {
    h.household.grouping.set(h.household.byName(name).uuid, kitchen.uuid);
  }
  kitchen.transportState = 'PLAYING';
  for (const player of h.household.players) player.volume = 30;
  await h.system.refreshTopology();

  const result = await h.runner.run(h.sceneByName('Volume up').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.error || '');

  assert.equal(h.household.byName('Kitchen').volume, 35);
  assert.equal(h.household.byName('Pantry').volume, 35);
  assert.equal(h.household.byName('Dining Room').volume, 35);
  for (const name of ROOMS.filter((room) => !['Kitchen', 'Pantry', 'Dining Room'].includes(room))) {
    assert.equal(h.household.byName(name).volume, 30, `${name} was silent and must not change`);
  }
});

test('volume down mirrors volume up, and never wakes a silent room', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const office = h.household.byName('Study');
  office.transportState = 'PLAYING';
  for (const player of h.household.players) player.volume = 25;
  await h.system.refreshTopology();

  await h.runner.run(h.sceneByName('Volume down').id, { trigger: 'test' });
  assert.equal(h.household.byName('Study').volume, 20);
  assert.equal(h.household.byName('Living Room').volume, 25);
  assert.equal(h.household.byName('Kitchen').volume, 25);
});

test('when nothing is playing, volume up does nothing at all', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  for (const player of h.household.players) player.volume = 42;
  const result = await h.runner.run(h.sceneByName('Volume up').id, { trigger: 'test' });

  assert.equal(result.ok, true);
  assert.equal(result.steps[0].skipped, true);
  for (const room of ROOMS) assert.equal(h.household.byName(room).volume, 42);
});

test('"Join the living room" groups exactly one room', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Join the living room').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.error || '');

  const kitchen = h.household.byName('Kitchen');
  assert.equal(h.household.coordinatorOf(h.household.byName('Living Room').uuid), kitchen.uuid);
  assert.equal(h.household.membersOf(kitchen.uuid).length, 2);
});

test('one unreachable speaker does not take the scene down with it', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  h.household.failOn('Utility Room', 'SetVolume', 501);
  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });

  assert.equal(result.ok, true, 'the scene still reports success');
  assert.equal(h.household.byName('Guest Room').volume, 13, 'other rooms are unaffected');
  assert.equal(
    h.household.membersOf(h.household.byName('Kitchen').uuid).length,
    12,
    'grouping still completes',
  );
});

test('a scene referencing a room that no longer exists still runs the rest', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Delvist ukendt',
        steps: [
          {
            action: 'setVolume',
            target: { type: 'players', names: ['Study', 'Findes Ikke'], filter: 'any' },
            params: { volume: 33 },
          },
        ],
      },
    ],
  });
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Delvist ukendt').id, { trigger: 'test' });
  assert.equal(result.ok, true);
  assert.equal(h.household.byName('Study').volume, 33);
});

test('re-triggering an on/off scene the other way abandons the first direction', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Musik til/fra',
        switchType: 'stateful',
        steps: [
          { action: 'joinGroup', target: { type: 'all' }, params: { coordinator: 'Kitchen' }, delayMs: 0 },
          { action: 'setVolume', target: { type: 'all' }, params: { volume: 99 }, delayMs: 800 },
        ],
        offSteps: [{ action: 'pause', target: { type: 'all' } }],
      },
    ],
    fast: false,
  });
  t.after(() => h.close());

  const scene = h.sceneByName('Musik til/fra');
  const first = h.runner.run(scene.id, { branch: 'on', trigger: 'test' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const second = h.runner.run(scene.id, { branch: 'off', trigger: 'test' });

  const [a, b] = await Promise.all([first, second]);
  assert.equal(b.ok, true, 'turning it off completes normally');
  assert.equal(a.ok, false, 'an abandoned run is not reported as a success');
  assert.ok(
    a.steps.some((step) => step.aborted),
    "the first run's pending step was dropped rather than firing late",
  );
  assert.notEqual(h.household.byName('Study').volume, 99, 'and it never reached the late step');
});

test('two runs of a volume scene both land — neither cancels the other', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  kitchen.transportState = 'PLAYING';
  for (const player of h.household.players) player.volume = 30;
  await h.system.refreshTopology();

  const scene = h.sceneByName('Volume up');
  const [a, b] = await Promise.all([
    h.runner.run(scene.id, { trigger: 'HomeKit' }),
    h.runner.run(scene.id, { trigger: 'HomeKit' }),
  ]);

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(kitchen.volume, 40, 'two presses of +5 % really is +10 %');
  assert.equal(
    a.steps.concat(b.steps).some((step) => step.detail.includes('fejlede')),
    false,
    'and neither run reports a speaker as failed',
  );
});

test('a chained scene does not shoot the scene that called it', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Barn',
        steps: [{ action: 'joinGroup', target: { type: 'players', names: ['Living Room'] }, params: { coordinator: 'Kitchen' } }],
      },
      {
        name: 'Forælder',
        steps: [
          { action: 'runScene', params: { sceneId: 'PLACEHOLDER' }, delayMs: 0 },
          { action: 'setVolume', target: { type: 'players', names: ['Bedroom'] }, params: { volume: 42 }, delayMs: 120 },
        ],
      },
    ],
    fast: false,
  });
  t.after(() => h.close());

  const child = h.sceneByName('Barn');
  const parent = h.sceneByName('Forælder');
  parent.steps[0].params.sceneId = child.id;

  const result = await h.runner.run(parent.id, { trigger: 'test' });

  assert.equal(result.ok, true, result.steps.map((s) => s.detail).join(' | '));
  assert.equal(
    result.steps.every((step) => !step.aborted),
    true,
    'the parent survived its own child',
  );
  assert.equal(h.household.byName('Bedroom').volume, 42, 'the step after the chain still ran');
});

test('target filters resolve against live grouping', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  h.household.grouping.set(h.household.byName('Pantry').uuid, kitchen.uuid);
  kitchen.transportState = 'PLAYING';
  await h.system.refreshTopology();

  const playing = await resolveTargets(h.system, { type: 'all', filter: 'playing' });
  assert.deepEqual(playing.players.map((player) => player.name).sort(), ['Kitchen', 'Pantry']);

  const group = await resolveTargets(h.system, { type: 'group', coordinator: 'Pantry' });
  assert.deepEqual(group.players.map((player) => player.name).sort(), ['Kitchen', 'Pantry']);

  const except = await resolveTargets(h.system, { type: 'allExcept', names: ['Living Room', 'Study'] });
  assert.equal(except.players.length, ROOMS.length - 2);
  assert.equal(except.players.some((player) => player.name === 'Living Room'), false);

  const one = await resolveTargets(h.system, { type: 'coordinator', coordinator: 'Pantry' });
  assert.deepEqual(one.players.map((player) => player.name), ['Kitchen']);
});

test('a disabled scene is skipped, and a disabled step is left out', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const scene = h.sceneByName('Join the living room');
  scene.enabled = false;
  const skipped = await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(skipped.skipped, true);
  assert.equal(h.household.coordinatorOf(h.household.byName('Living Room').uuid), h.household.byName('Living Room').uuid);

  scene.enabled = true;
  scene.steps[0].enabled = false;
  const empty = await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(empty.steps.length, 0);
});

test('a missing favourite fails loudly with a useful message', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Mangler favorit',
        steps: [{ action: 'playFavorite', target: { type: 'players', names: ['Study'] }, params: { favorite: 'Findes Ikke' } }],
      },
    ],
  });
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Mangler favorit').id, { trigger: 'test' });
  assert.equal(result.ok, false);
  assert.match(result.steps[0].detail, /findes ikke i Sonos/i);
});

test('snapshot and restore put grouping, volume and playback back', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Gem',
        steps: [{ action: 'snapshot', target: { type: 'all' }, params: { slot: 'test' } }],
      },
      {
        name: 'Gendan',
        steps: [{ action: 'restore', params: { slot: 'test', restoreVolume: true, restorePlayback: true } }],
      },
    ],
  });
  t.after(() => h.close());

  for (const player of h.household.players) player.volume = 17;
  const kitchen = h.household.byName('Kitchen');
  h.household.grouping.set(h.household.byName('Pantry').uuid, kitchen.uuid);
  await h.system.refreshTopology();

  await h.runner.run(h.sceneByName('Gem').id, { trigger: 'test' });

  // Wreck it.
  for (const player of h.household.players) player.volume = 90;
  h.household.grouping.set(h.household.byName('Pantry').uuid, h.household.byName('Pantry').uuid);
  await h.system.refreshTopology();

  await h.runner.run(h.sceneByName('Gendan').id, { trigger: 'test' });
  assert.equal(h.household.byName('Study').volume, 17);
  assert.equal(h.household.coordinatorOf(h.household.byName('Pantry').uuid), kitchen.uuid);
});

test('a scene that calls itself is stopped rather than looping forever', async (t) => {
  const h = await harness({ scenes: [{ name: 'Sløjfe', steps: [] }] });
  t.after(() => h.close());

  const scene = h.sceneByName('Sløjfe');
  scene.steps = [{ id: 's1', action: 'runScene', enabled: true, delayMs: 0, params: { sceneId: scene.id }, target: {} }];

  const result = await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(result.steps[0].ok, false);
  assert.match(result.steps[0].detail, /sløjfe/i);
});

test('transport commands are sent to coordinators, not to every follower', async (t) => {
  const h = await harness({
    scenes: [{ name: 'Pause', steps: [{ action: 'pause', target: { type: 'all' } }] }],
  });
  t.after(() => h.close());

  // Put the whole house in one group and start it.
  const kitchen = h.household.byName('Kitchen');
  for (const player of h.household.players) {
    if (player !== kitchen) h.household.grouping.set(player.uuid, kitchen.uuid);
  }
  kitchen.transportState = 'PLAYING';
  await h.system.refreshTopology();
  for (const player of h.household.players) player.calls.length = 0;

  const result = await h.runner.run(h.sceneByName('Pause').id, { trigger: 'test' });
  assert.equal(result.ok, true);
  assert.equal(kitchen.transportState, 'PAUSED_PLAYBACK');

  const pauseCalls = h.household.players.flatMap((player) =>
    player.calls.filter((call) => call.action === 'Pause').map(() => player.name),
  );
  assert.deepEqual(pauseCalls, ['Kitchen'], 'exactly one request for the whole group');
});

test('playing a favourite on a grouped room plays it for that group', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Favorit i gruppe',
        steps: [
          {
            action: 'playFavorite',
            target: { type: 'players', names: ['Pantry'] },
            params: { favorite: 'City Radio' },
          },
        ],
      },
    ],
  });
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  h.household.grouping.set(h.household.byName('Pantry').uuid, kitchen.uuid);
  await h.system.refreshTopology();

  const result = await h.runner.run(h.sceneByName('Favorit i gruppe').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.steps[0]?.detail);
  assert.equal(kitchen.currentUri, 'x-sonosapi-hls:city-radio', 'the coordinator got the stream');
  assert.equal(h.household.byName('Pantry').currentUri, '', 'the follower was left alone');
  assert.equal(
    h.household.coordinatorOf(h.household.byName('Pantry').uuid),
    kitchen.uuid,
    'the group is intact',
  );
});

test('a music scene whose leader is following someone else breaks it out first', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  // Kitchen is currently a follower of Living Room.
  const stue = h.household.byName('Living Room');
  const kitchen = h.household.byName('Kitchen');
  h.household.grouping.set(kitchen.uuid, stue.uuid);
  await h.system.refreshTopology();

  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.error || '');

  assert.equal(h.household.coordinatorOf(kitchen.uuid), kitchen.uuid, 'the leader owns its transport');
  assert.equal(kitchen.currentUri, 'x-sonosapi-hls:city-radio');
  assert.equal(h.household.membersOf(kitchen.uuid).length, 12);
});

// ---------------------------------------------------- regressions & speed

test('a stereo pair resolves to the primary, never to the invisible satellite', async (t) => {
  const h = await harness({ scenes: [{ name: 'Tom', steps: [] }] });
  t.after(() => h.close());

  // Turn Dining Room into an invisible satellite of Pantry, as a bonded pair looks.
  const satellite = h.system.list().find((player) => player.name === 'Dining Room');
  const primary = h.system.resolve('Pantry');
  satellite.name = 'Pantry';
  satellite.invisible = true;
  satellite.coordinatorUuid = primary.uuid;

  const resolved = h.system.resolve('Pantry');
  assert.equal(resolved.uuid, primary.uuid, 'the addressable room wins');
  assert.equal(resolved.invisible, false);
  assert.equal(h.system.list().some((player) => player.invisible), false, 'satellites stay out of the list');
});

test('a step with a blank volume fails loudly instead of muting the house', async (t) => {
  const h = await harness({
    scenes: [
      { name: 'Tom volumen', steps: [{ action: 'setVolume', target: { type: 'all' }, params: {} }] },
    ],
  });
  t.after(() => h.close());

  for (const player of h.household.players) player.volume = 30;
  const result = await h.runner.run(h.sceneByName('Tom volumen').id, { trigger: 'test' });

  assert.equal(result.ok, false);
  assert.match(result.steps[0].detail, /mangler en lydstyrke/i);
  for (const player of h.household.players) {
    assert.equal(player.volume, 30, 'nothing was changed');
  }
});

test('joining a room that is itself a follower targets the real coordinator', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Tilslut',
        steps: [
          {
            action: 'joinGroup',
            target: { type: 'players', names: ['Study'] },
            params: { coordinator: 'Pantry' },
          },
        ],
      },
    ],
  });
  t.after(() => h.close());

  // Pantry currently follows Kitchen.
  const kitchen = h.household.byName('Kitchen');
  h.household.grouping.set(h.household.byName('Pantry').uuid, kitchen.uuid);
  await h.system.refreshTopology();

  const result = await h.runner.run(h.sceneByName('Tilslut').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.steps[0]?.detail);
  assert.equal(
    h.household.coordinatorOf(h.household.byName('Study').uuid),
    kitchen.uuid,
    'Study joined the coordinator, not the follower',
  );
});

test('a saved Sonos playlist is enqueued with empty metadata', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Playliste',
        steps: [
          {
            action: 'playPlaylist',
            target: { type: 'players', names: ['Study'] },
            params: { playlist: 'Saved Queue' },
          },
        ],
      },
    ],
  });
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Playliste').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.steps[0]?.detail);

  const office = h.household.byName('Study');
  const enqueue = office.calls.find((call) => call.action === 'AddURIToQueue');
  assert.ok(enqueue, 'the playlist went through the queue');
  assert.equal(enqueue.args.EnqueuedURI, 'file:///jffs/settings/savedqueues.rsq#1');
  assert.equal(enqueue.args.EnqueuedURIMetaData, '', 'no invented metadata for a saved queue');
});

test('automatic timing finishes a full-house scene without artificial waits', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());

  const startedAt = Date.now();
  const result = await h.runner.run(h.sceneByName('Party mode').id, { trigger: 'test' });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, true, result.error || '');
  assert.ok(elapsed < 1500, `expected well under a second and a half, took ${elapsed} ms`);
  assert.equal(h.household.membersOf(h.household.byName('Kitchen').uuid).length, ROOMS.length);
  assert.equal(h.household.byName('Bedroom').volume, 46);
  assert.equal(h.household.byName('Kitchen').playMode, 'SHUFFLE_NOREPEAT');
});

test('fixed timing places each phase at its offset from the scene start', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());

  const scene = h.sceneByName('Play City Radio');
  scene.steps[0].params.timing = 'fixed';
  scene.steps[0].params.volumeDelayMs = 300;
  scene.steps[0].params.groupDelayMs = 600;

  const startedAt = Date.now();
  const marks = {};
  const bryggers = h.household.byName('Utility Room');
  const originalExecute = h.household.execute.bind(h.household);
  h.household.execute = (player, action, args) => {
    if (player === bryggers && action === 'SetVolume' && !marks.volume) marks.volume = Date.now() - startedAt;
    if (player === bryggers && action === 'SetAVTransportURI' && String(args.CurrentURI).startsWith('x-rincon:')) {
      marks.join = marks.join || Date.now() - startedAt;
    }
    return originalExecute(player, action, args);
  };

  await h.runner.run(scene.id, { trigger: 'test' });

  assert.ok(marks.volume >= 280, `volume phase should wait ~300 ms, saw ${marks.volume}`);
  assert.ok(marks.join >= 580, `group phase should wait ~600 ms, saw ${marks.join}`);
  assert.ok(marks.join < 1200, `phases are measured from the start, not stacked (saw ${marks.join})`);
});

test('a newly added speaker joins the music scenes on its own', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  await h.runner.run(h.sceneByName('Party mode').id, { trigger: 'test' });
  const before = h.household.membersOf(h.household.byName('Kitchen').uuid).length;

  // A new speaker is set up and appears on the network.
  await h.household.addPlayer('Terrasse');
  await h.system.refreshTopology();

  assert.ok(h.system.resolve('Terrasse'), 'the new room is known');

  await h.runner.run(h.sceneByName('Party mode').id, { trigger: 'test' });
  const after = h.household.membersOf(h.household.byName('Kitchen').uuid).length;
  assert.equal(after, before + 1, 'no editing was needed for it to join');
});

test('a grouped speaker reports the group\'s playback state, not its own', async (t) => {
  const h = await harness({ scenes: [{ name: 'Tom', steps: [] }] });
  t.after(() => h.close());

  // The whole house follows Kitchen, which is playing.
  const kitchen = h.household.byName('Kitchen');
  for (const player of h.household.players) {
    if (player !== kitchen) h.household.grouping.set(player.uuid, kitchen.uuid);
  }
  kitchen.transportState = 'PLAYING';
  await h.system.refreshTopology();
  for (const player of h.household.players) player.calls.length = 0;

  const snapshot = await h.system.snapshot({ withState: true });

  assert.equal(snapshot.length, ROOMS.length);
  for (const entry of snapshot) {
    assert.equal(entry.playing, true, `${entry.name} is in a playing group`);
    assert.equal(entry.state, 'PLAYING');
  }

  // And it cost one transport read for the whole group, not fourteen.
  const transportCalls = h.household.players.flatMap((player) =>
    player.calls.filter((call) => call.action === 'GetTransportInfo').map(() => player.name),
  );
  assert.deepEqual(transportCalls, ['Kitchen']);
});

test('an idle household reports every speaker as not playing', async (t) => {
  const h = await harness({ scenes: [{ name: 'Tom', steps: [] }] });
  t.after(() => h.close());

  const snapshot = await h.system.snapshot({ withState: true });
  assert.equal(snapshot.every((entry) => entry.playing === false), true);
  assert.equal(snapshot.every((entry) => entry.nowPlaying === null), true);
});

test('two groups report independently', async (t) => {
  const h = await harness({ scenes: [{ name: 'Tom', steps: [] }] });
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  const office = h.household.byName('Study');
  h.household.grouping.set(h.household.byName('Pantry').uuid, kitchen.uuid);
  kitchen.transportState = 'PLAYING';
  office.transportState = 'STOPPED';
  await h.system.refreshTopology();

  const byName = new Map((await h.system.snapshot({ withState: true })).map((e) => [e.name, e]));
  assert.equal(byName.get('Kitchen').playing, true);
  assert.equal(byName.get('Pantry').playing, true, 'a follower of a playing group is playing');
  assert.equal(byName.get('Study').playing, false);
  assert.equal(byName.get('Living Room').playing, false);
});

test('volume and mute stay per speaker even inside one group', async (t) => {
  const h = await harness({ scenes: [{ name: 'Tom', steps: [] }] });
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  h.household.grouping.set(h.household.byName('Pantry').uuid, kitchen.uuid);
  kitchen.volume = 8;
  h.household.byName('Pantry').volume = 9;
  h.household.byName('Pantry').muted = true;
  await h.system.refreshTopology();

  const byName = new Map((await h.system.snapshot({ withState: true })).map((e) => [e.name, e]));
  assert.equal(byName.get('Kitchen').volume, 8);
  assert.equal(byName.get('Pantry').volume, 9);
  assert.equal(byName.get('Pantry').muted, true);
  assert.equal(byName.get('Kitchen').muted, false);
});

// -------------------------------------------------- queue reuse & timing

test('re-running a playlist scene reuses the queue instead of re-fetching it', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const scene = h.sceneByName('Background music');
  await h.runner.run(scene.id, { trigger: 'test' });

  const kitchen = h.household.byName('Kitchen');
  assert.deepEqual(kitchen.queue, ['x-rincon-cpcontainer:1006206cjazz']);
  const firstUpdateId = kitchen.queueUpdateId;
  kitchen.calls.length = 0;

  const second = await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(second.ok, true, second.error || '');
  assert.match(second.steps[0].detail, /fortsatte/i, 'the log says it continued rather than reloaded');

  assert.equal(
    kitchen.calls.some((call) => call.action === 'AddURIToQueue'),
    false,
    'Spotify was not asked for the playlist a second time',
  );
  assert.equal(
    kitchen.calls.some((call) => call.action === 'RemoveAllTracksFromQueue'),
    false,
    'the queue was not cleared',
  );
  assert.equal(kitchen.queueUpdateId, firstUpdateId, 'the queue is untouched');
  assert.equal(kitchen.transportState, 'PLAYING');
});

test('a queue changed from the Sonos app is reloaded, not reused', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const scene = h.sceneByName('Background music');
  await h.runner.run(scene.id, { trigger: 'test' });

  // Somebody queues something else from the Sonos app.
  const kitchen = h.household.byName('Kitchen');
  kitchen.queue.push('x-sonos-spotify:something-else');
  kitchen.queueUpdateId += 1;
  kitchen.calls.length = 0;

  await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(
    kitchen.calls.some((call) => call.action === 'AddURIToQueue'),
    true,
    'the scene reloaded its own playlist',
  );
  assert.deepEqual(kitchen.queue, ['x-rincon-cpcontainer:1006206cjazz']);
});

test('switching the source away and back reloads the playlist', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  await h.runner.run(h.sceneByName('Background music').id, { trigger: 'test' });
  await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });

  const kitchen = h.household.byName('Kitchen');
  assert.equal(kitchen.currentUri, 'x-sonosapi-hls:city-radio');
  kitchen.calls.length = 0;

  await h.runner.run(h.sceneByName('Background music').id, { trigger: 'test' });
  assert.equal(
    kitchen.calls.some((call) => call.action === 'AddURIToQueue'),
    true,
    'the transport had moved away from the queue, so it is loaded again',
  );
  assert.equal(kitchen.currentUri, `x-rincon-queue:${kitchen.uuid}#0`);
});

test('a radio scene never touches the queue, first time or second', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const first = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.match(first.steps[0].detail, /spiller "City Radio"/i, 'loaded the first time');
  // The second press finds the transport already on the station and only
  // tells it to play — "continued", the same word the queue path uses, but
  // with no queue anywhere near it.
  const second = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.match(second.steps[0].detail, /fortsatte "City Radio"/i, 'continued the second time');
  assert.equal(h.household.byName('Kitchen').queue.length, 0);
  assert.equal(
    h.household.byName('Kitchen').calls.filter((call) => /Queue/.test(call.action)).length,
    0,
    'no queue call was ever made for a stream',
  );
});

test('volume is applied alongside loading the source, not after it', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  // Make the leader slow to load, the way a real Spotify fetch is.
  const kitchen = h.household.byName('Kitchen');
  const originalExecute = h.household.execute.bind(h.household);
  const marks = {};
  const startedAt = Date.now();
  h.household.execute = (player, action, args) => {
    if (player === kitchen && action === 'AddURIToQueue') marks.enqueue = Date.now() - startedAt;
    if (player.name === 'Utility Room' && action === 'SetVolume') marks.volume = Date.now() - startedAt;
    return originalExecute(player, action, args);
  };

  await h.runner.run(h.sceneByName('Background music').id, { trigger: 'test' });

  assert.ok(marks.enqueue !== undefined && marks.volume !== undefined, 'both happened');
  // They overlap: the volume phase does not queue up behind the source load.
  assert.ok(
    Math.abs(marks.volume - marks.enqueue) < 120,
    `volume at ${marks.volume} ms, enqueue at ${marks.enqueue} ms — these should run together`,
  );
});

// ------------------------------------------- concurrency & wasted calls

test('starting a second music scene cancels the first instead of racing it', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const background = h.sceneByName('Background music');
  const radio = h.sceneByName('Play City Radio');

  // Enough latency that the first scene cannot possibly finish before the
  // second is pressed — the point of the test is what happens when two are in
  // flight, and with instant replies that overlap is a matter of luck.
  h.household.latencyMs = 6;

  const first = h.runner.run(background.id, { trigger: 'test' });
  // Press the second once the first is genuinely running, rather than after a
  // fixed delay that a loaded machine turns into "after the first finished".
  await waitFor(() => h.runner.running.size >= 1, { label: 'the first scene to start' });
  const second = h.runner.run(radio.id, { trigger: 'test' });

  const [a, b] = await Promise.all([first, second]);
  assert.equal(b.ok, true, 'the newest press wins and completes');
  assert.equal(h.runner.running.size, 0, 'nothing is left running');
  assert.ok(a.ok === false || a.steps.some((step) => step.skipped), 'the first was interrupted');
  assert.equal(h.household.byName('Kitchen').currentUri, 'x-sonosapi-hls:city-radio');
});

test('a volume scene runs happily alongside a music scene', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());

  // Something is playing, so the volume filter has work to do.
  const kitchen = h.household.byName('Kitchen');
  kitchen.transportState = 'PLAYING';
  await h.system.refreshTopology();

  const music = h.runner.run(h.sceneByName('Background music').id, { trigger: 'test' });
  const volume = await h.runner.run(h.sceneByName('Volume up').id, { trigger: 'test' });
  const musicResult = await music;

  assert.equal(volume.ok, true, 'the volume nudge completed');
  assert.equal(musicResult.ok, true, 'and did not cancel the music scene');
});

test('a repeat press does not re-issue grouping that is already in place', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const scene = h.sceneByName('Party mode');
  await h.runner.run(scene.id, { trigger: 'test' });
  const groupedBefore = h.household.membersOf(h.household.byName('Kitchen').uuid).length;
  for (const player of h.household.players) player.calls.length = 0;

  const second = await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(second.ok, true);
  assert.match(second.steps[0].detail, /allerede på plads/);

  const joins = h.household.players.flatMap((player) =>
    player.calls.filter(
      (call) => call.action === 'SetAVTransportURI' && String(call.args.CurrentURI).startsWith('x-rincon:'),
    ),
  );
  assert.equal(joins.length, 0, 'nobody was told to join a group they were already in');
  assert.equal(
    h.household.membersOf(h.household.byName('Kitchen').uuid).length,
    groupedBefore,
    'the group is unchanged',
  );
});

test('a speaker that has drifted out of the group is pulled back in', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const scene = h.sceneByName('Party mode');
  await h.runner.run(scene.id, { trigger: 'test' });

  // Somebody pulls Study out from the Sonos app.
  const office = h.household.byName('Study');
  h.household.grouping.set(office.uuid, office.uuid);
  await h.system.refreshTopology();
  for (const player of h.household.players) player.calls.length = 0;

  await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(
    h.household.coordinatorOf(office.uuid),
    h.household.byName('Kitchen').uuid,
    'Study is back in the group',
  );
  const joins = office.calls.filter(
    (call) => call.action === 'SetAVTransportURI' && String(call.args.CurrentURI).startsWith('x-rincon:'),
  );
  assert.equal(joins.length, 1, 'exactly the speaker that needed it was told to join');
});

test('the play mode is set without reading it back every time', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const scene = h.sceneByName('Background music');
  await h.runner.run(scene.id, { trigger: 'test' });
  const kitchen = h.household.byName('Kitchen');
  assert.equal(kitchen.playMode, 'SHUFFLE_NOREPEAT');
  kitchen.calls.length = 0;

  await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(
    kitchen.calls.filter((call) => call.action === 'GetTransportSettings').length,
    0,
    'the current mode was remembered, not re-read',
  );
  assert.equal(kitchen.playMode, 'SHUFFLE_NOREPEAT');
});

test('"Join the living room" is a no-op once Living Room is already grouped', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const scene = h.sceneByName('Join the living room');
  await h.runner.run(scene.id, { trigger: 'test' });
  const stue = h.household.byName('Living Room');
  stue.calls.length = 0;

  const second = await h.runner.run(scene.id, { trigger: 'test' });
  assert.match(second.steps[0].detail, /allerede med/i);
  assert.equal(
    stue.calls.filter((call) => call.action === 'SetAVTransportURI').length,
    0,
    'no pointless regrouping',
  );
});

// ---------------------------------------- timeouts, retries and batching

test('a player that misses one reply is retried rather than written off', async (t) => {
  const h = await harness({
    scenes: [
      { name: 'Lydstyrke', steps: [{ action: 'setVolume', target: { type: 'all' }, params: { volume: 12 } }] },
    ],
  });
  t.after(() => h.close());

  // Utility Room swallows its first SetVolume, then behaves.
  const bryggers = h.household.byName('Utility Room');
  let swallowed = false;
  const realExecute = h.household.execute.bind(h.household);
  h.household.handle = function (player, request, response) {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const action = String(request.headers.soapaction || '').replace(/"/g, '').split('#')[1] || '';
      if (player === bryggers && action === 'SetVolume' && !swallowed) {
        swallowed = true;
        response.destroy(); // the reply never arrives
        return;
      }
      const body = Buffer.concat(chunks).toString('utf8');
      require('./mock-sonos').MockHousehold.prototype.handle.call(
        h.household,
        player,
        { headers: request.headers, on: (event, fn) => { if (event === 'data') fn(Buffer.from(body)); if (event === 'end') fn(); } },
        response,
      );
    });
  };

  const result = await h.runner.run(h.sceneByName('Lydstyrke').id, { trigger: 'test' });
  assert.equal(swallowed, true, 'the first attempt really was dropped');
  assert.equal(result.ok, true);
  assert.equal(bryggers.volume, 12, 'the retry got through');
  assert.equal(h.household.byName('Study').volume, 12);
  void realExecute;
});

test('a relative volume change is never sent twice', async () => {
  const { RETRYABLE } = require('../src/sonos/soap');
  // Retrying these would double the change or duplicate the playlist.
  for (const action of ['SetRelativeVolume', 'SetRelativeGroupVolume', 'AddURIToQueue', 'Next', 'Previous', 'Seek']) {
    assert.equal(RETRYABLE.has(action), false, `${action} must not be retried`);
  }
  for (const action of ['GetTransportInfo', 'SetVolume', 'SetAVTransportURI', 'BecomeCoordinatorOfStandaloneGroup']) {
    assert.equal(RETRYABLE.has(action), true, `${action} is safe to retry`);
  }
});

test('a UPnP fault is taken at face value, not retried', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Fejl',
        steps: [{ action: 'setVolume', target: { type: 'players', names: ['Study'] }, params: { volume: 12 } }],
      },
    ],
  });
  t.after(() => h.close());

  h.household.failOn('Study', 'SetVolume', 402);
  await h.runner.run(h.sceneByName('Fejl').id, { trigger: 'test' });

  const attempts = h.household.byName('Study').calls.filter((call) => call.action === 'SetVolume');
  assert.equal(attempts.length, 1, 'the player said no once; asking again would be rude and pointless');
});

test('rebuilding a group from scratch still reaches every speaker', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  // Exactly the situation from the log: everything pulled apart by hand.
  for (const player of h.household.players) h.household.grouping.set(player.uuid, player.uuid);
  await h.system.refreshTopology();

  const startedAt = Date.now();
  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, true, result.error || '');
  assert.equal(h.household.membersOf(h.household.byName('Kitchen').uuid).length, 12);
  assert.ok(elapsed < 3000, `rebuilding from nothing took ${elapsed} ms`);
});

test('grouping commands go out in batches rather than all at once', async (t) => {
  const { inBatches } = require('../src/engine/actions');
  let peak = 0;
  let live = 0;
  const items = Array.from({ length: 11 }, (_, index) => index);

  await inBatches(
    items,
    async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, 10));
      live -= 1;
    },
    6,
  );

  assert.ok(peak <= 6, `at most six at a time, saw ${peak}`);
  void t;
});

// ================================================ impatient fingers

test('tapping the same scene five times in a row runs it once', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());

  const scene = h.sceneByName('Background music');
  const results = await Promise.all(
    Array.from({ length: 5 }, () => h.runner.run(scene.id, { trigger: 'HomeKit' })),
  );

  assert.equal(results.every((result) => result.ok), true, 'every caller got a clean answer');
  const kitchen = h.household.byName('Kitchen');
  const enqueues = kitchen.calls.filter((call) => call.action === 'AddURIToQueue');
  assert.equal(enqueues.length, 1, 'the playlist was loaded exactly once');
  assert.deepEqual(kitchen.queue, ['x-rincon-cpcontainer:1006206cjazz']);
  assert.equal(h.household.membersOf(kitchen.uuid).length, 12);
  assert.equal(h.runner.running.size, 0, 'nothing left running');
});

test('hammering two different music scenes leaves a consistent household', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());

  const background = h.sceneByName('Background music');
  const radio = h.sceneByName('Play City Radio');

  // Alternate as fast as the event loop allows.
  const runs = [];
  for (let index = 0; index < 8; index += 1) {
    runs.push(h.runner.run(index % 2 === 0 ? background.id : radio.id, { trigger: 'HomeKit' }));
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  await Promise.all(runs);
  // Wait for the runner to unregister rather than guessing how long that takes:
  // on a loaded machine a fixed settle is a coin toss, and the assertion below
  // is exactly the one it would lose.
  await waitFor(() => h.runner.running.size === 0, { label: 'every run to finish' });

  const kitchen = h.household.byName('Kitchen');
  assert.equal(h.runner.running.size, 0, 'no run is stuck');
  // The last press was the radio, so that is what must be playing.
  assert.equal(kitchen.currentUri, 'x-sonosapi-hls:city-radio');
  assert.equal(kitchen.transportState, 'PLAYING');
  // And every follower really follows the leader, not some half-formed group.
  const members = h.household.membersOf(kitchen.uuid).map((player) => player.name);
  assert.ok(members.includes('Pantry') && members.includes('Utility Room'), members.join(', '));
  assert.equal(members.includes('Living Room'), false, 'the losing scene did not leave Living Room attached');
});

test('a stateful switch flicked on and off ends in the state it was left', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Musik til/fra',
        switchType: 'stateful',
        steps: [
          {
            action: 'groupAndPlay',
            params: {
              coordinator: 'Kitchen',
              source: { type: 'favorite', value: 'City Radio' },
              membersMode: 'all',
              leave: [],
              volumes: {},
              timing: 'auto',
            },
          },
        ],
        offSteps: [{ action: 'pause', target: { type: 'all' } }],
      },
    ],
    fast: false,
  });
  t.after(() => h.close());

  const scene = h.sceneByName('Musik til/fra');
  const runs = [];
  for (const branch of ['on', 'off', 'on', 'off', 'on']) {
    runs.push(h.runner.run(scene.id, { branch, trigger: 'HomeKit' }));
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
  await Promise.all(runs);
  // Wait for the runner to unregister rather than guessing how long that takes:
  // on a loaded machine a fixed settle is a coin toss, and the assertion below
  // is exactly the one it would lose.
  await waitFor(() => h.runner.running.size === 0, { label: 'every run to finish' });

  assert.equal(h.runner.running.size, 0);
  assert.equal(h.household.byName('Kitchen').transportState, 'PLAYING', 'it was left on');
});

test('volume presses are additive — three taps really is three steps', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  kitchen.transportState = 'PLAYING';
  for (const player of h.household.players) player.volume = 30;
  await h.system.refreshTopology();

  const scene = h.sceneByName('Volume up');
  for (let index = 0; index < 3; index += 1) {
    await h.runner.run(scene.id, { trigger: 'HomeKit' });
  }
  assert.equal(kitchen.volume, 45, 'three presses of +5 %');
});

test('a scene interrupted mid-flight never leaves a run registered', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Langsom',
        steps: [
          { action: 'setVolume', target: { type: 'all' }, params: { volume: 11 }, delayMs: 0 },
          { action: 'setVolume', target: { type: 'all' }, params: { volume: 99 }, delayMs: 900 },
        ],
      },
    ],
    fast: false,
  });
  t.after(() => h.close());

  const first = h.runner.run(h.sceneByName('Langsom').id, { trigger: 'test' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  h.runner.cancelAll();
  const result = await first;

  assert.equal(h.runner.running.size, 0, 'no run is left registered');
  assert.ok(
    result.steps.some((step) => step.skipped),
    'the pending step was dropped rather than firing after the cancel',
  );
  assert.equal(h.household.byName('Study').volume, 11, 'and it never reached 99');
  assert.equal(h.runner.history[0].sceneName, 'Langsom');
});

test('every unreachable speaker at once still completes the scene', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  // Take the whole household offline except the leader.
  await Promise.all(
    h.household.servers.slice(1).map((server) => new Promise((resolve) => server.close(resolve))),
  );

  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(typeof result.durationMs, 'number');
  assert.equal(h.runner.running.size, 0, 'it finished rather than hanging');
  assert.ok(result.durationMs < 20000, `took ${result.durationMs} ms`);
});

test('saving twice at once cannot corrupt scenes.json', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  h.store.replaceAll([{ name: 'A' }, { name: 'B' }]);
  const first = h.store.save();
  h.store.replaceAll([{ name: 'C' }]);
  const second = h.store.save();
  await Promise.all([first, second]);

  const { SceneStore } = require('../src/store');
  const reopened = new SceneStore({ storagePath: h.dir, log: quietLog });
  const names = reopened.load().map((scene) => scene.name);
  assert.deepEqual(names, ['C'], 'the last save won, and the file is valid JSON');
  const leftovers = fs.readdirSync(path.join(h.dir, 'sonos-control-pro')).filter((n) => n.includes('.tmp-'));
  assert.deepEqual(leftovers, [], 'no temp files left behind');
});

test('two scenes sharing an id are separated instead of one vanishing', async (t) => {
  const h = await harness({ scenes: [{ name: 'Tom', steps: [] }] });
  t.after(() => h.close());

  h.store.replaceAll([
    { id: 'same', name: 'Første' },
    { id: 'same', name: 'Anden' },
  ]);
  const list = h.store.list();
  assert.equal(list.length, 2, 'both survived');
  assert.equal(new Set(list.map((scene) => scene.id)).size, 2, 'with distinct ids');
});

test('no speaker makes a sound before its level is set', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  // The house was left loud last night.
  for (const player of h.household.players) player.volume = 65;

  const order = [];
  const realExecute = h.household.execute.bind(h.household);
  h.household.execute = (player, action, args) => {
    if (action === 'SetVolume') order.push(`vol:${player.name}`);
    if (action === 'Play' || action === 'SetAVTransportURI' || action === 'AddURIToQueue') {
      order.push(`sound:${player.name}:${action}`);
    }
    return realExecute(player, action, args);
  };

  await h.runner.run(h.sceneByName('Background music').id, { trigger: 'test' });

  const firstSound = order.findIndex((entry) => entry.startsWith('sound:'));
  const lastVolume = order.map((entry) => entry.startsWith('vol:')).lastIndexOf(true);
  assert.ok(firstSound !== -1 && lastVolume !== -1, 'both happened');
  assert.ok(
    lastVolume < firstSound,
    `every level must be set before anything plays — levels ended at ${lastVolume}, sound started at ${firstSound}`,
  );
  assert.equal(h.household.byName('Kitchen').volume, 8);
  assert.equal(h.household.byName('Bedroom').volume, 14);
});

test('fixed timing keeps the source first', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());

  const scene = h.sceneByName('Background music');
  scene.steps[0].params.timing = 'fixed';
  scene.steps[0].params.volumeDelayMs = 200;
  scene.steps[0].params.groupDelayMs = 400;
  scene.steps[0].params.modeDelayMs = 600;

  const order = [];
  const realExecute = h.household.execute.bind(h.household);
  h.household.execute = (player, action, args) => {
    if (action === 'SetVolume') order.push('vol');
    if (action === 'AddURIToQueue') order.push('source');
    return realExecute(player, action, args);
  };

  await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(order[0], 'source', 'the source still starts first');
  assert.ok(order.includes('vol'));
});

// ==================================== with a realistic network underneath

/** Give the mock household a believable latency for ordering tests. */
function slowDown(household, { base = 45, spotify = 600 } = {}) {
  household.latencyMs = base;
  household.actionLatencyMs = { AddURIToQueue: spotify };
}

test('a cancelled scene cannot beat the one that replaced it', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());
  slowDown(h.household);

  const background = h.runner.run(h.sceneByName('Background music').id, { trigger: 'HomeKit' });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const radio = h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'HomeKit' });

  const [cancelled, winner] = await Promise.all([background, radio]);
  // Wait for the runner to unregister rather than guessing how long that takes:
  // on a loaded machine a fixed settle is a coin toss, and the assertion below
  // is exactly the one it would lose.
  await waitFor(() => h.runner.running.size === 0, { label: 'every run to finish' });

  assert.equal(winner.ok, true, winner.error || '');
  assert.equal(cancelled.ok, false, 'the abandoned run reports itself as abandoned');

  const kitchen = h.household.byName('Kitchen');
  assert.equal(kitchen.currentUri, 'x-sonosapi-hls:city-radio', 'the last press is what plays');
  assert.equal(kitchen.transportState, 'PLAYING');
  assert.equal(h.runner.running.size, 0);
});

test('a chain of impatient presses settles on the last one', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());
  slowDown(h.household, { base: 25, spotify: 300 });

  const order = ['Background music', 'Play City Radio', 'Party mode', 'Play City Radio', 'Background music'];
  const runs = [];
  for (const name of order) {
    runs.push(h.runner.run(h.sceneByName(name).id, { trigger: 'HomeKit' }));
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  await Promise.all(runs);
  // Wait for the runner to unregister rather than guessing how long that takes:
  // on a loaded machine a fixed settle is a coin toss, and the assertion below
  // is exactly the one it would lose.
  await waitFor(() => h.runner.running.size === 0, { label: 'every run to finish' });

  const kitchen = h.household.byName('Kitchen');
  assert.equal(h.runner.running.size, 0, 'nothing stuck');
  assert.equal(kitchen.currentUri, `x-rincon-queue:${kitchen.uuid}#0`, 'the last press won');
  assert.deepEqual(kitchen.queue, ['x-rincon-cpcontainer:1006206cjazz']);
  assert.equal(kitchen.transportState, 'PLAYING');
  assert.equal(h.household.byName('Kitchen').volume, 8, 'levels match the winning scene');
});

test('setting shuffle does not silently switch repeat off', async (t) => {
  const h = await harness({
    scenes: [
      { name: 'Bland', steps: [{ action: 'setShuffle', target: { type: 'players', names: ['Kitchen'] }, params: { enabled: true } }] },
      { name: 'Gentag', steps: [{ action: 'setRepeat', target: { type: 'players', names: ['Kitchen'] }, params: { mode: 'all' } }] },
    ],
  });
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  await h.runner.run(h.sceneByName('Bland').id, { trigger: 'test' });
  assert.equal(kitchen.playMode, 'SHUFFLE_NOREPEAT');

  await h.runner.run(h.sceneByName('Gentag').id, { trigger: 'test' });
  assert.equal(kitchen.playMode, 'SHUFFLE', 'shuffle kept, repeat added');

  await h.runner.run(h.sceneByName('Bland').id, { trigger: 'test' });
  assert.equal(kitchen.playMode, 'SHUFFLE', 'repeat survived a second shuffle press');
});

test('a play mode changed in the Sonos app is picked up again', async (t) => {
  const h = await harness({
    scenes: [
      { name: 'Bland', steps: [{ action: 'setShuffle', target: { type: 'players', names: ['Kitchen'] }, params: { enabled: true } }] },
    ],
  });
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  await h.runner.run(h.sceneByName('Bland').id, { trigger: 'test' });

  // Somebody turns on repeat from the app, and the memo goes stale.
  kitchen.playMode = 'SHUFFLE';
  h.system.playModeMemoTtlMs = 0;

  await h.runner.run(h.sceneByName('Bland').id, { trigger: 'test' });
  assert.equal(kitchen.playMode, 'SHUFFLE', 'the app-side repeat was not thrown away');
});

test('a scene whose leader was inside another group ends up correct', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  // Kitchen is following Living Room when the scene starts.
  const stue = h.household.byName('Living Room');
  const kitchen = h.household.byName('Kitchen');
  h.household.grouping.set(kitchen.uuid, stue.uuid);
  await h.system.refreshTopology();

  await h.runner.run(h.sceneByName('Party mode').id, { trigger: 'test' });

  assert.equal(h.household.coordinatorOf(kitchen.uuid), kitchen.uuid, 'the leader broke out');
  assert.equal(h.household.membersOf(kitchen.uuid).length, ROOMS.length, 'and everyone joined it');
  // The model must agree with the wire, or the next scene decides wrongly.
  assert.equal(h.system.coordinatorFor(h.system.resolve('Kitchen')).name, 'Kitchen');
  assert.equal(h.system.coordinatorFor(h.system.resolve('Study')).name, 'Kitchen');
});

// ================================================== chaos: nothing may stick

test('two hundred random presses leave a consistent household and no leaks', async (t) => {
  const h = await harness({ fast: false });
  t.after(() => h.close());
  h.household.latencyMs = 3;

  const names = [
    'Play City Radio',
    'Background music',
    'Party mode',
    'Pause everything',
    'Volume up',
    'Volume down',
    'Join the living room',
  ];

  // A deterministic shuffle, so a failure is reproducible.
  let seed = 12345;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };

  const rejections = [];
  const onRejection = (reason) => rejections.push(String(reason));
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));

  const inFlight = [];
  for (let index = 0; index < 200; index += 1) {
    const name = names[Math.floor(next() * names.length)];
    inFlight.push(h.runner.run(h.sceneByName(name).id, { trigger: 'HomeKit' }));
    // Occasionally rip the household apart, the way a person does.
    if (next() < 0.05) {
      for (const player of h.household.players) h.household.grouping.set(player.uuid, player.uuid);
    }
    await new Promise((resolve) => setTimeout(resolve, next() < 0.5 ? 0 : 6));
  }

  const results = await Promise.all(inFlight);
  // Longer than the 750 ms a cached topology is allowed to be trusted for.
  //
  // The chaos loop regroups the mock speakers behind the plugin's back, which
  // is what somebody regrouping in the Sonos app looks like from here. The
  // plugin books its *own* grouping changes exactly and re-reads the topology
  // before a music scene only if the last read is over 750 ms old — one round
  // trip saved on every press, at the price of a sub-second window where an
  // outside change is not yet known. That trade is deliberate. Settling for
  // less than the window made the final press occasionally compute its joins
  // from a model the test itself had invalidated, and skip them as already in
  // place: a flake in the test, not a fault in the plugin.
  await new Promise((resolve) => setTimeout(resolve, 1000));

  assert.deepEqual(rejections, [], 'no unhandled promise rejections');
  assert.equal(h.runner.running.size, 0, 'no run left registered');
  assert.equal(results.length, 200);
  assert.equal(
    results.every((result) => typeof result.ok === 'boolean' && Array.isArray(result.steps)),
    true,
    'every caller got a well-formed answer',
  );
  assert.ok(h.runner.history.length <= h.runner.historyLimit, 'history stays bounded');

  // Whatever happened, one final press must put the house in a known state.
  const final = await h.runner.run(h.sceneByName('Party mode').id, { trigger: 'HomeKit' });
  assert.equal(final.ok, true, final.error || final.steps.map((s) => s.detail).join(' | '));
  const kitchen = h.household.byName('Kitchen');
  assert.equal(h.household.membersOf(kitchen.uuid).length, ROOMS.length, 'the whole house is one group');
  assert.equal(h.household.byName('Bedroom').volume, 46);
  assert.equal(h.system.coordinatorFor(h.system.resolve('Study')).name, 'Kitchen', 'model agrees with the wire');
});

test('one speaker reporting a household of one does not delete the other thirteen', async (t) => {
  // The picture comes from a single speaker, and a speaker that has just
  // rebooted reports only itself for a few seconds. Deleting on that first
  // answer emptied the household: every scene then failed with "room not
  // found", and the players that could have given a second opinion were gone
  // too, so nothing was left to recover from.
  const h = await harness();
  t.after(() => h.close());

  const kitchen = h.household.byName('Kitchen');
  assert.equal(h.system.list().length, ROOMS.length, 'all present to begin with');

  h.household.reportsOnly = kitchen.uuid;
  await h.system.refreshTopology(undefined, { maxAgeMs: 0 });

  assert.equal(
    h.system.list().length,
    ROOMS.length,
    'one bad answer must not empty the household',
  );
  assert.ok(h.system.resolve('Bedroom'), 'and the rooms still resolve, so scenes still run');

  // A speaker really gone is still forgotten — on the second answer, not the first.
  await h.system.refreshTopology(undefined, { maxAgeMs: 0 });
  assert.equal(h.system.list().length, 1, 'two consecutive absences is gone');
  assert.equal(h.system.list()[0].name, 'Kitchen');

  // …and it comes back when the household does.
  h.household.reportsOnly = null;
  await h.system.refreshTopology(undefined, { maxAgeMs: 0 });
  assert.equal(h.system.list().length, ROOMS.length, 'and it recovers');
});

test('the household model never contradicts the speakers after a scene', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  for (const name of ['Play City Radio', 'Background music', 'Party mode', 'Join the living room']) {
    await h.runner.run(h.sceneByName(name).id, { trigger: 'test' });

    for (const player of h.system.list()) {
      const wire = h.household.coordinatorOf(h.household.byName(player.name).uuid);
      const model = h.system.coordinatorFor(player).uuid;
      const wireName = h.household.players.find((entry) => entry.uuid === wire).name;
      const modelName = h.system.players.get(model).name;
      assert.equal(
        modelName,
        wireName,
        `efter "${name}": ${player.name} følger ${wireName} men modellen tror ${modelName}`,
      );
    }
  }
});

// ------------------------------------------- a household that does not answer

test('a topology that nobody answers is not re-attempted on every call', async (t) => {
  // The failure path returned without recording the attempt, so the freshness
  // guard never suppressed anything: a household where nothing answers paid the
  // full fan-out on every single call. The speakers view took 25 seconds, and
  // then took 25 seconds again.
  const h = await harness();
  t.after(() => h.close());

  // The test is about the guard, not about how long a topology request is
  // given. At the real five seconds plus a retry, across a source and thirteen
  // alternates, this one test took thirteen seconds — two thirds of the whole
  // suite. The proportions it checks are the same at a tenth of a second.
  const { SLOW_ACTIONS } = require('../src/sonos/soap');
  const patient = SLOW_ACTIONS.GetZoneGroupState;
  SLOW_ACTIONS.GetZoneGroupState = 100;
  t.after(() => {
    SLOW_ACTIONS.GetZoneGroupState = patient;
  });

  // Everyone stops answering.
  h.household.failEverything = true;

  const first = Date.now();
  await h.system.refreshTopology(undefined, { maxAgeMs: 0 });
  const firstMs = Date.now() - first;

  const second = Date.now();
  await h.system.refreshTopology(undefined, { maxAgeMs: 2000 });
  const secondMs = Date.now() - second;

  assert.ok(
    secondMs < Math.max(50, firstMs / 4),
    `the second attempt cost ${secondMs} ms after the first cost ${firstMs} ms — the guard is not working`,
  );
});

test('a speaker that moves port is followed, whichever path notices', async (t) => {
  // _upsert copied host, name and model but not port, while the topology
  // refresh did copy it — so the two paths described the same speaker
  // differently, and one of them was talking to the wrong socket.
  const h = await harness();
  t.after(() => h.close());

  const { SonosPlayer } = require('../src/sonos/player');
  const kitchen = h.system.resolve('Kitchen');
  const originalPort = kitchen.port;

  const moved = new SonosPlayer({ host: kitchen.host, port: originalPort + 1 });
  moved.uuid = kitchen.uuid;
  moved.name = kitchen.name;
  h.system._upsert(moved);

  assert.equal(h.system.resolve('Kitchen').port, originalPort + 1, 'rediscovery must carry the port over');
});

// ─────────────────────────────────────────────── what the review turned up
//
// Reading the engine end to end. Each of these was confirmed to fail against
// the code as it was before the fix beside it.

const { ACTIONS } = require('../src/engine/actions');

/** Every SOAP call the household has answered so far. */
function callCount(household) {
  return household.players.reduce((total, player) => total + player.calls.length, 0);
}

function bareContext(h, signal, sceneId = 'scene-1') {
  return {
    system: h.system,
    log: quietLog,
    sceneId,
    signal,
    snapshots: new Map(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    runScene: async () => 'x',
  };
}

test('a cancelled restore stops, instead of taking the house apart behind the next scene', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const controller = new AbortController();
  const ctx = bareContext(h, controller.signal);
  await ACTIONS.snapshot.run(ctx, { params: { slot: 'x' } }, h.system.list());

  const before = callCount(h.household);
  controller.abort('afløst');

  await assert.rejects(() => ACTIONS.restore.run(ctx, { params: { slot: 'x' } }, []));
  assert.equal(
    callCount(h.household),
    before,
    'not one command after the cancel — the next scene is building its group',
  );
});

test('a restore books its grouping changes, so the next scene is not deciding from a stale model', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const ctx = bareContext(h, new AbortController().signal);
  await ACTIONS.snapshot.run(ctx, { params: { slot: 'x' } }, h.system.list());

  // Group the whole house behind one room, then put it back.
  const kitchen = h.system.resolve('Kitchen');
  for (const player of h.system.list()) {
    if (player.uuid === kitchen.uuid) continue;
    await player.joinGroup(kitchen.uuid);
    h.system.noteGrouping(player.uuid, kitchen.uuid);
  }
  await ACTIONS.restore.run(ctx, { params: { slot: 'x' } }, []);

  const study = h.system.resolve('Study');
  assert.equal(
    h.system.coordinatorFor(study)?.uuid,
    study.uuid,
    'the model agrees with the speakers again',
  );
});

test('a snapshot that could not read anything is not stored over a good one', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const ctx = bareContext(h, new AbortController().signal);
  await ACTIONS.snapshot.run(ctx, { params: { slot: 'x' } }, h.system.list());
  const good = ctx.snapshots.get('x');
  assert.ok(good.entries.length > 0);

  const cancelled = new AbortController();
  const failing = bareContext(h, cancelled.signal);
  failing.snapshots = ctx.snapshots;
  cancelled.abort('afløst');

  await assert.rejects(() => ACTIONS.snapshot.run(failing, { params: { slot: 'x' } }, h.system.list()));
  assert.equal(ctx.snapshots.get('x'), good, 'the good snapshot is still the one on file');
});

test('two scenes that both left the slot blank do not write over each other', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const shared = new Map();
  const doorbell = bareContext(h, new AbortController().signal, 'doorbell');
  const alarm = bareContext(h, new AbortController().signal, 'alarm');
  doorbell.snapshots = shared;
  alarm.snapshots = shared;

  await ACTIONS.snapshot.run(doorbell, { params: {} }, [h.system.resolve('Study')]);
  await ACTIONS.snapshot.run(alarm, { params: {} }, [h.system.resolve('Kitchen')]);

  const restored = await ACTIONS.restore.run(doorbell, { params: {} }, []);
  assert.match(restored, /1/, 'the doorbell restores its own room, not the alarm’s');
  assert.equal(shared.size, 2, 'two scenes, two drawers');
});

test('a scene condition is answered by the speakers, not by an empty household', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Morgenmusik',
        condition: { type: 'isNotPlaying', params: { player: 'Kitchen' } },
        steps: [{ action: 'setVolume', target: { type: 'players', names: ['Study'] }, params: { volume: 40 } }],
        elseSteps: [{ action: 'setVolume', target: { type: 'players', names: ['Study'] }, params: { volume: 7 } }],
      },
    ],
  });
  t.after(() => h.close());

  h.household.byName('Kitchen').transportState = 'PLAYING';

  // Nothing is known until discovery has run — which is what a scene pressed
  // three seconds after a restart actually meets.
  const realResolve = h.system.resolve.bind(h.system);
  let discovered = false;
  h.system.resolve = (name) => (discovered ? realResolve(name) : null);
  h.system.ensureReady = async () => {
    discovered = true;
  };

  const scene = h.sceneByName('Morgenmusik');
  const result = await h.runner.run(scene.id, { trigger: 'test' });

  assert.equal(result.conditionResult, false, 'the kitchen is playing, so the gate is shut');
  assert.equal(h.household.byName('Study').volume, 7, 'and the scene took its else-branch');
});

test('a speaker that cannot be asked does not count as a speaker that is quiet', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Aftenradio',
        condition: { type: 'isNotPlaying', params: { player: 'Living Room' } },
        steps: [{ action: 'setVolume', target: { type: 'players', names: ['Study'] }, params: { volume: 55 } }],
        elseSteps: [],
      },
    ],
  });
  t.after(() => h.close());

  h.household.failOn('Living Room', 'GetTransportInfo', 501);

  const scene = h.sceneByName('Aftenradio');
  const result = await h.runner.run(scene.id, { trigger: 'test' });

  assert.equal(result.conditionResult, false, '"I could not ask" is not "nothing is playing"');
  assert.notEqual(h.household.byName('Study').volume, 55);
});

test('a step whose speakers have all gone is a failure, not a quiet success', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Omdøbt',
        steps: [
          {
            action: 'setVolume',
            target: { type: 'players', names: ['Soveværelse'] },
            params: { volume: 30 },
          },
        ],
      },
    ],
  });
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Omdøbt').id, { trigger: 'test' });
  assert.equal(result.ok, false, 'the room was renamed in Sonos; the scene did nothing');
  assert.equal(result.steps[0].ok, false);
});

test('a step every speaker refused stops a scene that asked to be stopped', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Stop ved fejl',
        mode: 'sequential',
        steps: [
          { action: 'setVolume', target: { type: 'all' }, params: { volume: 11 }, stopOnError: true },
          { action: 'setVolume', target: { type: 'all' }, params: { volume: 80 } },
        ],
      },
    ],
  });
  t.after(() => h.close());

  for (const player of h.household.players) h.household.failOn(player.name, 'SetVolume', 402);
  const before = h.household.byName('Study').volume;

  const result = await h.runner.run(h.sceneByName('Stop ved fejl').id, { trigger: 'test' });

  assert.equal(result.ok, false);
  assert.equal(result.steps.length, 1, 'the second step never ran');
  assert.equal(h.household.byName('Study').volume, before);
});

test('a wait with nothing in the field is refused instead of waiting no time at all', async (t) => {
  const h = await harness({
    scenes: [{ name: 'Dørklokke', mode: 'sequential', steps: [{ action: 'wait', params: { seconds: '' } }] }],
  });
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Dørklokke').id, { trigger: 'test' });
  assert.equal(result.ok, false, 'a step that is not finished has to say so');
});

test('the time budget covers the waits the scene actually asked for', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  const budget = h.runner._budgetFor({ mode: 'sequential' }, [
    { action: 'setVolume', delayMs: 0, params: {} },
    { action: 'wait', delayMs: 0, params: { seconds: 90 } },
    { action: 'setVolume', delayMs: 0, params: {} },
  ]);

  assert.ok(budget > 90000, `a 90-second wait must not be cut off by a 60-second ceiling (${budget} ms)`);
});

test('a target type nobody recognises reaches nobody, rather than everybody', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Nattilstand',
        // "player" instead of "players" — a typo that reads as correct.
        steps: [
          { action: 'setVolume', target: { type: 'player', names: ['Study'] }, params: { volume: 55 } },
        ],
      },
    ],
  });
  t.after(() => h.close());

  const volumes = h.household.players.map((player) => player.volume);
  const result = await h.runner.run(h.sceneByName('Nattilstand').id, { trigger: 'test' });

  assert.equal(result.ok, false);
  assert.deepEqual(
    h.household.players.map((player) => player.volume),
    volumes,
    'at three in the morning this was the whole house waking up',
  );
});

test('a one-speaker action left on "all speakers" refuses rather than guessing', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Radio',
        steps: [{ action: 'playFavorite', target: { type: 'all' }, params: { favorite: fixture.FAVORITES[0].title } }],
      },
    ],
  });
  t.after(() => h.close());

  const result = await h.runner.run(h.sceneByName('Radio').id, { trigger: 'test' });
  assert.equal(result.ok, false, 'otherwise it plays in whichever room sorts first');
});

test('a mute tile tapped twice at once ends up muted once, not not-at-all', async (t) => {
  const h = await harness({
    scenes: [
      { name: 'Lyd fra', steps: [{ action: 'toggleMute', target: { type: 'players', names: ['Study'] } }] },
    ],
  });
  t.after(() => h.close());

  h.household.byName('Study').muted = false;
  // Real speakers take a moment to answer, which is what makes the read and the
  // write of a toggle two separate events that can interleave.
  h.household.latencyMs = 12;
  const scene = h.sceneByName('Lyd fra');
  await Promise.all([
    h.runner.run(scene.id, { trigger: 'test' }),
    h.runner.run(scene.id, { trigger: 'test' }),
  ]);

  const writes = h.household
    .byName('Study')
    .calls.filter((call) => call.action === 'SetMute').length;
  assert.equal(writes, 1, 'two taps that overlap are one press, not two reads and two writes');
  assert.equal(h.household.byName('Study').muted, true);
});

test('a child scene two parents both chain to is never left half-done', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Alt slukkes',
        mode: 'sequential',
        // `leaveGroup` is one of the actions that decide who is grouped with
        // whom, so two runs of this scene must never overlap — which is exactly
        // why the second parent used to shoot the first parent's copy of it.
        // The wait keeps it in flight long enough for that to happen.
        steps: [
          { action: 'wait', params: { seconds: 0.3 } },
          { action: 'leaveGroup', target: { type: 'all' } },
        ],
      },
      { name: 'Går hjemmefra', steps: [{ action: 'runScene', params: { sceneId: '' } }] },
      { name: 'Godnat', steps: [{ action: 'runScene', params: { sceneId: '' } }] },
    ],
  });
  t.after(() => h.close());

  const child = h.sceneByName('Alt slukkes');
  for (const name of ['Går hjemmefra', 'Godnat']) {
    const parent = h.sceneByName(name);
    parent.steps[0].params.sceneId = child.id;
    // Both parents are allowed to run at once; otherwise the second press
    // supersedes the first before its chain ever reaches the child, and the
    // situation this is about never arises.
    parent.allowConcurrent = true;
  }

  const [a, b] = await Promise.all([
    h.runner.run(h.sceneByName('Går hjemmefra').id, { trigger: 'test' }),
    h.runner.run(h.sceneByName('Godnat').id, { trigger: 'test' }),
  ]);

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const childRuns = h.runner.history.filter((record) => record.sceneId === child.id);
  assert.equal(childRuns.length, 1, 'one run of the child, shared — not one shot and one restarted');
  assert.equal(childRuns[0].ok, true, 'and it was allowed to finish');
});

test('fixed timing is measured on a clock that cannot be stepped', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Fast timing',
        maxRuntimeMs: 3000,
        steps: [
          {
            action: 'groupAndPlay',
            params: {
              coordinator: 'Kitchen',
              source: { type: 'keep', value: '' },
              timing: 'fixed',
              volumeDelayMs: 40,
              groupDelayMs: 80,
              modeDelayMs: 120,
              volumes: { Study: 20 },
            },
          },
        ],
      },
    ],
    fast: false,
  });
  t.after(() => h.close());

  // systemd-timesyncd steps the clock back five seconds just after boot, which
  // is exactly when a scene is most likely to be running.
  const realNow = Date.now;
  let calls = 0;
  Date.now = () => {
    calls += 1;
    return calls > 3 ? realNow() - 5000 : realNow();
  };

  let result;
  try {
    const startedAt = realNow();
    result = await h.runner.run(h.sceneByName('Fast timing').id, { trigger: 'test' });
    assert.ok(realNow() - startedAt < 2500, 'a clock correction must not stretch every phase by its size');
  } finally {
    Date.now = realNow;
  }

  assert.equal(result.ok, true);
});

test('a leader that cannot load the source leaves the house exactly as it found it', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Byradio',
        steps: [
          {
            action: 'groupAndPlay',
            params: {
              coordinator: 'Kitchen',
              source: { type: 'favorite', value: 'En favorit der er blevet omdøbt' },
              membersMode: 'all',
              volumes: { Study: 8, Kitchen: 8, 'Living Room': 8 },
              leave: ['Garage'],
            },
          },
        ],
      },
    ],
  });
  t.after(() => h.close());

  const before = h.household.players.map((player) => ({
    name: player.name,
    volume: player.volume,
    uri: player.currentUri,
  }));

  const result = await h.runner.run(h.sceneByName('Byradio').id, { trigger: 'test' });

  assert.equal(result.ok, false);
  assert.deepEqual(
    h.household.players.map((player) => ({ name: player.name, volume: player.volume, uri: player.currentUri })),
    before,
    'failing before anything has changed beats failing halfway through',
  );
});

test('an unusable default volume is caught before a single group is broken up', async (t) => {
  const h = await harness({
    scenes: [
      {
        name: 'Fest',
        steps: [
          {
            action: 'groupAndPlay',
            params: {
              coordinator: 'Kitchen',
              source: { type: 'keep', value: '' },
              membersMode: 'all',
              volumes: { Study: 15 },
              // Not in the store's numeric list, so it arrives from an import
              // exactly as it was written.
              defaultVolume: 'høj',
            },
          },
        ],
      },
    ],
  });
  t.after(() => h.close());

  const before = h.household.players.map((player) => player.volume);
  const result = await h.runner.run(h.sceneByName('Fest').id, { trigger: 'test' });
  // Give anything already in flight time to land, so this cannot pass by being
  // quicker than the speakers.
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(result.ok, false);
  const sent = h.household.players.reduce(
    (total, player) => total + player.calls.filter((call) => call.action === 'SetVolume').length,
    0,
  );
  assert.equal(sent, 0, 'not one level was sent before the bad one was noticed');
  assert.deepEqual(h.household.players.map((player) => player.volume), before);
});

// ────────────────────────────── loading a cloud source, as the log showed it

// Nine days of one household's log: the morning radio scene failed thirteen
// times out of twenty-five, three mornings in four, and never once during the
// day when the same station loaded in a quarter of a second. Three causes, all
// on the coordinator's SetAVTransportURI, all covered below.

test('a cloud station that takes seven seconds to load still plays', async (t) => {
  // Cold, a speaker has to ask the music service to resolve the stream, and
  // that took longer than the five seconds a set command was given. It was
  // then sent again with a second and a half, while the speaker was still
  // working on the first — and the scene gave up on a source that was about
  // to load. Play was never sent.
  const h = await harness();
  t.after(() => h.close());
  // The real numbers are 5 s for a set, 15 s for a queue add, and a cold
  // station at six to seven. Scaled by ten so the suite stays quick; the
  // relationship is what matters — slower than the old budget, inside the new.
  const { SLOW_ACTIONS } = require('../src/sonos/soap');
  const real = { ...SLOW_ACTIONS };
  SLOW_ACTIONS.SetAVTransportURI = 500;
  SLOW_ACTIONS.AddURIToQueue = 1500;
  t.after(() => Object.assign(SLOW_ACTIONS, real));
  h.household.slowFor('Kitchen', 'SetAVTransportURI', 700);

  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.steps?.[0]?.detail || result.error);

  const kitchen = h.household.byName('Kitchen');
  assert.equal(kitchen.currentUri, 'x-sonosapi-hls:city-radio');
  assert.equal(kitchen.transportState, 'PLAYING');
  const sets = kitchen.calls.filter((call) => call.action === 'SetAVTransportURI');
  assert.equal(sets.length, 1, 'asked once — a second request while the first is in flight helps nobody');
});

test('a set the speaker did but never acknowledged is believed, and Play still follows', async (t) => {
  // The command took; the answer did not come back in time. Asking the speaker
  // what it is pointed at is one local round trip, and turns a false failure
  // into the music that was asked for.
  const h = await harness();
  t.after(() => h.close());
  const { SLOW_ACTIONS } = require('../src/sonos/soap');
  const patient = SLOW_ACTIONS.AddURIToQueue;
  SLOW_ACTIONS.AddURIToQueue = 300;
  t.after(() => {
    SLOW_ACTIONS.AddURIToQueue = patient;
  });
  h.household.answerLateFor('Kitchen', 'SetAVTransportURI', 3000);

  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.steps?.[0]?.detail || result.error);

  const kitchen = h.household.byName('Kitchen');
  assert.equal(kitchen.transportState, 'PLAYING');
  assert.equal(kitchen.calls.filter((call) => call.action === 'SetAVTransportURI').length, 1);
  assert.ok(kitchen.calls.some((call) => call.action === 'GetMediaInfo'), 'the speaker was asked, not assumed');
});

test('a station the speaker refuses once is asked for again, after a pause', async (t) => {
  // Three of the thirteen failures were the speaker answering "Invalid
  // arguments" in a quarter of a second — a music service whose session had
  // lapsed, most likely. A refusal is a real answer and was never retried. It
  // is now, once, after a moment; a second refusal is reported as it stands.
  const h = await harness();
  t.after(() => h.close());
  h.household.failOnce('Kitchen', 'SetAVTransportURI', 402);

  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.steps?.[0]?.detail || result.error);
  assert.equal(h.household.byName('Kitchen').transportState, 'PLAYING');
});

test('a station the speaker keeps refusing is reported, not retried for ever', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  h.household.failOn('Kitchen', 'SetAVTransportURI', 402);

  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(result.ok, false);
  assert.match(result.steps[0].detail, /Invalid arguments|ugyldige argumenter/i);
  const sets = h.household.byName('Kitchen').calls.filter((call) => call.action === 'SetAVTransportURI');
  // To i første omgang og ét for hvert af de to nye forsøg, suiten er sat til.
  assert.equal(sets.length, 4, 'a few more times, and then it is reported — not a loop');
});

test('a Browse that fails does not empty the library', async (t) => {
  // One speaker answering one Browse with an error wrote an empty list over a
  // good one and stamped it fresh; for the next five minutes every scene said
  // the favourite no longer existed. The log had a scene that worked at
  // 06:30:02 failing that way at 06:31:20.
  const h = await harness();
  t.after(() => h.close());

  const before = await h.system.getLibrary({ force: true });
  assert.ok(before.favorites.length > 0, 'the fixture has favourites');

  // Whoever the library is fetched from fails every Browse, once each.
  const source = h.system._topologySource || h.system.list()[0];
  h.household.failOnce(source.name, 'Browse', 501, 3);
  const after = await h.system.getLibrary({ force: true });

  assert.equal(after.favorites.length, before.favorites.length, 'the favourites are still there');
  assert.equal(after.playlists.length, before.playlists.length);
  assert.equal(after.loaded, true);
});

test('a favourite missing from the cached list is looked for afresh before it is declared gone', async (t) => {
  const h = await harness();
  t.after(() => h.close());

  // The cache says there is nothing, and says it with a fresh timestamp.
  h.system._library = { favorites: [], playlists: [], radio: [], fetchedAt: Date.now(), loaded: true };

  const result = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(result.ok, true, result.steps?.[0]?.detail || result.error);
  assert.equal(h.household.byName('Kitchen').currentUri, 'x-sonosapi-hls:city-radio');
});

test('a station the transport already sits on is played, not loaded again', async (t) => {
  // Loading a cloud station cold took longer than any budget; Play on a
  // station the transport already has answers in ten milliseconds and the
  // speaker buffers behind it. Measured on a speaker that had sat stopped on
  // the station for over a day. So the morning after an evening of the same
  // station — most mornings — the slow command is not sent at all.
  const h = await harness();
  t.after(() => h.close());
  const kitchen = h.household.byName('Kitchen');

  // Yesterday evening: the station was loaded and later stopped.
  const first = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(first.ok, true);
  assert.equal(kitchen.currentUri, 'x-sonosapi-hls:city-radio');
  kitchen.transportState = 'STOPPED';
  kitchen.calls.length = 0;

  // This morning. If the load were sent, it would hang past the scene's patience.
  h.household.slowFor('Kitchen', 'SetAVTransportURI', 60000);

  const started = Date.now();
  const second = await h.runner.run(h.sceneByName('Play City Radio').id, { trigger: 'test' });
  assert.equal(second.ok, true, second.steps?.[0]?.detail || second.error);
  assert.ok(Date.now() - started < 2000, 'and it was quick');
  assert.equal(kitchen.transportState, 'PLAYING');
  assert.equal(kitchen.calls.filter((call) => call.action === 'SetAVTransportURI').length, 0, 'the station was not loaded again');
  assert.equal(kitchen.calls.filter((call) => call.action === 'Play').length, 1);
  assert.match(second.steps[0].detail, /fortsatte|continued/, 'and the summary says so');
});

// ────────────────────────────────────── the library, and who is asked for it

/**
 * The household as it really is: rooms, and bonded speakers that answer the
 * topology like anyone else and cannot serve a Browse. One scene that plays a
 * favourite on the kitchen.
 */
async function bondedHarness() {
  const household = new MockHousehold(['Kitchen', 'Kitchen', 'Sub', 'Study', 'Bedroom']);
  // Copies, not the fixture itself: one test below renames a favourite the
  // way a user would in the Sonos app, and the next test must not inherit it.
  household.favorites = fixture.FAVORITES.map((item) => ({ ...item }));
  household.playlists = fixture.PLAYLISTS.map((item) => ({ ...item }));
  await household.listen();
  household.bond('Kitchen', 'Kitchen');
  household.bond('Kitchen', 'Sub');
  const system = new SonosSystem({
    log: quietLog,
    seedHosts: household.players.map((player) => `${player.host}:${player.port}`),
    discoveryTimeout: 200,
    discoverFn: async () => [],
  });
  await system.discover({ force: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonos-control-'));
  const store = new SceneStore({ storagePath: dir, log: quietLog });
  store.load();
  store.replaceAll([
    {
      name: 'Radio i køkkenet',
      steps: [{ action: 'playFavorite', target: { type: 'players', names: ['Kitchen'] }, params: { favorite: 'City Radio' } }],
    },
  ]);
  const runner = new SceneRunner({ system, log: quietLog, getScenes: () => store.scenes, confirm: FAST_CONFIRM });
  const scene = [...store.scenes.values()][0];
  const satellite = [...system.players.values()].find((player) => player.invisible);
  const rooms = system.list();
  return {
    household, system, store, runner, scene, satellite, rooms, dir,
    async close() { runner.cancelAll(); system.stop(); await household.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('the library is never asked of a bonded speaker, whoever answered the topology', async (t) => {
  // 3.6.0 asked "whoever answered the topology last" — a satellite about a
  // third of the time after a restart — and every scene with a favourite then
  // failed with "no longer exists" until the next fan-out. Nine days of one
  // household's log had two of those; the day 3.6.2 shipped had two more
  // within fifteen minutes of the restart.
  const h = await bondedHarness();
  t.after(() => h.close());
  assert.ok(h.satellite, 'the household has a bonded speaker');

  h.system._topologySource = h.satellite;
  const library = await h.system.getLibrary({ force: true });

  assert.equal(library.loaded, true);
  assert.ok(library.favorites.some((item) => item.title === 'City Radio'), 'the favourites are there');
  assert.notEqual(library.source, h.satellite.name === 'Kitchen' ? undefined : h.satellite.name);
  assert.ok(h.rooms.some((room) => room.name === library.source), `served by a room, not ${h.satellite.name}`);
  assert.equal(h.satellite.calls?.length ?? 0, 0, 'and the satellite was not even asked');
});

test('when the room asked first cannot serve the library, another room is asked at once', async (t) => {
  const h = await bondedHarness();
  t.after(() => h.close());

  const first = h.system._librarySources()[0];
  h.household.failOn(first.name, 'Browse', 501);
  const library = await h.system.getLibrary({ force: true });

  assert.equal(library.loaded, true);
  assert.ok(library.favorites.length > 0);
  assert.notEqual(library.source, first.name, 'somebody else served it');
});

test('a scene that has played its favourite once plays it again with no library at all', async (t) => {
  // What was resolved is written back into the step. A URI does not change
  // because a speaker is asleep or a list comes back empty.
  const h = await bondedHarness();
  t.after(() => h.close());

  const first = await h.runner.run(h.scene.id, { trigger: 'test' });
  assert.equal(first.ok, true, first.steps?.[0]?.detail);
  const remembered = h.scene.steps[0].params.source?.remembered;
  assert.ok(remembered?.uri, 'the step remembers the URI it played');
  assert.equal(remembered.for, 'City Radio');

  // Now nobody in the house will serve a Browse, and the cache is gone.
  for (const room of h.rooms) h.household.failOn(room.name, 'Browse', 501);
  h.system._library = { favorites: [], playlists: [], radio: [], fetchedAt: 0, loaded: false, source: null, error: null };
  h.household.byName('Kitchen').transportState = 'STOPPED';

  const second = await h.runner.run(h.scene.id, { trigger: 'test' });
  assert.equal(second.ok, true, second.steps?.[0]?.detail);
  assert.equal(h.household.byName('Kitchen').transportState, 'PLAYING');
});

test('a favourite renamed in Sonos still plays from what the scene remembers', async (t) => {
  const h = await bondedHarness();
  t.after(() => h.close());

  assert.equal((await h.runner.run(h.scene.id, { trigger: 'test' })).ok, true);
  // The user renames it in the Sonos app — and the plugin has seen the new
  // list, so the old name is genuinely not in it any more.
  const favourite = h.household.favorites.find((item) => item.title === 'City Radio');
  favourite.title = 'Byens Radio';
  const fresh = await h.system.getLibrary({ force: true });
  assert.ok(!fresh.favorites.some((item) => item.title === 'City Radio'), 'the list no longer has it');
  h.household.byName('Kitchen').transportState = 'STOPPED';

  const result = await h.runner.run(h.scene.id, { trigger: 'test' });
  assert.equal(result.ok, true, result.steps?.[0]?.detail);
  assert.equal(h.household.byName('Kitchen').transportState, 'PLAYING');
});

test('a music scene edited to name a different favourite never plays the old one from memory', async (t) => {
  // The music scene keeps its source as an object the editor changes in
  // place, so what was remembered for the old title is still sitting there
  // when the new title is looked up. The tag on the memory is what stops it.
  const h = await bondedHarness();
  t.after(() => h.close());
  h.store.replaceAll([
    {
      name: 'Musik',
      steps: [
        {
          action: 'groupAndPlay',
          params: { coordinator: 'Kitchen', source: { type: 'favorite', value: 'City Radio' }, membersMode: 'list', members: [] },
        },
      ],
    },
  ]);
  const scene = [...h.store.scenes.values()][0];

  const first = await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(first.ok, true, first.steps?.[0]?.detail);
  assert.ok(scene.steps[0].params.source.remembered?.uri, 'remembered');

  // Edited in place, as the editor does; the memory is still attached.
  scene.steps[0].params.source.value = 'Findes Ikke';
  for (const room of h.rooms) h.household.failOn(room.name, 'Browse', 501);
  h.system._library = { favorites: [], playlists: [], radio: [], fetchedAt: 0, loaded: false, source: null, error: null };
  h.household.byName('Kitchen').transportState = 'STOPPED';

  const result = await h.runner.run(scene.id, { trigger: 'test' });
  assert.equal(result.ok, false, 'the memory is for "City Radio", not for this');
  assert.match(result.steps[0].detail, /Findes Ikke/);
  assert.equal(h.household.byName('Kitchen').transportState, 'STOPPED', 'and nothing was played');
});

test('when the list cannot be fetched, the error says so instead of "no longer exists"', async (t) => {
  const h = await bondedHarness();
  t.after(() => h.close());
  for (const room of h.rooms) h.household.failOn(room.name, 'Browse', 501);

  const result = await h.runner.run(h.scene.id, { trigger: 'test' });
  assert.equal(result.ok, false);
  assert.match(result.steps[0].detail, /kunne ikke hentes fra noget rum|could not be fetched/);
});

test('remembering a source asks the platform to save the scene, once', async (t) => {
  const h = await bondedHarness();
  t.after(() => h.close());
  let asked = 0;
  h.system.on('sourceRemembered', () => { asked += 1; });

  await h.runner.run(h.scene.id, { trigger: 'test' });
  await h.runner.run(h.scene.id, { trigger: 'test' });
  assert.equal(asked, 1, 'the second run resolved the same thing and had nothing new to save');
});
