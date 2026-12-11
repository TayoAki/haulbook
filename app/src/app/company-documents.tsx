// Phones: Documents as a stack screen (the office tab bar on phones has no room for it; hidden tabs can't be opened there).
import { Stack } from 'expo-router';
import Documents from './(office)/documents';

export default function CompanyDocuments() {
  return (
    <>
      <Stack.Screen options={{ title: 'Documents' }} />
      <Documents />
    </>
  );
}
