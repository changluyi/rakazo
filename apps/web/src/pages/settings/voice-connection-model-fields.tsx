import { useLingui } from "@lingui/react/macro";
import { DEFAULT_COMPATIBLE_STT_MODEL, DEFAULT_COMPATIBLE_TTS_MODEL } from "@rakazo/contracts";
import { Field, FieldLabel, Input } from "@rakazo/ui-web";
import { useId } from "react";

type ModelField = { value: string; onChange: (value: string) => void };

export function VoiceConnectionModelFields({
  speech,
  transcription,
  conversation,
}: {
  speech: ModelField;
  transcription: ModelField;
  conversation: ModelField;
}) {
  const { t } = useLingui();
  const id = useId();
  const fields = [
    { ...speech, label: t`Speech model`, placeholder: DEFAULT_COMPATIBLE_TTS_MODEL },
    { ...transcription, label: t`Transcription model`, placeholder: DEFAULT_COMPATIBLE_STT_MODEL },
    { ...conversation, label: t`Call conversation model`, placeholder: t`Optional` },
  ];
  return fields.map(({ label, placeholder, value, onChange }, index) => (
    <Field key={label} className="mt-5">
      <FieldLabel htmlFor={`${id}-${index}`}>{label}</FieldLabel>
      <Input
        id={`${id}-${index}`}
        autoComplete="off"
        spellCheck={false}
        maxLength={200}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
    </Field>
  ));
}
