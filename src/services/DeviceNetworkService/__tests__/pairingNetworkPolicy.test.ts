import { canAdvertiseMobilePairingInvite, parseMobileDirectPairingAddress, selectMobilePairingMultiaddrs } from '../pairingNetworkPolicy';

describe('mobile pairing transports', () => {
  it.each([
    '/ip4/192.168.1.8/tcp/9000/ws/p2p/peer-a',
    '/ip4/100.64.0.2/tcp/9000/ws/p2p/peer-a',
    '/ip6/fd00::1/tcp/9000/ws/p2p/peer-a',
    '/dns4/tidgi.local/tcp/9000/ws/p2p/peer-a',
    '/dns4/relay.example.com/tcp/443/wss/p2p/peer-a',
    '/ip4/203.0.113.10/tcp/9000/ws/p2p/peer-a',
    '/p2p/relay/p2p-circuit/p2p/peer-a',
  ])('retains a supported transport for an authenticated peer: %s', (address) => {
    expect(selectMobilePairingMultiaddrs([address])).toEqual([address]);
  });

  it('reports when none of the signed addresses can be dialed on Mobile', () => {
    expect(() => selectMobilePairingMultiaddrs(['/ip4/192.168.1.8/tcp/9000/p2p/peer-a']))
      .toThrow('pairing_invite_requires_websocket');
  });
});

describe('direct pairing and advertising', () => {
  it('does not advertise transport placeholders as a usable phone invite', () => {
    expect(canAdvertiseMobilePairingInvite([])).toBe(false);
    expect(canAdvertiseMobilePairingInvite(['/p2p-circuit'])).toBe(false);
    expect(canAdvertiseMobilePairingInvite(['/ip4/0.0.0.0/tcp/9000'])).toBe(false);
    expect(canAdvertiseMobilePairingInvite(['/dns4/relay.example.com/tcp/443/wss/p2p/relay/p2p-circuit/p2p/phone'])).toBe(true);
  });

  it('keeps only supported addresses for the same explicitly selected peer', () => {
    expect(parseMobileDirectPairingAddress('/ip4/192.168.1.8/tcp/9000/p2p/desktop\n/ip4/192.168.1.8/tcp/9001/ws/p2p/desktop')).toEqual({
      peerId: 'desktop',
      multiaddrs: ['/ip4/192.168.1.8/tcp/9001/ws/p2p/desktop'],
    });
  });

  it.each(['', '/ip4/192.168.1.8/tcp/9000/ws', '/ip4/192.168.1.8/tcp/9000/ws/p2p/a /ip4/192.168.1.9/tcp/9000/ws/p2p/b'])(
    'rejects missing or ambiguous direct peer identity: %s',
    value => {
      expect(() => parseMobileDirectPairingAddress(value)).toThrow('pairing_direct_address_invalid');
    },
  );
});
