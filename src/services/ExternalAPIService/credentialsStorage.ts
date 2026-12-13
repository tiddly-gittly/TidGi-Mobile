import * as SecureStore from 'expo-secure-store';
import { createSecureDurableId } from '../SecureIdService';

function splitCredential(value: string): string[] {
  const chunks: string[] = [];
  const encoder = new TextEncoder();
  let chunk = '';
  let bytes = 0;
  for (const character of value) {
    const size = encoder.encode(character).byteLength;
    if (bytes + size > 1800) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += character;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}
export async function readCredential(keys: string[]): Promise<string> {
  const chunks = await Promise.all(keys.map(key => SecureStore.getItemAsync(key)));
  if (chunks.some(chunk => chunk === null)) throw new Error('external_api_config_incomplete');
  return chunks.join('');
}
export async function deleteCredential(keys: string[]): Promise<void> {
  for (const key of keys) await SecureStore.deleteItemAsync(key);
}
export async function writeCredential(value: string): Promise<string[]> {
  const keys: string[] = [];
  const reference = createSecureDurableId('credential').replace(/[^a-zA-Z0-9_-]/g, '-');
  try {
    for (const [index, chunk] of splitCredential(value).entries()) {
      const key = 'memeloop_ai_credential_' + reference + '_' + String(index);
      keys.push(key);
      await SecureStore.setItemAsync(key, chunk);
    }
    return keys;
  } catch (error) {
    await deleteCredential(keys).catch(() => undefined);
    throw error;
  }
}
