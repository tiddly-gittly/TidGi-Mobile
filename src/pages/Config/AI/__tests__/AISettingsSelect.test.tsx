import React from 'react';
import { AISettingsSelect } from '../AISettingsSelect';
jest.mock('react-native', () => ({ View: 'View', FlatList: 'FlatList', StyleSheet: { create: (value: unknown) => value } }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('react-native-paper', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const component = (name: string) => (props: object) => React.createElement(name, props);
  return {
    Button: component('Button'),
    Text: component('Text'),
    Searchbar: component('Searchbar'),
    Portal: component('Portal'),
    Dialog: Object.assign(component('Dialog'), { Title: component('Title'), Content: component('Content'), ScrollArea: component('ScrollArea'), Actions: component('Actions') }),
    List: { Item: component('Item') },
  };
});
interface Node {
  props: { data: { value: string; label: string }[]; onChangeText: (value: string) => void; onPress: () => void };
  findByType: (type: string) => Node;
  findAllByType: (type: string) => Node[];
}
interface View {
  root: Node;
  unmount: () => void;
}
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { create, act } = jest.requireActual<{ create: (element: React.ReactElement) => View; act: (work: () => Promise<void>) => Promise<void> }>(
  require.resolve('react-test-renderer', { paths: [require.resolve('jest-expo/package.json')] }),
);
it('searches the complete catalog beyond the old chip limits', async () => {
  let view: View;
  const options = Array.from({ length: 150 }, (_, index) => ({ value: String(index), label: `Provider ${index}`, description: `https://provider-${index}.test` }));
  await act(async () => {
    await Promise.resolve();
    view = create(<AISettingsSelect label='Providers' options={options} onChange={() => undefined} />);
  });
  expect(view!.root.findByType('FlatList').props.data).toHaveLength(150);
  await act(async () => {
    await Promise.resolve();
    view.root.findByType('Searchbar').props.onChangeText('provider-149.test');
  });
  expect(view!.root.findByType('FlatList').props.data).toEqual([options[149]]);
  await act(async () => {
    await Promise.resolve();
    view.unmount();
  });
});
