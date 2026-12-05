import { Text, TextInput } from "react-native";
import { native } from "../native/native";
import type { createVoiceStyles } from "./voice-settings-styles";

export function VoiceTranscriptionServerFields({
  styles,
  endpointLabel,
  keyLabel,
  endpointPlaceholder,
  keyPlaceholder,
  endpoint,
  apiKey,
  onEndpointChange,
  onKeyChange,
}: {
  styles: Pick<ReturnType<typeof createVoiceStyles>, "fieldLabel" | "input">;
  endpointLabel: string;
  keyLabel: string;
  endpointPlaceholder: string;
  keyPlaceholder?: string;
  endpoint: string;
  apiKey: string;
  onEndpointChange: (value: string) => void;
  onKeyChange: (value: string) => void;
}) {
  return (
    <>
      <Text style={styles.fieldLabel}>{endpointLabel}</Text>
      <TextInput
        accessibilityLabel={endpointLabel}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect={false}
        inputMode="url"
        keyboardType="url"
        value={endpoint}
        maxLength={2048}
        onChangeText={onEndpointChange}
        placeholder={endpointPlaceholder}
        placeholderTextColor={native.tertiaryLabel}
        style={styles.input}
        textContentType="URL"
      />
      {endpoint.trim() ? (
        <TextInput
          accessibilityLabel={keyLabel}
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect={false}
          importantForAutofill="no"
          value={apiKey}
          maxLength={4096}
          onChangeText={onKeyChange}
          placeholder={keyPlaceholder}
          placeholderTextColor={native.tertiaryLabel}
          secureTextEntry
          style={styles.input}
          textContentType="none"
        />
      ) : null}
    </>
  );
}
