import { erc20Abi, getAddress, isAddress, zeroAddress } from 'viem';
import { shape } from 'viem/chains';
import type { InferSchema } from 'xmcp';
import { z } from 'zod';
import { rpcClient } from '../../clients';
import { config } from '../../config';
import type { ToolErrorOutput } from '../../types';

const address = z.string().refine((value) => isAddress(value), 'Invalid token address');

export const schema = {
  tokenAddress: address.describe(
    'Shape mainnet token contract, or the zero address for native ETH'
  ),
};

export const metadata = {
  name: 'inspectShapeBridgeAsset',
  description:
    'Match an address in the Bitpont bridge catalog on Shape mainnet and check native gas eligibility. A missing entry is inconclusive. Does not check routes.',
  annotations: {
    title: 'Inspect Shape Bridge Asset',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    requiresWallet: false,
    category: 'network',
    chainableWith: ['getChainStatus'],
  },
};

const catalog = z.object({
  resource: z.literal('bridge.tokens'),
  state: z.enum(['available', 'partial']),
  data: z.object({
    isPartial: z.boolean(),
    tokens: z.array(
      z.object({
        chainId: z.literal('evm:360'),
        address,
        isNative: z.boolean(),
        isVerified: z.boolean(),
        symbol: z.string().regex(/^[A-Za-z0-9._+-]{1,32}$/),
        decimals: z.number().int().min(0).max(255),
      })
    ),
  }),
});

function reply(data: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function failure(message: string) {
  const error: ToolErrorOutput = { error: true, message, timestamp: new Date().toISOString() };
  return { ...reply(error), isError: true };
}

export default async function inspectShapeBridgeAsset({
  tokenAddress,
}: InferSchema<typeof schema>) {
  if (config.chainId !== shape.id) return failure('Set CHAIN_ID=360 for Shape mainnet.');
  if (!isAddress(tokenAddress)) return failure('Invalid token address.');
  const token = getAddress(tokenAddress);

  try {
    // The catalog request is identical for every token. Match addresses locally.
    const response = await fetch(
      'https://www.bitpont.com/api/v1/read/bridge.tokens?chainId=evm%3A360',
      {
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!response.ok) return failure('Shape bridge catalog unavailable.');
    const { state, data } = catalog.parse(await response.json());
    const partial = state === 'partial' || data.isPartial;
    const matches = data.tokens.filter((asset) => getAddress(asset.address) === token);
    if (!matches.length) return reply({ chainId: shape.id, token, partial, found: false });

    const asset = matches[0];
    const native = token === zeroAddress;
    if (matches.length !== 1 || !asset.isVerified || asset.isNative !== native) {
      return failure('Ambiguous or unverified catalog entry.');
    }

    const client = rpcClient();
    if ((await client.getChainId()) !== shape.id) return failure('Expected a Shape mainnet RPC.');
    const [symbol, decimals] = native
      ? [shape.nativeCurrency.symbol, shape.nativeCurrency.decimals]
      : await Promise.all([
          client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
          client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
        ]);

    if (symbol !== asset.symbol || decimals !== asset.decimals) {
      return failure('Catalog metadata differs from Shape mainnet.');
    }
    return reply({
      chainId: shape.id,
      token,
      found: true,
      partial,
      symbol,
      decimals,
      paysNativeGas: native,
      note: 'Only native ETH pays gas on Shape. A catalog entry does not confirm a live route.',
    });
  } catch {
    return failure('Could not validate the bridge catalog or Shape token metadata.');
  }
}
