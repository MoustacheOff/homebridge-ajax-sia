import { describe, expect, it } from 'vitest';

import { WarningThrottle } from '../src/sia/throttle.js';

const HOUR = 60 * 60_000;

describe('WarningThrottle', () => {
  const setup = () => {
    let now = 1_000_000;
    const throttle = new WarningThrottle(() => now);
    return { throttle, advance: (ms: number) => void (now += ms) };
  };

  it('lets the first warning through as it is', () => {
    const { throttle } = setup();
    expect(throttle.check('a', 'Rejected: a')).toBe('Rejected: a');
  });

  it('holds back the same warning for an hour, then says how many it held back', () => {
    const { throttle, advance } = setup();
    throttle.check('a', 'text');
    advance(60_000);
    expect(throttle.check('a', 'text')).toBeUndefined();
    expect(throttle.check('a', 'text')).toBeUndefined();
    advance(HOUR);
    expect(throttle.check('a', 'text')).toBe('text (2 like it held back since)');
    advance(HOUR);
    expect(throttle.check('a', 'text')).toBe('text');
  });

  it('keeps different warnings apart', () => {
    const { throttle } = setup();
    expect(throttle.check('a', 'one')).toBe('one');
    expect(throttle.check('b', 'two')).toBe('two');
    expect(throttle.check('a', 'one')).toBeUndefined();
  });

  it('takes two warnings that only differ by a number for the same one', () => {
    const { throttle } = setup();
    expect(throttle.check('Timestamp off by 12s', 'first')).toBe('first');
    expect(throttle.check('Timestamp off by 13s', 'second')).toBeUndefined();
  });

  it('forgets the oldest warnings rather than growing without end', () => {
    const { throttle } = setup();
    for (let i = 0; i < 70; i++) {
      throttle.check(`warning ${'x'.repeat(i)}`, 'text');
    }
    // The first ones are gone, so they show again; the latest one is still remembered.
    expect(throttle.check(`warning ${'x'.repeat(0)}`, 'again')).toBe('again');
    expect(throttle.check(`warning ${'x'.repeat(69)}`, 'again')).toBeUndefined();
  });
});
