const mockFiles = new Map<string, string>();
const mockSecure = new Map<string, string>();
let mockPublishFailure = false;
jest.mock('expo-file-system', () => ({
  Paths: { document: 'documents' },
  Directory: class {
    exists = true;
    create() {}
  },
  File: class {
    name: string;
    constructor(_directory: unknown, name: string) {
      this.name = name;
    }
    get exists() {
      return mockFiles.has(this.name);
    }
    text() {
      return Promise.resolve(mockFiles.get(this.name));
    }
    write(value: string) {
      mockFiles.set(this.name, value);
    }
    delete() {
      mockFiles.delete(this.name);
    }
  },
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: (key: string) => Promise.resolve(mockSecure.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    if (mockPublishFailure) return Promise.reject(new Error('publish_failed'));
    mockSecure.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    mockSecure.delete(key);
    return Promise.resolve();
  },
}));
jest.mock('../../SecureIdService', () => {
  let id = 0;
  return { createSecureDurableId: () => 'settings:' + String(++id) };
});
import { aiSettingsMetadataStorage } from '../settingsStorage';
it('publishes complete metadata and preserves the prior file if publishing fails', async () => {
  await expect(aiSettingsMetadataStorage.read()).resolves.toBeNull();
  await aiSettingsMetadataStorage.write('first metadata');
  mockPublishFailure = true;
  await expect(aiSettingsMetadataStorage.write('failed replacement')).rejects.toThrow('publish_failed');
  mockPublishFailure = false;
  await expect(aiSettingsMetadataStorage.read()).resolves.toBe('first metadata');
  expect([...mockFiles.values()]).toEqual(['first metadata']);
  await aiSettingsMetadataStorage.write('second metadata');
  await expect(aiSettingsMetadataStorage.read()).resolves.toBe('second metadata');
  expect([...mockFiles.values()]).toEqual(['second metadata']);
  expect([...mockSecure.values()].every(value => value.length < 100)).toBe(true);
  await aiSettingsMetadataStorage.remove();
  expect(mockFiles.size).toBe(0);
  expect(mockSecure.size).toBe(0);
});
