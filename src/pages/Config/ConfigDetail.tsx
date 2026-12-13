import type { StackScreenProps } from '@react-navigation/stack';
import React from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import type { RootStackParameterList } from '../../App';
import { AIModelSettings } from './AI/AIModelSettings';
import { AIProviderSettings } from './AI/AIProviderSettings';
import { WorkflowSettings } from './AI/WorkflowSettings';
import { DeviceNetworkSettings } from './DeviceNetwork/DeviceNetworkSettings';
import { ConfigFocusContext } from './focus';

const pages = { 'device-network': DeviceNetworkSettings, 'external-api': AIProviderSettings, models: AIModelSettings, workflows: WorkflowSettings };

export function ConfigDetail({ route }: StackScreenProps<RootStackParameterList, 'ConfigDetail'>) {
  const { page, focusField, providerId, modelId } = route.params;
  const Page = pages[page];
  return (
    <ConfigFocusContext.Provider value={{ item: page, field: focusField, providerId, modelId }}>
      <ScrollView key={page} testID={`config-detail-${page}`} keyboardShouldPersistTaps='handled' contentContainerStyle={styles.content}>
        <Page />
      </ScrollView>
    </ConfigFocusContext.Provider>
  );
}

const styles = StyleSheet.create({ content: { padding: 16, paddingBottom: 32 } });
