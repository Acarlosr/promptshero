// OpenRouter-specific request defaults.
// `reasoning` is not part of the OpenAI spec; spreading this into
// chat.completions.create() tells OpenRouter to skip reasoning models'
// thinking phase so streaming responses start immediately.
export const disableReasoning = { reasoning: { enabled: false } };
