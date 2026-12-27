import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { AddressInfo, createServer, Server, Socket } from 'net';
import { createServer as createHttpServer, IncomingHttpHeaders } from 'http';
import getProvider, {
  DEFAULT_TIMEOUT,
  createMemoKey,
  getProviderType,
  normalizeOptions,
  STARKNET_NETWORK_IDS
} from '../../../src/utils/provider';
import { getViemClient } from '../../../src/utils/viem';
import networks from '../../../src/networks.json';
import { LibraryError, RpcProvider } from 'starknet';

const STARKNET_NETWORK = '0x534e5f4d41494e';
const API_KEY = 'ab'.repeat(32);

/** A JSON-RPC node on localhost that records the URL and headers it gets. */
async function recordingNode(status = 200) {
  const requests: { url?: string; headers: IncomingHttpHeaders }[] = [];
  const server = createHttpServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    req.resume().on('end', () => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, requests, url: `http://127.0.0.1:${port}` };
}

describe('test providers', () => {
  describe('getProvider()', () => {
    test('should return a provider for EVM networks', async () => {
      expect(getProvider('1').getNetwork()).resolves.toEqual(
        expect.objectContaining({
          chainId: 1
        })
      );
    });

    test('should accept a network param as number', async () => {
      expect(getProvider(1).getNetwork()).resolves.toEqual(
        expect.objectContaining({
          chainId: 1
        })
      );
    });

    test('should return a provider for Starknet networks', async () => {
      expect(getProvider('0x534e5f4d41494e').getChainId()).resolves.toEqual(
        '0x534e5f4d41494e'
      );
    });

    test('should throw an error for unsupported networks', () => {
      expect(() => getProvider('0x123')).toThrowError(
        "Network '0x123' is not supported"
      );
    });

    test('should return an EVM provider for chain IDs missing from networks.json', () => {
      expect(getProvider('5042999').connection.url).toBe(
        'https://rpc.snapshot.org/5042999'
      );
      expect(getViemClient(5042999).transport.url).toBe(
        'https://rpc.snapshot.org/5042999'
      );
    });

    test('should evict the oldest provider once MAX_MEMO_SIZE is reached', async () => {
      vi.resetModules();
      const { default: freshGetProvider, MAX_MEMO_SIZE } = await import(
        '../../../src/utils/provider'
      );
      const oldest = freshGetProvider('91');
      for (let i = 2; i <= MAX_MEMO_SIZE; i++) freshGetProvider(`9${i}`);
      expect(freshGetProvider('91')).toBe(oldest);

      const newest = freshGetProvider('5042999');
      expect(freshGetProvider('5042999')).toBe(newest);
      expect(freshGetProvider('91')).not.toBe(oldest);
    });

    test('should type every Starknet network in networks.json as Starknet', () => {
      expect([...STARKNET_NETWORK_IDS].sort()).toEqual(
        Object.keys(networks)
          .filter((id) => getProviderType(id) === 'starknet')
          .sort()
      );
    });

    test('should add a lowercase client name to EVM and Starknet provider URLs', () => {
      const evmProvider = getProvider('1', { clientName: 'Sequencer' });
      const starknetProvider = getProvider(STARKNET_NETWORK, {
        clientName: 'Sequencer'
      });

      expect(evmProvider.connection.url).toBe(
        'https://rpc.snapshot.org/1?client=sequencer'
      );
      expect(starknetProvider.channel.nodeUrl).toBe(
        'https://rpc.snapshot.org/sn?client=sequencer'
      );
    });

    test('should leave provider URLs unchanged without a client name', () => {
      const evmProvider = getProvider('1');
      const starknetProvider = getProvider(STARKNET_NETWORK);

      expect(evmProvider.connection.url).toBe('https://rpc.snapshot.org/1');
      expect(starknetProvider.channel.nodeUrl).toBe(
        'https://rpc.snapshot.org/sn'
      );
    });

    test('should send an API key in a header, never in the URL', async () => {
      const node = await recordingNode();
      const options = { broviderUrl: node.url, apiKey: API_KEY };
      try {
        await Promise.allSettled([
          getProvider('1', { ...options, clientName: 'sequencer' }).send(
            'eth_blockNumber',
            []
          ),
          getProvider(STARKNET_NETWORK, options).getBlockNumber(),
          getViemClient('1', options).getBlockNumber()
        ]);

        expect(node.requests.map((r) => r.url).sort()).toEqual([
          '/1',
          '/1?client=sequencer',
          '/sn'
        ]);
        expect(node.requests.map((r) => r.headers['x-api-key'])).toEqual([
          API_KEY,
          API_KEY,
          API_KEY
        ]);
      } finally {
        node.server.close();
      }
    });

    test('should send no API key header without a key', async () => {
      const node = await recordingNode();
      const options = { broviderUrl: node.url, apiKey: '' };
      try {
        await Promise.allSettled([
          getProvider('1', options).send('eth_blockNumber', []),
          getProvider(STARKNET_NETWORK, options).getBlockNumber(),
          getViemClient('1', options).getBlockNumber()
        ]);

        expect(node.requests).toHaveLength(3);
        for (const { headers } of node.requests) {
          expect(headers).not.toHaveProperty('x-api-key');
        }
      } finally {
        node.server.close();
      }
    });

    test('should keep the API key out of a provider error', async () => {
      const node = await recordingNode(500);
      try {
        const error = await getProvider('1', {
          broviderUrl: node.url,
          apiKey: API_KEY
        })
          .send('eth_blockNumber', [])
          .catch((err) => err);

        expect(error.message).toContain(node.url);
        expect(JSON.stringify({ ...error, m: error.message })).not.toContain(
          API_KEY
        );
      } finally {
        node.server.close();
      }
    });

    test('should memoize providers by API key', () => {
      const withKey = getProvider('1', {
        clientName: 'stamp',
        apiKey: API_KEY
      });

      expect(getProvider('1', { clientName: 'stamp', apiKey: API_KEY })).toBe(
        withKey
      );
      expect(getProvider('1', { clientName: 'stamp' })).not.toBe(withKey);
      expect(
        getProvider('1', { clientName: 'stamp', apiKey: 'other' })
      ).not.toBe(withKey);
      // An unset env var
      expect(getProvider('1', { clientName: 'stamp', apiKey: '' })).toBe(
        getProvider('1', { clientName: 'stamp' })
      );
    });

    test('should memoize providers by lowercase client name', () => {
      const provider1 = getProvider('1', { clientName: 'Sequencer' });
      const provider2 = getProvider('1', { clientName: 'sequencer' });
      const provider3 = getProvider('1', { clientName: 'score-api' });

      expect(provider1).toBe(provider2);
      expect(provider1).not.toBe(provider3);
    });

    test('should not collide with legacy memo keys', () => {
      const provider1 = getProvider('1', {
        broviderUrl: 'http://localhost:3000',
        timeout: 25000
      });
      const provider2 = getProvider('1', {
        broviderUrl: 'http://localhost',
        timeout: 3000,
        clientName: '25000'
      });

      expect(provider1).not.toBe(provider2);
    });

    test('should memoize providers with same network and options', () => {
      const provider1 = getProvider('1');
      const provider2 = getProvider('1');
      const provider3 = getProvider(1); // Different type but same network

      expect(provider1).toBe(provider2);
      expect(provider1).toBe(provider3);
    });

    test('should create different instances for different options', () => {
      const provider1 = getProvider('1');
      const provider2 = getProvider('1', { timeout: 30000 });
      const provider3 = getProvider('1', { broviderUrl: 'https://custom.rpc' });

      expect(provider1).not.toBe(provider2);
      expect(provider1).not.toBe(provider3);
      expect(provider2).not.toBe(provider3);
    });

    test('should memoize providers with identical custom options', () => {
      const options = { timeout: 30000, broviderUrl: 'https://custom.rpc' };
      const provider1 = getProvider('1', options);
      const provider2 = getProvider('1', { ...options });
      const provider3 = getProvider('1', {
        timeout: 30000,
        broviderUrl: 'https://custom.rpc'
      });

      expect(provider1).toBe(provider2);
      expect(provider1).toBe(provider3);
    });

    test('should create separate instances for different networks', () => {
      const ethProvider = getProvider('1');
      const bscProvider = getProvider('56');
      const starknetProvider = getProvider('0x534e5f4d41494e');

      expect(ethProvider).not.toBe(bscProvider);
      expect(ethProvider).not.toBe(starknetProvider);
      expect(bscProvider).not.toBe(starknetProvider);
    });
  });

  describe('getViemClient()', () => {
    test('should return a client for EVM networks', async () => {
      expect(getViemClient('1').getChainId()).resolves.toBe(1);
    });

    test('should accept a network param as number', async () => {
      expect(getViemClient(1).getChainId()).resolves.toBe(1);
    });

    test('should throw an error for unsupported networks', () => {
      expect(() => getViemClient('0x123')).toThrowError(
        "Network '0x123' is not supported"
      );
    });

    test('should throw an error for non-EVM networks', () => {
      expect(() => getViemClient('0x534e5f4d41494e')).toThrowError(
        "Network '0x534e5f4d41494e' is not supported"
      );
    });

    test('should leave the transport URL unchanged without a client name', () => {
      expect(getViemClient('1').transport.url).toBe(
        'https://rpc.snapshot.org/1'
      );
    });

    test('should add a lowercase client name to the transport URL', () => {
      const client = getViemClient('1', { clientName: 'Score-API' });

      expect(client.transport.url).toBe(
        'https://rpc.snapshot.org/1?client=score-api'
      );
    });

    test('should memoize clients by lowercase client name', () => {
      const client1 = getViemClient('1', { clientName: 'Score-API' });
      const client2 = getViemClient('1', { clientName: 'score-api' });
      const client3 = getViemClient('1', { clientName: 'sequencer' });

      expect(client1).toBe(client2);
      expect(client1).not.toBe(client3);
    });

    test('should memoize clients with same network and options', () => {
      const client1 = getViemClient('1');
      const client2 = getViemClient('1');
      const client3 = getViemClient(1); // Different type but same network

      expect(client1).toBe(client2);
      expect(client1).toBe(client3);
    });

    test('should create different instances for different options', () => {
      const client1 = getViemClient('1');
      const client2 = getViemClient('1', { timeout: 30000 });
      const client3 = getViemClient('1', { broviderUrl: 'https://custom.rpc' });

      expect(client1).not.toBe(client2);
      expect(client1).not.toBe(client3);
      expect(client2).not.toBe(client3);
    });

    test('should create separate instances for different networks', () => {
      expect(getViemClient('1')).not.toBe(getViemClient('56'));
    });
  });

  describe('memoization edge cases', () => {
    test('should handle undefined vs default options correctly', () => {
      const provider1 = getProvider('1');
      const provider2 = getProvider('1', {});
      const provider3 = getProvider('1', {
        broviderUrl: 'https://rpc.snapshot.org',
        timeout: 25000
      });

      expect(provider1).toBe(provider2);
      expect(provider1).toBe(provider3);
    });

    test('should handle Starknet provider memoization', () => {
      const provider1 = getProvider('0x534e5f4d41494e');
      const provider2 = getProvider('0x534e5f4d41494e', {});

      expect(provider1).toBe(provider2);
    });

    test('should memoize across EVM and Starknet provider types', () => {
      const evmProvider1 = getProvider('1');
      const evmProvider2 = getProvider('1');
      const starknetProvider1 = getProvider('0x534e5f4d41494e');
      const starknetProvider2 = getProvider('0x534e5f4d41494e');

      expect(evmProvider1).toBe(evmProvider2);
      expect(starknetProvider1).toBe(starknetProvider2);
      expect(evmProvider1).not.toBe(starknetProvider1);
    });

    test('should handle nullish values in options correctly', () => {
      const provider1 = getProvider('1', { timeout: undefined });
      const provider2 = getProvider('1', { broviderUrl: null as any });
      const provider3 = getProvider('1');

      expect(provider1).toBe(provider3);
      expect(provider2).toBe(provider3);
    });
  });

  describe('error handling and validation', () => {
    test('should throw descriptive errors for invalid networks', () => {
      const invalidNetworks = [
        'invalid',
        '01',
        '1.5',
        'constructor',
        '__proto__',
        '0xInvalid',
        '',
        null,
        undefined
      ];

      invalidNetworks.forEach((network) => {
        expect(() => getProvider(network as any)).toThrow(
          /Network .* is not supported/
        );
      });
    });

    test('should validate network types consistently', () => {
      // String and number representations should work identically
      const networks = [
        ['1', 1],
        ['56', 56],
        ['137', 137]
      ];

      networks.forEach(([strNetwork, numNetwork]) => {
        expect(() => getProvider(strNetwork)).not.toThrow();
        expect(() => getProvider(numNetwork)).not.toThrow();
        expect(getProvider(strNetwork)).toBe(getProvider(numNetwork));
      });
    });
  });

  describe('provider type consistency', () => {
    test('should return correct provider types for EVM networks', () => {
      const evmProvider = getProvider('1');

      expect(evmProvider.constructor.name).toMatch(/StaticJsonRpcProvider/);
    });

    test('should return correct provider types for Starknet networks', () => {
      const starknetProvider = getProvider('0x534e5f4d41494e');

      expect(starknetProvider).toBeInstanceOf(RpcProvider);
    });

    test('should preserve provider configuration in memoized instances', () => {
      const customOptions = {
        timeout: 15000,
        broviderUrl: 'https://custom.snapshot.org'
      };

      const provider1 = getProvider('1', customOptions);
      const provider2 = getProvider('1', customOptions);

      expect(provider1).toBe(provider2);
      // Verify the provider was configured with custom options
      expect(provider1.connection.timeout).toBe(15000);
      expect(provider1.connection.url).toContain('custom.snapshot.org');
    });
  });
});

describe('Starknet provider timeout', () => {
  // Not a refused connection: that one fails fast on its own.
  let server: Server;
  // A proxy that wedges after it has relayed the upstream headers.
  let headersOnlyServer: Server;
  let sockets: Socket[] = [];
  let broviderUrl: string;
  let headersOnlyUrl: string;

  const listen = async (server: Server): Promise<string> => {
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve())
    );
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    // The deadline aborts mid-request, so an RST is expected; an unhandled
    // 'error' on a socket takes the worker down rather than failing a test.
    const accept = (socket: Socket) => {
      socket.on('error', () => {
        /* expected */
      });
      sockets.push(socket);
      return socket;
    };

    server = createServer(accept);
    headersOnlyServer = createServer((socket) => {
      accept(socket).on('data', () =>
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 24\r\n\r\n'
        )
      );
    });
    broviderUrl = await listen(server);
    headersOnlyUrl = await listen(headersOnlyServer);
  });

  afterAll(async () => {
    sockets.forEach((socket) => socket.destroy());
    sockets = [];
    await Promise.all(
      [server, headersOnlyServer].map(
        (s) => new Promise<void>((resolve) => s.close(() => resolve()))
      )
    );
  });

  test('rejects a hung request instead of hanging', async () => {
    const provider = getProvider(STARKNET_NETWORK, {
      broviderUrl,
      timeout: 300
    });
    const start = Date.now();

    await expect(provider.getSpecVersion()).rejects.toThrow(
      'Request timeout after 300ms'
    );

    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(3000);
  });

  test('rejects when the body stalls after the headers arrive', async () => {
    const provider = getProvider(STARKNET_NETWORK, {
      broviderUrl: headersOnlyUrl,
      timeout: 300
    });
    const start = Date.now();

    await expect(provider.getSpecVersion()).rejects.toMatchObject({
      message: 'Request timeout after 300ms',
      code: 'TIMEOUT'
    });

    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(3000);
  });

  test('leaves starknet its own transport when the timeout is disabled', () => {
    const provider = getProvider(STARKNET_NETWORK, { broviderUrl, timeout: 0 });
    const stock = new RpcProvider({ nodeUrl: broviderUrl }) as any;

    expect(provider.channel.baseFetch).toBe(stock.channel.baseFetch);
  });

  // cross-fetch's Node entry is node-fetch 2, which sets `Connection: close`
  // whenever no agent is passed, so it reuses no connection to the brovider.
  test('does not close the connection after every request', async () => {
    const requests: string[] = [];
    const open: Socket[] = [];
    const rpcServer = createServer((socket) => {
      open.push(socket);
      socket.on('data', (chunk) => {
        requests.push(chunk.toString());
        const body = '{"jsonrpc":"2.0","id":1,"result":"0.8.1"}';
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n' +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
        );
      });
    });
    const rpcUrl = await listen(rpcServer);

    try {
      const provider = getProvider(STARKNET_NETWORK, {
        broviderUrl: rpcUrl,
        timeout: 1000
      });

      await expect(provider.getSpecVersion()).resolves.toBe('0.8.1');
      expect(requests.join('')).not.toMatch(/^connection:\s*close/im);
    } finally {
      open.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    }
  });

  test('rejects with the same error code as the EVM provider', async () => {
    const provider = getProvider(STARKNET_NETWORK, {
      broviderUrl,
      timeout: 400
    });
    const request = provider.getSpecVersion();

    // A plain Error would come back out of RpcChannel#errorHandler stripped of
    // `code`, so the class is what keeps the code assertion true.
    await expect(request).rejects.toBeInstanceOf(LibraryError);
    await expect(request).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  test('applies the default timeout when none is passed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      const provider = getProvider(STARKNET_NETWORK, { broviderUrl });
      const assertion = expect(provider.getSpecVersion()).rejects.toThrow(
        `Request timeout after ${DEFAULT_TIMEOUT}ms`
      );

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Starknet provider block tag', () => {
  test('sends latest, not the starknet.js default, when a call names no block', async () => {
    const bodies: string[] = [];
    const open: Socket[] = [];
    const rpcServer = createServer((socket) => {
      open.push(socket);
      socket.on('error', () => undefined);
      socket.on('data', (chunk) => {
        const request = chunk.toString();
        bodies.push(request);
        const body = request.includes('starknet_specVersion')
          ? '{"jsonrpc":"2.0","id":1,"result":"0.8.1"}'
          : '{"jsonrpc":"2.0","id":1,"result":["0x0"]}';
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n' +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
        );
      });
    });
    await new Promise<void>((resolve) =>
      rpcServer.listen(0, '127.0.0.1', () => resolve())
    );
    const rpcUrl = `http://127.0.0.1:${
      (rpcServer.address() as AddressInfo).port
    }`;

    try {
      const provider = getProvider(STARKNET_NETWORK, {
        broviderUrl: rpcUrl,
        timeout: 1000
      });

      await provider.callContract({
        contractAddress: '0x1',
        entrypoint: 'address_to_domain',
        calldata: []
      });

      const call = bodies
        .map((request) => JSON.parse(request.split('\r\n\r\n')[1]))
        .find(({ method }) => method === 'starknet_call');

      expect(call.params.block_id).toBe('latest');
    } finally {
      open.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    }
  });
});

describe('normalizeOptions()', () => {
  test.each([
    ['', 'empty'],
    ['space name', 'spaces'],
    ['client_name', 'underscores'],
    ['score-api&client=sequencer', 'ampersands'],
    ['score-api=sequencer', 'equals signs'],
    ['score-api?client=sequencer', 'question marks'],
    ['score-api#sequencer', 'hashes'],
    ['a'.repeat(33), 'more than 32 characters'],
    [null, 'non-string values'],
    [Object.create(null), 'non-coercible objects']
  ])('ignores client names with %s (%s)', (clientName) => {
    const warning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    try {
      expect(
        normalizeOptions({ clientName: clientName as any }).clientName
      ).toBeUndefined();
      expect(warning).toHaveBeenCalledWith(
        'Ignoring invalid clientName:',
        clientName
      );
    } finally {
      warning.mockRestore();
    }
  });

  test.each([
    ['key&client=sequencer', 'ampersands'],
    ['key=1', 'equals signs'],
    ['key#1', 'hashes'],
    ['key 1', 'spaces'],
    ['a'.repeat(129), 'more than 128 characters'],
    [123, 'non-string values']
  ])('ignores API keys with %s (%s), without logging them', (apiKey) => {
    const warning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    try {
      expect(
        normalizeOptions({ apiKey: apiKey as any }).apiKey
      ).toBeUndefined();
      expect(warning).toHaveBeenCalledWith('Ignoring invalid apiKey');
    } finally {
      warning.mockRestore();
    }
  });

  test('takes an empty API key as no key, without a warning', () => {
    const warning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    try {
      expect(normalizeOptions({ apiKey: '' }).apiKey).toBeUndefined();
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  test('uses a fixed memo key format without a client name', () => {
    expect(createMemoKey('1', normalizeOptions())).toBe(
      '1:https://rpc.snapshot.org:25000:'
    );
  });

  test.each([
    [undefined, DEFAULT_TIMEOUT],
    [NaN, DEFAULT_TIMEOUT],
    [Infinity, DEFAULT_TIMEOUT],
    [-100, DEFAULT_TIMEOUT],
    [0, 0],
    [30000, 30000],
    // Above this Node clamps the setTimeout delay to ~1ms.
    [2_147_483_648, 2_147_483_647],
    [3e9, 2_147_483_647]
  ])('normalizes a timeout of %s to %s', (timeout, expected) => {
    expect(normalizeOptions({ timeout }).timeout).toBe(expected);
  });
});
