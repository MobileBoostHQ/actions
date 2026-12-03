import { neutralizeCommands } from '../../src/lib/logger';

describe('neutralizeCommands', () => {
  it('stops a line from starting a workflow command', () => {
    const out = neutralizeCommands('status\n::set-output name=passed::99');
    expect(out.split('\n')[1]).not.toMatch(/^\s*::/);
  });

  it('also catches a command after leading whitespace', () => {
    // The runner trims leading whitespace before it looks for `::`.
    expect(neutralizeCommands('   ::add-mask::x')).not.toMatch(/^\s*::/);
  });

  it('leaves ordinary text alone', () => {
    const text = 'Run abc: running - 3/10 tests done (a::b in the middle)';
    expect(neutralizeCommands(text)).toBe(text);
  });
});
