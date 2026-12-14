/**
 * Hardening OQ-2: the outage default becomes 'fail_closed' in @execlave/sdk
 * 2.0. Until then an application that never chose is told once per process;
 * one that set either value is not.
 */
describe('enforcementOnOutage default notice', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.resetModules();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const make = (extra: Record<string, unknown> = {}) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Execlave } = require('../client');
    return new Execlave({
      apiKey: 'ag_test_key123456789012',
      asyncMode: false,
      enableControlChannel: false,
      ...extra,
    });
  };
  const notices = () =>
    warn.mock.calls.filter((c) => String(c[0]).includes('enforcementOnOutage is not set'));

  it('warns once per process when the option is not set, and keeps fail_open', () => {
    const exe = make();
    make();
    expect(notices()).toHaveLength(1);
    expect(String(notices()[0][0])).toMatch(/"fail_closed" in @execlave\/sdk 2\.0/);
    expect(exe.enforcementOnOutage).toBe('fail_open');
  });

  it.each(['fail_open', 'fail_closed'])('is silent when set to %s', (mode) => {
    make({ enforcementOnOutage: mode });
    expect(notices()).toHaveLength(0);
  });
});
