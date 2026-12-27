import { StaticJsonRpcProvider } from '@ethersproject/providers';
import { LibraryError, RpcProvider } from 'starknet';
import { withTimeout } from './fetch';
import networks from '../networks.json';

export interface ProviderOptions {
  readonly broviderUrl?: string;
  readonly timeout?: number;
  readonly clientName?: string;
  /**
   * Keycard API key of the caller, sent to Brovider in the `x-api-key` header:
   * not in the URL, which ethers puts in its error messages
   */
  readonly apiKey?: string;
}

type NormalizedProviderOptions = Required<
  Omit<ProviderOptions, 'clientName' | 'apiKey'>
> &
  Pick<ProviderOptions, 'clientName' | 'apiKey'>;

type ProviderInstance = StaticJsonRpcProvider | RpcProvider;

export type ProviderType = 'evm' | 'starknet';

export const STARKNET_NETWORK_IDS = [
  '0x534e5f4d41494e',
  '0x534e5f5345504f4c4941'
] as const;

export type StarknetNetworkId = typeof STARKNET_NETWORK_IDS[number];

const DEFAULT_BROVIDER_URL = 'https://rpc.snapshot.org' as const;
const CLIENT_NAME_PATTERN = /^[a-z0-9.-]{1,32}$/i;
const API_KEY_PATTERN = /^[a-z0-9_-]{1,128}$/i;
export const DEFAULT_TIMEOUT = 25000 as const;
export const MAX_MEMO_SIZE = 1000;

const providerMemo = new Map<string, ProviderInstance>();

const providerFnMap: Record<
  ProviderType,
  (networkId: string, options: NormalizedProviderOptions) => ProviderInstance
> = {
  evm: getEvmProvider,
  starknet: getStarknetProvider
};

export function normalizeOptions(
  options: ProviderOptions = {}
): NormalizedProviderOptions {
  const { timeout } = options;
  let { clientName, apiKey } = options;

  if (
    clientName !== undefined &&
    (typeof clientName !== 'string' || !CLIENT_NAME_PATTERN.test(clientName))
  ) {
    console.warn('Ignoring invalid clientName:', clientName);
    clientName = undefined;
  }

  // An unset env var gives an empty key: no key, without a warning
  if (apiKey && (typeof apiKey !== 'string' || !API_KEY_PATTERN.test(apiKey))) {
    console.warn('Ignoring invalid apiKey');
    apiKey = undefined;
  }

  return {
    broviderUrl: options.broviderUrl || DEFAULT_BROVIDER_URL,
    clientName: clientName?.toLowerCase(),
    apiKey: apiKey || undefined,
    // Not `??`: it passes `NaN` through (`Number()` of an unset env var), and
    // `setTimeout(..., NaN)` fires on the next tick, aborting every request.
    timeout:
      typeof timeout === 'number' && Number.isFinite(timeout) && timeout >= 0
        ? // setTimeout's delay is a 32-bit signed int; above this Node
          // silently clamps it to ~1ms instead of the requested duration.
          Math.min(timeout, 2_147_483_647)
        : DEFAULT_TIMEOUT
  };
}

// Chain IDs missing from networks.json are EVM chains served by Brovider
export function isValidNetwork(network: string | number): boolean {
  return (
    Object.prototype.hasOwnProperty.call(networks, network) ||
    /^[1-9]\d{0,14}$/.test(String(network))
  );
}

export function getBroviderNetworkId(network: string | number): string {
  if (!isValidNetwork(network)) {
    throw new Error(`Network '${network}' is not supported`);
  }
  return networks[network]?.broviderId || String(network);
}

// Networks can come from request params, so evict the oldest entry once full
export function memoize<T>(memo: Map<string, T>, key: string, value: T): T {
  if (memo.size >= MAX_MEMO_SIZE) memo.delete(memo.keys().next().value);
  memo.set(key, value);
  return value;
}

export function getProviderType(network: string | number): ProviderType {
  return networks[network]?.starknet ? 'starknet' : 'evm';
}

export function createMemoKey(
  networkId: string,
  options: NormalizedProviderOptions
): string {
  return `${networkId}:${options.broviderUrl}:${options.timeout}:${
    options.clientName ?? ''
  }${options.apiKey ? `:${options.apiKey}` : ''}`;
}

export function createProviderUrl(
  networkId: string,
  options: NormalizedProviderOptions
): string {
  const url = `${options.broviderUrl}/${networkId}`;
  return options.clientName ? `${url}?client=${options.clientName}` : url;
}

export function createProviderHeaders(
  options: NormalizedProviderOptions
): Record<string, string> | undefined {
  return options.apiKey ? { 'x-api-key': options.apiKey } : undefined;
}

type IsAny<T> = 0 extends 1 & T ? true : false;

export type ProviderFor<T extends string | number> = IsAny<T> extends true
  ? StaticJsonRpcProvider
  : T extends StarknetNetworkId
  ? RpcProvider
  : StaticJsonRpcProvider;

export default function getProvider<T extends string | number>(
  network: T,
  options?: ProviderOptions
): ProviderFor<T>;
export default function getProvider(
  network: string | number,
  options: ProviderOptions = {}
): ProviderInstance {
  const networkId = getBroviderNetworkId(network);
  const normalizedOptions = normalizeOptions(options);
  const memoKey = createMemoKey(networkId, normalizedOptions);

  const memoized = providerMemo.get(memoKey);
  if (memoized) {
    return memoized;
  }

  const providerType = getProviderType(network);
  const provider = providerFnMap[providerType](networkId, normalizedOptions);

  return memoize(providerMemo, memoKey, provider);
}

function getEvmProvider(
  networkId: string,
  options: NormalizedProviderOptions
): StaticJsonRpcProvider {
  return new StaticJsonRpcProvider(
    {
      url: createProviderUrl(networkId, options),
      headers: createProviderHeaders(options),
      timeout: options.timeout,
      allowGzip: true
    },
    Number(networkId)
  );
}

// LibraryError specifically: RpcChannel#errorHandler re-throws anything else
// as a bare `Error(message)`, which would drop `code`. Nothing outside this
// call site needs it, so it stays out of the primitive.
const starknetTimeoutError = (timeout: number) =>
  Object.assign(new LibraryError(`Request timeout after ${timeout}ms`), {
    code: 'TIMEOUT'
  });

function getStarknetProvider(
  networkKey: string,
  options: NormalizedProviderOptions
): RpcProvider {
  return new RpcProvider({
    nodeUrl: createProviderUrl(networkKey, options),
    headers: createProviderHeaders(options),
    blockIdentifier: 'latest',
    // At 0 there is no deadline to add, so leave starknet its own transport
    // (`baseFetch ?? ponyfill`) rather than swap the transport for nothing.
    // Native `fetch`, bound like starknet's own browser default: the package
    // floor has it everywhere (Node >= 18, evergreen browsers), and
    // cross-fetch would downgrade it — node-fetch 2 on Node (losing
    // connection reuse), an XHR ponyfill in the bundled browser build.
    baseFetch:
      options.timeout > 0
        ? withTimeout(fetch.bind(globalThis), options.timeout, {
            timeoutError: starknetTimeoutError
          })
        : undefined
  });
}
