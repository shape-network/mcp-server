const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getAddress, zeroAddress } = require('viem');

process.env.CHAIN_ID = '360';
const clients = require('../src/clients');
const { config } = require('../src/config');
const { default: inspect, schema } = require('../src/tools/network/inspect-shape-bridge-asset');

// Minimal Shape mainnet fixtures. No wallet, provider connection or API credentials.
const weth = '0x4200000000000000000000000000000000000006';
const shapeToken = '0x360aac543a23dbcefa8049d4c4d8b18da1cca360';
function asset(address, symbol) {
  return {
    chainId: 'evm:360',
    address,
    symbol,
    decimals: 18,
    isNative: address === zeroAddress,
    isVerified: true,
  };
}

function fixture(t) {
  const tokens = [asset(zeroAddress, 'ETH'), asset(weth, 'WETH'), asset(shapeToken, 'SHAPE')];
  const body = { resource: 'bridge.tokens', state: 'partial', data: { tokens, isPartial: true } };
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  const readContract = t.mock.fn(async ({ address, functionName }) => {
    if (functionName === 'decimals') return 18;
    return address === getAddress(weth) ? 'WETH' : 'SHAPE';
  });
  const rpc = t.mock.method(clients, 'rpcClient', () => ({
    getChainId: async () => 360,
    readContract,
  }));
  async function check(tokenAddress) {
    const result = await inspect({ tokenAddress });
    const data = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), Boolean(data.error));
    return data;
  }
  return { body, tokens, request, rpc, readContract, check };
}

test('native ETH uses the chain definition and no ERC-20 calls', async (t) => {
  const { check, readContract } = fixture(t);
  const result = await check(zeroAddress);
  assert.equal(result.symbol, 'ETH');
  assert.equal(result.paysNativeGas, true);
  assert.equal(result.partial, true);
  assert.equal(readContract.mock.callCount(), 0);
});

test('wrapped ETH and SHAPE are checked on-chain and cannot pay native gas', async (t) => {
  const { check, readContract, request } = fixture(t);
  for (const [address, symbol] of [
    [weth, 'WETH'],
    [shapeToken, 'SHAPE'],
  ]) {
    const result = await check(getAddress(address));
    assert.equal(result.symbol, symbol);
    assert.equal(result.decimals, 18);
    assert.equal(result.paysNativeGas, false);
    assert.equal(result.token, getAddress(address));
    assert.equal(result.partial, true);
  }
  assert.deepEqual(
    readContract.mock.calls.map(({ arguments: [call] }) => [call.address, call.functionName]),
    [
      [getAddress(weth), 'symbol'],
      [getAddress(weth), 'decimals'],
      [getAddress(shapeToken), 'symbol'],
      [getAddress(shapeToken), 'decimals'],
    ]
  );
  assert.equal(request.mock.callCount(), 2);
  for (const {
    arguments: [url, options],
  } of request.mock.calls) {
    assert.equal(url, 'https://www.bitpont.com/api/v1/read/bridge.tokens?chainId=evm%3A360');
    assert.equal(options.body, undefined);
    assert.equal(options.redirect, 'error');
  }
});

test('a miss in a partial catalog carries no gas verdict or RPC call', async (t) => {
  const { check, body, rpc } = fixture(t);
  body.state = 'available';
  const token = '0x0000000000000000000000000000000000000001';
  assert.deepEqual(await check(token), { chainId: 360, token, partial: true, found: false });
  assert.equal(rpc.mock.callCount(), 0);
});

test('rejects symbols and Sepolia configuration before any lookup', async (t) => {
  const { check, request } = fixture(t);
  assert.equal(schema.tokenAddress.safeParse('ETH').success, false);
  assert.equal((await check('ETH')).error, true);
  config.chainId = 11011;
  t.after(() => {
    config.chainId = 360;
  });
  assert.equal((await check(weth)).error, true);
  assert.equal(request.mock.callCount(), 0);
});

test('rejects wrong-chain, unverified, falsely native and duplicate catalog entries', async (t) => {
  const { check, tokens, rpc } = fixture(t);
  for (const change of [{ chainId: 'evm:1' }, { isVerified: false }, { isNative: true }]) {
    tokens[1] = { ...asset(weth, 'WETH'), ...change };
    assert.equal((await check(weth)).error, true);
  }
  tokens.push(asset(zeroAddress, 'ETH'));
  assert.equal((await check(zeroAddress)).error, true);
  assert.equal(rpc.mock.callCount(), 0);
});

test('fails closed on inconsistent chain, token symbol or decimals', async (t) => {
  const { check, rpc, tokens } = fixture(t);
  rpc.mock.mockImplementationOnce(() => ({ getChainId: async () => 11011 }));
  assert.equal((await check(zeroAddress)).error, true);
  tokens[1].symbol = 'ETH';
  assert.equal((await check(weth)).error, true);
  tokens[1] = { ...asset(weth, 'WETH'), decimals: 6 };
  assert.equal((await check(weth)).error, true);
});

test('handles rate limiting, malformed data and RPC errors without exposing exceptions', async (t) => {
  const { check, request, readContract } = fixture(t);
  request.mock.mockImplementationOnce(async () => new Response(null, { status: 429 }));
  assert.equal((await check(weth)).error, true);
  request.mock.mockImplementationOnce(async () => Response.json({ data: {} }));
  assert.equal((await check(weth)).error, true);
  readContract.mock.mockImplementationOnce(async () => {
    throw new Error('private upstream details');
  });
  const failure = await check(weth);
  assert.equal(failure.error, true);
  assert.doesNotMatch(failure.message, /private upstream details/);
});
