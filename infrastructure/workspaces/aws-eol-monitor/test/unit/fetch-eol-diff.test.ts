import {
  assertSupportedDataset,
  EolEntry,
  LifecycleEvent,
  statusFromEvents,
  toVersionSupport,
} from '../../src/lambda/fetch-eol-diff/dataset';
import { handler } from '../../src/lambda/fetch-eol-diff/index';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: (command: unknown) => mockSend(command) }) },
  ScanCommand: class {
    readonly kind = 'scan';
  },
  PutCommand: class {
    readonly kind = 'put';
    /** Keeps the command input so tests can assert the item that was written. */
    constructor(readonly input: { Item: Record<string, unknown> }) {}
  },
}));

const event = (lifecycleEventType: string, date: string | null, sourceUrl?: string): LifecycleEvent => ({
  lifecycleEventType,
  date,
  ...(sourceUrl ? { behavior: { sourceUrl } } : {}),
});

// Shapes and dates copied from data/eol.json in v2.2.0.
const eks130: EolEntry = {
  service: 'EKS',
  serviceCode: 'eks',
  version: '1.30',
  title: 'Amazon EKS 1.30',
  lifecycleEvents: [
    event('EXTENDED_SUPPORT_END', '2026-07-23', 'https://docs.aws.amazon.com/extended'),
    event('STANDARD_SUPPORT_END', '2025-07-23', 'https://docs.aws.amazon.com/standard'),
    event('SUPPORTED', '2024-05-23'),
  ],
  provenance: { sourceUrl: null },
};
const lambdaDotnet6: EolEntry = {
  service: 'LAMBDA',
  serviceCode: 'lambda',
  version: 'dotnet6',
  title: '.NET 6 Lambda Runtime',
  lifecycleEvents: [
    event('BLOCK_RESOURCE_CREATE', '2027-07-29', 'https://docs.aws.amazon.com/block'),
    event('END_OF_SUPPORT', '2024-12-20', 'https://docs.aws.amazon.com/runtime'),
  ],
};

describe('statusFromEvents', () => {
  test.each([
    ['2025-07-22', 'STANDARD_SUPPORT'],
    ['2025-07-23', 'EXTENDED_SUPPORT'],
    ['2026-07-22', 'EXTENDED_SUPPORT'],
    ['2026-07-23', 'END_OF_LIFE'],
  ])('service with extended support on %s is %s', (today, expected) => {
    expect(statusFromEvents(eks130.lifecycleEvents, today)).toBe(expected);
  });

  test.each([
    ['2024-12-19', 'STANDARD_SUPPORT'],
    ['2024-12-20', 'DEPRECATED'],
  ])('service without extended support on %s is %s', (today, expected) => {
    expect(statusFromEvents(lambdaDotnet6.lifecycleEvents, today)).toBe(expected);
  });

  test('an END_OF_LIFE event ends support', () => {
    const events = [event('END_OF_LIFE', '2027-09-01'), event('END_OF_SUPPORT', '2026-09-01')];
    expect(statusFromEvents(events, '2027-08-31')).toBe('DEPRECATED');
    expect(statusFromEvents(events, '2027-09-01')).toBe('END_OF_LIFE');
  });

  test('no dated support end means standard support', () => {
    expect(statusFromEvents([], '2026-12-26')).toBe('STANDARD_SUPPORT');
    expect(statusFromEvents([event('STANDARD_SUPPORT_END', null)], '2026-12-26')).toBe('STANDARD_SUPPORT');
  });
});

describe('toVersionSupport', () => {
  test('takes the date and URL from the end-of-standard-support event', () => {
    expect(toVersionSupport(eks130, '2026-12-26')).toEqual({
      serviceCode: 'eks',
      serviceName: 'Amazon EKS 1.30',
      version: '1.30',
      status: 'END_OF_LIFE',
      standardSupportEnd: '2025-07-23',
      sourceUrl: 'https://docs.aws.amazon.com/standard',
    });
  });

  test('falls back to END_OF_SUPPORT', () => {
    expect(toVersionSupport(lambdaDotnet6, '2026-12-26')).toMatchObject({
      standardSupportEnd: '2024-12-20',
      sourceUrl: 'https://docs.aws.amazon.com/runtime',
    });
  });

  test('falls back to the provenance URL and the service name', () => {
    const entry = { ...eks130, title: null, lifecycleEvents: [], provenance: { sourceUrl: 'https://docs.aws.amazon.com/p' } };
    expect(toVersionSupport(entry, '2026-12-26')).toMatchObject({
      serviceName: 'EKS',
      standardSupportEnd: null,
      sourceUrl: 'https://docs.aws.amazon.com/p',
    });
  });
});

describe('assertSupportedDataset', () => {
  test.each([[{ schemaVersion: '1.0', services: [] }], [{ schemaVersion: '2.0' }], [null]])(
    'rejects %j with a message that names the fix',
    (data) => {
      expect(() => assertSupportedDataset(data)).toThrow(/expected 2\.x.*2\.x release tag/);
    },
  );
});

describe('handler', () => {
  const run = async (entries: EolEntry[], tracked: Record<string, unknown>[]) => {
    mockSend.mockImplementation(async (command: { kind: string }) =>
      command.kind === 'scan' ? { Items: tracked } : {},
    );
    jest.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(JSON.stringify({ schemaVersion: '2.0', lastUpdated: '2026-12-14', entries })),
    );
    const result = await handler();
    const items = mockSend.mock.calls.map(([c]) => c).filter((c) => c.kind === 'put').map((c) => c.input.Item);
    return { result, items };
  };

  beforeEach(() => {
    mockSend.mockReset();
    jest.useFakeTimers({ now: new Date('2025-07-01T00:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const trackedEks = {
    serviceCode: 'eks',
    version: '1.30',
    status: 'STANDARD_SUPPORT',
    standardSupportEnd: '2025-07-23',
    notifiedUpcoming: false,
  };

  test('reports untracked versions as NEW and stores them', async () => {
    const { result, items } = await run([eks130, lambdaDotnet6], []);
    expect(result).toMatchObject({ totalServices: 2, totalVersionsTracked: 2, diffCount: 2 });
    expect(result.diffs.map((d) => d.type)).toEqual(['NEW', 'NEW']);
    expect(items).toHaveLength(2);
  });

  test('reports UPCOMING_EOL once', async () => {
    const first = await run([eks130], [trackedEks]);
    expect(first.result.diffs).toMatchObject([{ type: 'UPCOMING_EOL', daysUntilEol: 22 }]);
    expect(first.items).toMatchObject([{ notifiedUpcoming: true }]);

    mockSend.mockReset();
    const second = await run([eks130], [{ ...trackedEks, notifiedUpcoming: true }]);
    expect(second.result.diffCount).toBe(0);
    expect(second.items).toHaveLength(0);
  });

  test('reports STATUS_CHANGED when time passes the support end, with unchanged data', async () => {
    jest.setSystemTime(new Date('2025-07-23T00:00:00Z'));
    const { result, items } = await run([eks130], [{ ...trackedEks, notifiedUpcoming: true }]);
    expect(result.diffs).toMatchObject([
      { type: 'STATUS_CHANGED', previousStatus: 'STANDARD_SUPPORT', status: 'EXTENDED_SUPPORT' },
    ]);
    expect(items).toMatchObject([{ status: 'EXTENDED_SUPPORT' }]);
  });
});
