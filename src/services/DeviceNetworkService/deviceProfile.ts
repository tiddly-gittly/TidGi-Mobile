import { getAndroidId, getIosIdForVendorAsync } from 'expo-application';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import type { DeviceRpcHandler } from 'memeloop/device-network';
import { Platform } from 'react-native';

export const profileMethod = {
  method: 'memeloop.devices.profile',
  assertParameters(value: unknown) {
    if (value !== null) throw new Error('Unexpected device profile parameters');
  },
};

export const mobileProfile: DeviceRpcHandler = async ({ remotePeerId, method, presentedGrant }) => {
  if (method !== profileMethod.method || presentedGrant) throw new Error('device_profile_local_pairing_required');
  const id = Platform.OS === 'android' ? getAndroidId() : Platform.OS === 'ios' ? await getIosIdForVendorAsync() : null;
  const fingerprint = id && await digestStringAsync(CryptoDigestAlgorithm.SHA256, `memeloop.device.v1:${Platform.OS}:${remotePeerId}:${id}`);
  return { app: 'TidGi', fingerprint };
};
