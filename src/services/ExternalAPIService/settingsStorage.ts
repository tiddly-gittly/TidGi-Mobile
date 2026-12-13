import { Directory, File, Paths } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import { createSecureDurableId } from '../SecureIdService';

const directory = new Directory(Paths.document, 'memeloop');
const POINTER_KEY = 'memeloop_ai_settings_v3_file';
async function currentFile(): Promise<File | undefined> {
  const name = await SecureStore.getItemAsync(POINTER_KEY);
  if (name === null) return undefined;
  if (!/^ai-settings-[a-zA-Z0-9_-]+\.json$/.test(name)) throw new Error('external_api_config_incomplete');
  return new File(directory, name);
}
/** Only configuration metadata and opaque SecureStore references belong in these private files. */
export const aiSettingsMetadataStorage = {
  async read(): Promise<string | null> {
    const file = await currentFile();
    if (!file) return null;
    if (!file.exists) throw new Error('external_api_config_incomplete');
    return file.text();
  },
  async write(value: string): Promise<void> {
    const previous = await currentFile();
    if (!directory.exists) directory.create({ intermediates: true });
    const name = 'ai-settings-' + createSecureDurableId('settings').replace(/[^a-zA-Z0-9_-]/g, '-') + '.json';
    const next = new File(directory, name);
    try {
      next.write(value);
      // Publish only after the complete file exists; interrupted writes cannot replace the previous configuration.
      await SecureStore.setItemAsync(POINTER_KEY, name);
    } catch (error) {
      try {
        if (next.exists) next.delete();
      } catch { /* Preserve the original failure. */ }
      throw error;
    }
    try {
      if (previous?.exists) previous.delete();
    } catch { /* Old metadata contains no credentials. */ }
  },
  async remove(): Promise<void> {
    const file = await currentFile();
    await SecureStore.deleteItemAsync(POINTER_KEY);
    if (file?.exists) file.delete();
  },
};
