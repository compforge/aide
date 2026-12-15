import { z } from "zod";

export const CharacterBudget = z.number().int().min(256).max(16_000);
export const NoteConfigSchema = z.object({
  maxChars: CharacterBudget.optional(),
  summaryMaxChars: CharacterBudget.optional(),
}).strict();
const NotePolicySchema = NoteConfigSchema.transform(({ maxChars = 4000, summaryMaxChars = 1500 }) => ({ maxChars, summaryMaxChars }));
export type NotePolicy = z.infer<typeof NotePolicySchema>;
export const notePolicy = (config?: unknown) => NotePolicySchema.parse(config ?? {});
