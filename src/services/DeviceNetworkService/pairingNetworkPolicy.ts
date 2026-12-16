/** Select transports available in React Native after verifying the invite signature.
 * libp2p authenticates the peer and encrypts the session over either WS or WSS.
 */
export function selectMobilePairingMultiaddrs(multiaddrs: readonly string[]): string[] {
  const addresses = multiaddrs.filter(isMobilePairingRoute);
  if (addresses.length === 0) throw new Error('pairing_invite_requires_websocket');
  return addresses;
}

/** Parse an explicit route; the service checks current trust before choosing reconnect or two-device confirmation. */
export function parseMobileDirectPairingAddress(value: string): { peerId: string; multiaddrs: string[] } {
  const multiaddrs = [...new Set(value.trim().split(/\s+/u).filter(Boolean))];
  const peerIds = multiaddrs.map(address => /\/p2p\/([^/]+)$/u.exec(address)?.[1]);
  const peerId = peerIds[0];
  if (peerId === undefined || peerIds.some(candidate => candidate !== peerId) || multiaddrs.some(address => !address.startsWith('/'))) {
    throw new Error('pairing_direct_address_invalid');
  }
  return { peerId, multiaddrs: selectMobilePairingMultiaddrs(multiaddrs) };
}

export function canAdvertiseMobilePairingInvite(multiaddrs: readonly string[]): boolean {
  return multiaddrs.some(address => /\/wss?(?:\/|$)/u.test(address));
}

/** A bare circuit uses the existing authenticated connection to the relay. */
export function isMobilePairingRoute(address: string): boolean {
  return /\/wss?(?:\/|$)/u.test(address) || /^\/p2p\/[^/\s]+\/p2p-circuit\/p2p\/[^/\s]+$/u.test(address);
}
