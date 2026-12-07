import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateProfile, loadProfile, saveProfile, STORAGE_KEY } from '../src/profile.js';
import { buildPlan, ScanClock } from '../src/scan.js';
import { SwitchInput } from '../src/input.js';
import { Practice } from '../src/practice.js';

const example = JSON.parse(readFileSync(new URL('../samples/desk.json', import.meta.url), 'utf8'));

test('row scans keep holes out and group ordering follows first occupied position', () => {
  const draft = validateProfile({...example, items: [...example.items].reverse()});
  const ids = plan => plan.map(branch => branch.items.map(item => item.id));
  assert.deepEqual(ids(buildPlan(draft)), [['lamp', 'strip'], ['bell', 'flag'], ['fan', 'blind', 'timer']]);
  assert.deepEqual(ids(buildPlan({...draft, mode: 'groups'})),
    [['lamp', 'strip'], ['bell', 'flag', 'timer'], ['fan', 'blind']]);
});

test('an invalid layout or threshold leaves the last saved profile intact', () => {
  const stored = new Map();
  const store = {getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value)};
  const saved = saveProfile(store, {...example, key: 'KeyJ'});
  const items = saved.items.map(item => ({...item}));
  items[1].col = items[0].col;
  assert.throws(() => saveProfile(store, {...saved, items}), /重叠/);
  assert.throws(() => saveProfile(store, {...saved, minHold: 700}), /长按阈值/);
  assert.deepEqual(loadProfile(store, example).profile, saved);
  stored.set(STORAGE_KEY, '{');
  assert.ok(loadProfile(store, example).warning);
});

test('elapsed deadlines advance deterministically and preserve remainder after pause', () => {
  const clock = new ScanClock(buildPlan(example), 900, 0);
  assert.equal(clock.advance(899), null);
  assert.deepEqual(clock.advance(900), {from: 'rows:1', to: 'rows:2', first: 900, steps: 1});
  assert.deepEqual(clock.advance(3800), {from: 'rows:2', to: 'rows:2', first: 1800, steps: 3});
  clock.freeze(4100);
  assert.equal(clock.advance(10000), null);
  assert.equal(clock.cursor(10000).remaining, 400);
  clock.resume(10000);
  assert.equal(clock.advance(10399), null);
  assert.equal(clock.advance(10400).to, 'rows:3');
});

test('switch duration uses inclusive boundaries and rejects repeats and stray releases', () => {
  const input = new SwitchInput(example);
  for (const [duration, kind] of [[74, 'brief'], [75, 'short'], [649, 'short'], [650, 'long']]) {
    assert.equal(input.press('Space', false, 100), true);
    assert.equal(input.press('Space', true, 110), false);
    assert.equal(input.release('Enter', 120), null);
    assert.deepEqual(input.release('Space', 100 + duration), {kind, duration});
    assert.equal(input.release('Space', 2000), null);
  }
});

test('press time locks a leaf even if its dwell ends before release', () => {
  const run = new Practice({...example, doubleTapWindow: 0}, 0);
  assert.equal(run.keyDown('Space', false, 0), true);
  run.keyUp('Space', 100);
  run.keyDown('Space', false, 1850);
  run.tick(2100);
  assert.equal(run.scan.current().id, 'strip');
  run.keyUp('Space', 2200);
  assert.deepEqual(run.chosen, [{id: 'strip', goal: 'strip', match: true}]);
  assert.equal(run.scan.current().id, 'rows:1');
  assert.equal(run.export().events.find(event => event.kind === 'up' && event.at === 2200).cursor.id, 'strip');
});

test('a brief hold preserves the remaining dwell without advancing or selecting', () => {
  const run = new Practice(example, 0);
  run.keyDown('Space', false, 880);
  run.keyUp('Space', 910);
  run.tick(929);
  assert.equal(run.scan.current().id, 'rows:1');
  run.tick(930);
  assert.equal(run.scan.current().id, 'rows:2');
  assert.equal(run.chosen.length, 0);
});

test('long release backs out of a branch, pauses at root, and resumes its remaining time', () => {
  const run = new Practice(example, 1000);
  run.keyDown('Space', false, 1000);
  run.keyUp('Space', 1100);
  run.keyDown('Space', false, 1200);
  run.keyUp('Space', 1850);
  assert.equal(run.scan.current().id, 'rows:1');
  run.keyDown('Space', false, 1950);
  run.keyUp('Space', 2600);
  assert.equal(run.phase, 'paused');
  assert.equal(run.scan.cursor(3000).remaining, 800);
  run.resume(4000);
  run.tick(4799);
  assert.equal(run.scan.current().id, 'rows:1');
  run.tick(4800);
  assert.equal(run.scan.current().id, 'rows:2');
  assert.deepEqual(run.journal.events.filter(event => ['back', 'pause', 'resume'].includes(event.kind))
    .map(event => event.kind), ['back', 'pause', 'resume']);
});

test('a canceled press never selects after recovery and the report stays tied to the running profile', () => {
  const draft = structuredClone(example);
  const run = new Practice(draft, 10);
  run.keyDown('Space', false, 20);
  run.pause(50, 'blur');
  draft.items[0].label = '修改后的草稿';
  run.resume(1900);
  assert.equal(run.keyUp('Space', 2000), false);
  assert.equal(run.chosen.length, 0);
  run.stop(2100);
  const report = run.export();
  assert.equal(report.profile.items[0].label, '台灯');
  assert.deepEqual(report.events.map(({seq, at, kind}) => [seq, at, kind]),
    [[1, 0, 'start'], [2, 10, 'down'], [3, 40, 'cancel'], [4, 40, 'pause'],
      [5, 1890, 'resume'], [6, 2090, 'stop']]);
  report.events[0].cursor.ids.push('bogus');
  assert.ok(!run.export().events[0].cursor.ids.includes('bogus'));
});

function selectLeaf(run, leafAt, hold = 100) {
  run.keyDown('Space', false, leafAt);
  run.keyUp('Space', leafAt + hold);
}

// 根层短按进入首个分支，并等过双击窗口让进入动作落定，最终停在分支内第一项。
function enterFirstBranch(run, enterAt = 0, hold = 100) {
  selectLeaf(run, enterAt, hold);
  const settleAt = enterAt + hold + example.doubleTapWindow;
  run.tick(settleAt);
  assert.equal(run.scan.branch, 0);
  assert.equal(run.pending, null);
  return settleAt;
}

test('a same-layer double tap within the window undoes the first selection and keeps both traces', () => {
  const run = new Practice(example, 0);
  assert.equal(example.doubleTapWindow, 400);
  const readyAt = enterFirstBranch(run);
  const firstAt = readyAt + 100;
  selectLeaf(run, firstAt);
  assert.deepEqual(run.chosen, [{id: 'lamp', goal: 'strip', match: false}]);
  assert.equal(run.scan.branch, null);
  assert.equal(run.scan.current().id, 'rows:1');
  const secondAt = firstAt + 300;
  selectLeaf(run, secondAt);
  assert.deepEqual(run.chosen, []);
  assert.equal(run.targetIndex, 0);
  assert.equal(run.scan.branch, null);
  assert.equal(run.scan.current().id, 'rows:1');
  const kinds = run.journal.events.map(event => event.kind);
  assert.deepEqual(kinds,
    ['start', 'down', 'up', 'enter', 'commit', 'down', 'up', 'select', 'down', 'up', 'undo']);
  const select = run.journal.events.find(event => event.kind === 'select');
  const undo = run.journal.events.find(event => event.kind === 'undo');
  assert.equal(select.detail.id, 'lamp');
  assert.equal(select.detail.deferred, true);
  assert.equal(undo.detail.id, 'lamp');
  assert.equal(undo.detail.kind, 'select');
  assert.equal(undo.detail.at, select.at);
  assert.equal(undo.cursor.id, 'rows:1');
});

test('undo restores a hit target so the goal becomes active again', () => {
  const profile = {...example, targets: ['lamp']};
  const run = new Practice(profile, 0);
  const readyAt = enterFirstBranch(run);
  selectLeaf(run, readyAt + 100);
  assert.deepEqual(run.chosen.map(choice => choice.id), ['lamp']);
  assert.equal(run.targetIndex, 1);
  selectLeaf(run, readyAt + 400);
  assert.deepEqual(run.chosen, []);
  assert.equal(run.targetIndex, 0);
  assert.equal(run.scan.current().id, 'rows:1');
});

test('a new selection can be made after undo, and repeated undos keep every trace', () => {
  const run = new Practice(example, 0);
  let readyAt = enterFirstBranch(run);
  selectLeaf(run, readyAt + 100);
  selectLeaf(run, readyAt + 400);
  assert.equal(run.chosen.length, 0);
  readyAt = enterFirstBranch(run, readyAt + 800);
  selectLeaf(run, readyAt + 100);
  selectLeaf(run, readyAt + 400);
  assert.equal(run.chosen.length, 0);
  assert.equal(run.scan.current().id, 'rows:1');
  const kinds = run.journal.events.map(event => event.kind);
  assert.equal(kinds.filter(kind => kind === 'undo').length, 2);
  assert.equal(kinds.filter(kind => kind === 'select').length, 2);
});

test('the first tap stays pending until the window lapses or the second tap arrives', () => {
  const run = new Practice(example, 0);
  selectLeaf(run, 0);
  assert.ok(run.pending);
  assert.equal(run.pending.action.kind, 'enter');
  assert.ok(!run.journal.events.some(event => event.kind === 'commit'));
  // 第二下发生在分支内，非同层双击：补做进入，并把第二下当普通选择。
  selectLeaf(run, 300);
  assert.equal(run.scan.branch, null);
  assert.deepEqual(run.journal.events.map(event => event.kind),
    ['start', 'down', 'up', 'enter', 'down', 'up', 'commit', 'select']);
  assert.deepEqual(run.chosen.map(choice => choice.id), ['lamp']);
});

test('one short press alone is committed as an ordinary action once the window expires', () => {
  const run = new Practice(example, 0);
  const readyAt = enterFirstBranch(run);
  const pressAt = readyAt + 100;
  selectLeaf(run, pressAt);
  const deadline = pressAt + 100 + example.doubleTapWindow;
  run.tick(deadline - 1);
  assert.ok(run.pending);
  run.tick(deadline);
  assert.equal(run.pending, null);
  assert.deepEqual(run.chosen, [{id: 'lamp', goal: 'strip', match: false}]);
  const commit = run.journal.events.find(event => event.kind === 'commit'
    && event.detail.kind === 'select');
  assert.equal(commit.detail.id, 'lamp');
  assert.equal(commit.at, deadline);
  assert.equal(commit.detail.at, pressAt + 100);
  run.tick(deadline + 899);
  assert.equal(run.scan.current().id, 'rows:1');
  run.tick(deadline + 900);
  assert.equal(run.scan.current().id, 'rows:2');
});

test('a second press whose down arrives after the deadline is handled as an ordinary short press', () => {
  const run = new Practice(example, 0);
  const readyAt = enterFirstBranch(run);
  const firstAt = readyAt + 100;
  selectLeaf(run, firstAt);
  const secondDown = firstAt + 100 + example.doubleTapWindow;
  run.keyDown('Space', false, secondDown);
  assert.equal(run.pending, null);
  run.keyUp('Space', secondDown + 100);
  assert.deepEqual(run.chosen.map(choice => choice.id), ['lamp']);
  assert.equal(run.scan.branch, 0);
  const kinds = run.journal.events.map(event => event.kind);
  assert.deepEqual(kinds, [
    'start', 'down', 'up', 'enter', 'commit',
    'down', 'up', 'select', 'commit', 'down', 'up', 'enter',
  ]);
  assert.equal(run.pending.action.kind, 'enter');
});

test('a second tap on a different layer never undoes and instead commits both actions', () => {
  const run = new Practice(example, 0);
  selectLeaf(run, 0);
  selectLeaf(run, 200);
  assert.equal(run.scan.branch, null);
  assert.equal(run.scan.current().id, 'rows:1');
  assert.deepEqual(run.chosen.map(choice => choice.id), ['lamp']);
  const kinds = run.journal.events.map(event => event.kind);
  assert.deepEqual(kinds, ['start', 'down', 'up', 'enter', 'down', 'up', 'commit', 'select']);
});

test('a long second press commits the pending action and then backs out normally', () => {
  const run = new Practice(example, 0);
  selectLeaf(run, 0);
  run.keyDown('Space', false, 200);
  run.keyUp('Space', 200 + example.longHold);
  assert.equal(run.scan.branch, null);
  assert.equal(run.phase, 'running');
  const kinds = run.journal.events.map(event => event.kind);
  assert.deepEqual(kinds, ['start', 'down', 'up', 'enter', 'down', 'up', 'commit', 'back']);
});

test('a doubleTapWindow of zero keeps the immediate legacy behavior with no pending state', () => {
  const run = new Practice({...example, doubleTapWindow: 0}, 0);
  selectLeaf(run, 0);
  assert.equal(run.pending, null);
  assert.equal(run.scan.branch, 0);
  run.keyDown('Space', false, 200);
  run.keyUp('Space', 300);
  assert.deepEqual(run.chosen.map(choice => choice.id), ['lamp']);
  const select = run.journal.events.find(event => event.kind === 'select');
  assert.equal(select.detail.deferred, false);
  assert.ok(!run.journal.events.some(event => ['undo', 'commit'].includes(event.kind)));
});

test('pausing or stopping while a tap is pending commits it before the phase changes', () => {
  const paused = new Practice(example, 0);
  runToPendingSelect(paused);
  paused.pause(2500, 'escape');
  assert.equal(paused.pending, null);
  assert.deepEqual(paused.chosen.map(choice => choice.id), ['lamp']);
  assert.deepEqual(paused.journal.events.map(event => event.kind),
    ['start', 'down', 'up', 'enter', 'commit', 'down', 'up', 'select', 'commit', 'pause']);

  const stopped = new Practice(example, 0);
  runToPendingSelect(stopped);
  stopped.stop(2500);
  assert.equal(stopped.pending, null);
  assert.deepEqual(stopped.export().summary.choices.map(choice => choice.id), ['lamp']);
});

function runToPendingSelect(run) {
  const readyAt = enterFirstBranch(run);
  selectLeaf(run, readyAt + 100);
  assert.equal(run.scan.branch, null);
  assert.equal(run.pending.action.kind, 'select');
}
