import { Field, FieldLabel, Input } from "@rakazo/ui-web";
import { useId } from "react";

export function VoiceTranscriptionServerFields({
  endpointLabel,
  keyLabel,
  endpointPlaceholder,
  keyPlaceholder,
  endpoint,
  apiKey,
  onEndpointChange,
  onKeyChange,
}: {
  endpointLabel: string;
  keyLabel: string;
  endpointPlaceholder: string;
  keyPlaceholder?: string;
  endpoint: string;
  apiKey: string;
  onEndpointChange: (value: string) => void;
  onKeyChange: (value: string) => void;
}) {
  const endpointId = useId();
  const keyId = useId();
  return (
    <>
      <Field className="mt-5">
        <FieldLabel htmlFor={endpointId}>{endpointLabel}</FieldLabel>
        <Input
          id={endpointId}
          type="url"
          autoComplete="off"
          spellCheck={false}
          value={endpoint}
          maxLength={2048}
          onChange={(event) => onEndpointChange(event.target.value)}
          placeholder={endpointPlaceholder}
        />
      </Field>
      {endpoint.trim() ? (
        <Field className="mt-5">
          <FieldLabel htmlFor={keyId}>{keyLabel}</FieldLabel>
          <Input
            id={keyId}
            type="password"
            autoComplete="new-password"
            value={apiKey}
            maxLength={4096}
            onChange={(event) => onKeyChange(event.target.value)}
            placeholder={keyPlaceholder}
          />
        </Field>
      ) : null}
    </>
  );
}
