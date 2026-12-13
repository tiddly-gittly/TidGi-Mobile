import { useNavigation } from '@react-navigation/native';
import { StackScreenProps } from '@react-navigation/stack';
import { useTranslation } from 'react-i18next';
import { Button, Text } from 'react-native-paper';
import { styled } from 'styled-components/native';
import { RootStackParameterList } from '../App';

const MainFeatureButton = styled(Button)`
  margin: 10px;
`;
/** Can't reach the label from button's style-component. Need to defined using `labelStyle`. Can't set padding on button, otherwise padding can't trigger click. */
const ButtonLabelPadding = 15;
const ButtonMinHeight = 56;

export function ImporterButton() {
  const { t } = useTranslation();
  const navigation = useNavigation<StackScreenProps<RootStackParameterList, 'MainMenu'>['navigation']>();

  return (
    <MainFeatureButton
      testID='import-wiki-button'
      contentStyle={{ minHeight: ButtonMinHeight }}
      mode='outlined'
      onPress={() => {
        navigation.navigate('Importer', {});
      }}
      labelStyle={{ padding: ButtonLabelPadding }}
    >
      <Text>{t('WorkspaceDirectory.ImportFromComputer')}</Text>
    </MainFeatureButton>
  );
}

export function CreateWorkspaceButton() {
  const { t } = useTranslation();
  const navigation = useNavigation<StackScreenProps<RootStackParameterList, 'MainMenu'>['navigation']>();

  return (
    <MainFeatureButton
      testID='create-workspace-button'
      contentStyle={{ minHeight: ButtonMinHeight }}
      mode='outlined'
      onPress={() => {
        navigation.navigate('CreateWorkspace');
      }}
      labelStyle={{ padding: ButtonLabelPadding }}
    >
      <Text>{t('AddWorkspace.AddWorkspace')}</Text>
    </MainFeatureButton>
  );
}

export function AgentChatButton() {
  const { t } = useTranslation();
  const navigation = useNavigation<StackScreenProps<RootStackParameterList, 'MainMenu'>['navigation']>();

  return (
    <MainFeatureButton
      testID='agent-chat-button'
      icon='robot-outline'
      contentStyle={{ minHeight: ButtonMinHeight }}
      mode='outlined'
      onPress={() => {
        navigation.navigate('AgentChat', { conversationId: undefined, entryKey: String(Date.now()) });
      }}
      labelStyle={{ padding: ButtonLabelPadding }}
    >
      <Text>{t('AgentChat.Title')}</Text>
    </MainFeatureButton>
  );
}
