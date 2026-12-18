import {
  type Device,
  modelSettingsOffer,
  selectedSettings,
  type SettingsOffer,
  settingsOfferMethod,
  settingsPreviewRows,
  sharedWorkflowId,
  workflowSettingsOffer,
} from 'memeloop/mobile';
import React, { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, StyleSheet } from 'react-native';
import { Button, Checkbox, Dialog, IconButton, Menu, Portal, Text } from 'react-native-paper';
import { deviceNetworkService as network } from '../../../services/DeviceNetworkService';
import { loadAISettings, setDefaultAIModel } from '../../../services/ExternalAPIService/config';
import { useConfigStore } from '../../../store/config';

const styles = StyleSheet.create({ preview: { maxHeight: '65%' } });

async function sendPreview(kind: SettingsOffer['kind']) {
  const config = useConfigStore.getState();
  if (kind === 'workflow') return workflowSettingsOffer(config.workflowSettings[sharedWorkflowId]);
  return modelSettingsOffer({ default: (await loadAISettings()).defaultModel, free: config.smallModel }, (await network.getLocalIdentity()).peerId);
}

async function applyOffer(offer: SettingsOffer) {
  const config = useConfigStore.getState();
  if (offer.kind === 'models') {
    const model = offer.choices.default;
    if (model) await setDefaultAIModel(model.providerId, model.modelId, model.ownerPeerId, model.parameters);
    if (offer.choices.free) config.set({ smallModel: offer.choices.free });
  } else {
    const settings = config.workflowSettings;
    config.set({ workflowSettings: { ...settings, [sharedWorkflowId]: { ...settings[sharedWorkflowId], ...offer.choices } } });
  }
}

interface Props {
  device: Device;
  disabled: boolean;
  sharing: boolean;
  run: (key: string, action: () => Promise<void>) => Promise<void>;
}

export function DeviceSettingsTransfer({ device, disabled, sharing, run }: Props) {
  const { t } = useTranslation();
  const { peerId } = device;
  const inbox = network.settingsInbox;
  const pending = useSyncExternalStore(inbox.subscribe, inbox.snapshot).find(item => item.peerId === peerId)?.offer;
  const [menu, setMenu] = useState(false);
  const [preview, setPreview] = useState<{ offer: SettingsOffer; receiving: boolean; current?: SettingsOffer }>();
  const [selected, setSelected] = useState<string[]>([]);
  const open = async (offer: SettingsOffer, receiving: boolean) => {
    setMenu(false);
    const current: SettingsOffer | undefined = !receiving ? undefined : offer.kind === 'models'
      ? { kind: 'models', choices: { default: (await loadAISettings()).defaultModel, free: useConfigStore.getState().smallModel } }
      : await sendPreview('workflow');
    setSelected(Object.keys(offer.choices));
    setPreview({ offer, receiving, current });
  };
  const close = () => {
    setPreview(undefined);
  };
  const submit = async () => {
    if (!preview) return;
    const offer = selectedSettings(preview.offer, selected);
    if (preview.receiving) {
      await applyOffer(offer);
      inbox.replace(peerId, offer.kind);
    } else await network.sendRpc(peerId, settingsOfferMethod.method, offer);
    close();
  };
  const needsSharing = !preview?.receiving && preview?.offer.kind === 'models' && !sharing;
  const rows = preview &&
    settingsPreviewRows(
      preview.offer,
      preview.current,
      id => t(`Workflow.${id === 'free' ? 'SmallModel' : id === 'current' ? 'CurrentModel' : id[0].toUpperCase() + id.slice(1)}`),
    );
  return (
    <>
      <Menu
        visible={menu}
        onDismiss={() => {
          setMenu(false);
        }}
        anchor={
          <IconButton
            icon={pending ? 'inbox-arrow-down' : 'chevron-down'}
            accessibilityLabel={t('DeviceNetwork.MoreSync')}
            disabled={disabled}
            onPress={() => {
              setMenu(true);
            }}
          />
        }
      >
        {pending && <Menu.Item title={t('DeviceNetwork.Review')} onPress={() => void run('preview', () => open(pending, true))} />}
        {(['models', 'workflow'] as const).map(kind => (
          <Menu.Item
            key={kind}
            title={t(kind === 'models' ? 'DeviceNetwork.SyncModels' : 'DeviceNetwork.SyncWorkflow')}
            onPress={() => void run('preview', async () => open(await sendPreview(kind), false))}
          />
        ))}
      </Menu>
      {preview && (!preview.receiving || preview.offer === pending) && (
        <Portal>
          <Dialog visible onDismiss={close}>
            <Dialog.Title>{device.displayName} · {t(preview.offer.kind === 'models' ? 'DeviceNetwork.SyncModels' : 'DeviceNetwork.SyncWorkflow')}</Dialog.Title>
            <Dialog.ScrollArea style={styles.preview}>
              <ScrollView>
                {rows?.map(({ key, text }) => (
                  <Checkbox.Item
                    key={key}
                    label={`${t(`DeviceNetwork.Fields.${key}`)}\n${text}`}
                    status={selected.includes(key) ? 'checked' : 'unchecked'}
                    onPress={() => {
                      setSelected(
                        selected.includes(key)
                          ? selected.filter(k => k !== key)
                          : [...selected, key],
                      );
                    }}
                  />
                ))}
                {!Object.keys(preview.offer.choices).length && <Text>{t('DeviceNetwork.EmptyOffer')}</Text>}
                {needsSharing && <Text>{t('DeviceNetwork.EnableSharing')}</Text>}
              </ScrollView>
            </Dialog.ScrollArea>
            <Dialog.Actions>
              {preview.receiving && (
                <Button
                  onPress={() => {
                    inbox.replace(peerId, preview.offer.kind);
                    close();
                  }}
                >
                  {t('DeviceNetwork.Dismiss')}
                </Button>
              )}
              <Button onPress={close}>{t('DeviceNetwork.CancelTransfer')}</Button>
              <Button disabled={disabled || !selected.length || needsSharing} onPress={() => void run(preview.receiving ? 'applySettings' : 'sendSettings', submit)}>
                {t(preview.receiving ? 'DeviceNetwork.ApplySettings' : 'DeviceNetwork.SendSettings')}
              </Button>
            </Dialog.Actions>
          </Dialog>
        </Portal>
      )}
    </>
  );
}
