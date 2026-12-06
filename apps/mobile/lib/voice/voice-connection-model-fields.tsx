import { useLingui } from "@lingui/react/macro";
import { DEFAULT_COMPATIBLE_STT_MODEL, DEFAULT_COMPATIBLE_TTS_MODEL } from "@rakazo/contracts";
import { Text, TextInput } from "react-native";
import { native } from "../native/native";
import type { createVoiceStyles } from "./voice-settings-styles";

type ModelField = { value: string; onChange: (value: string) => void };

export function VoiceConnectionModelFields({
  styles,
  speech,
  transcription,
  conversation,
}: {
  styles: Pick<ReturnType<typeof createVoiceStyles>, "fieldLabel" | "input">;
  speech: ModelField;
  transcription: ModelField;
  conversation: ModelField;
}) {
  const { t } = useLingui();
  const fields = [
    { ...speech, label: t`Speech model`, placeholder: DEFAULT_COMPATIBLE_TTS_MODEL },
    { ...transcription, label: t`Transcription model`, placeholder: DEFAULT_COMPATIBLE_STT_MODEL },
    { ...conversation, label: t`Call conversation model`, placeholder: t`Optional` },
  ];
  return fields.flatMap(({ label, placeholder, value, onChange }) => [
    <Text key={`${label}-label`} style={styles.fieldLabel}>
      {label}
    </Text>,
    <TextInput
      key={label}
      accessibilityLabel={label}
      autoCapitalize="none"
      autoCorrect={false}
      maxLength={200}
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={native.tertiaryLabel}
      style={styles.input}
    />,
  ]);
}
