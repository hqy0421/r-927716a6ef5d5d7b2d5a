import { validateProfile } from '../config/profile.js';
import { buildPlan, ScanClock } from './scan.js';
import { SwitchInput } from './input.js';
import { Journal } from '../trace/journal.js';

export class Practice {
  constructor(profile, time) {
    this.profile = validateProfile(profile);
    this.plan = buildPlan(this.profile);
    this.scan = new ScanClock(this.plan, this.profile.dwell, time);
    this.input = new SwitchInput(this.profile);
    this.journal = new Journal(time);
    this.phase = 'running';
    this.targetIndex = 0;
    this.chosen = [];
    this.pending = null;
    this.now = time;
    this.note(time, 'start');
  }

  time(value) {
    this.now = Math.max(value, this.now);
    return this.now;
  }

  note(time, kind, detail = {}) {
    this.journal.append(time, kind, this.scan.cursor(time), detail);
  }

  tick(time) {
    time = this.time(time);
    if (this.phase !== 'running') return;
    this.flushPending(time);
    const step = this.scan.advance(time);
    if (step) {
      this.note(time, 'advance', {
        ...step, first: step.first - this.journal.startTime,
      });
    }
  }

  flushPending(time, force = false) {
    if (!this.pending || (!force && time < this.pending.deadline)) return null;
    const pending = this.pending;
    this.pending = null;
    this.scan.rearm(time);
    this.note(time, 'commit', {id: pending.action.id, kind: pending.action.kind, at: pending.at});
    return pending;
  }

  keyDown(code, repeat, time) {
    if (this.phase !== 'running') return false;
    time = this.time(time);
    this.tick(time);
    if (!this.input.press(code, repeat, time)) return false;
    this.scan.freeze(time);
    this.note(time, 'down', {code});
    return true;
  }

  keyUp(code, time) {
    if (this.phase !== 'running') return false;
    time = this.time(time);
    const stroke = this.input.release(code, time);
    if (!stroke) return false;
    this.note(time, 'up', {code, ...stroke});
    if (stroke.kind === 'brief') {
      this.scan.resume(time);
      this.note(time, 'brief', stroke);
      return true;
    }
    if (stroke.kind === 'long') {
      this.flushPending(time, true);
      const back = this.scan.leave(time);
      if (back) this.note(time, back.kind, {id: back.id});
      else this.pause(time, 'long-press');
      return true;
    }
    if (this.pending) {
      this.resolveDoubleTap(time);
      return true;
    }
    const targetIndexBefore = this.targetIndex;
    const chosenSizeBefore = this.chosen.length;
    const action = this.scan.activate(time);
    const deferred = this.profile.doubleTapWindow > 0;
    this.recordAction(time, action, deferred);
    if (deferred) {
      this.pending = {
        action,
        at: time - this.journal.startTime,
        deadline: time + this.profile.doubleTapWindow,
        targetIndex: targetIndexBefore,
        chosenSize: chosenSizeBefore,
      };
    } else {
      this.scan.rearm(time);
    }
    return true;
  }

  recordAction(time, action, deferred = false) {
    if (action.kind === 'enter') {
      this.note(time, 'enter', {id: action.id, deferred});
      return;
    }
    const goal = this.profile.targets[this.targetIndex] ?? null;
    const match = action.id === goal;
    this.chosen.push({id: action.id, goal, match});
    if (match) this.targetIndex += 1;
    this.note(time, 'select', {id: action.id, goal, match, deferred});
  }

  resolveDoubleTap(time) {
    const pending = this.pending;
    this.pending = null;
    if (pending.action.kind === 'select') {
      // 选择后游标已回到根层并冻结，双击撤回到那一步并重开完整停留。
      this.chosen.length = pending.chosenSize;
      this.targetIndex = pending.targetIndex;
      this.scan.rearm(time);
      this.note(time, 'undo', {id: pending.action.id, kind: 'select', at: pending.at});
      return;
    }
    // 挂起的是进入：第二下发生在分支内（非同层），先补做进入，再把第二下当普通选择。
    this.note(time, 'commit', {id: pending.action.id, kind: 'enter', at: pending.at});
    const action = this.scan.activate(time);
    this.recordAction(time, action, false);
  }

  pause(time, reason) {
    if (this.phase !== 'running') return;
    time = this.time(time);
    this.tick(time);
    this.flushPending(time, true);
    const canceled = this.input.cancel(time);
    if (canceled) this.note(time, 'cancel', {reason, ...canceled});
    this.scan.freeze(time);
    this.phase = 'paused';
    this.note(time, 'pause', {reason});
  }

  resume(time) {
    if (this.phase !== 'paused') return;
    time = this.time(time);
    this.scan.resume(time);
    this.phase = 'running';
    this.note(time, 'resume');
  }

  stop(time) {
    if (this.phase === 'stopped') return;
    time = this.time(time);
    this.tick(time);
    this.flushPending(time, true);
    const canceled = this.input.cancel(time);
    if (canceled) this.note(time, 'cancel', {reason: 'stop', ...canceled});
    this.scan.freeze(time);
    this.phase = 'stopped';
    this.note(time, 'stop');
  }

  summary() {
    return {
      phase: this.phase, targetIndex: this.targetIndex,
      targetCount: this.profile.targets.length, choices: [...this.chosen],
    };
  }

  export() {
    return this.journal.report(this.profile, this.plan, this.summary());
  }
}
