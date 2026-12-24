import { z } from "zod";
import { DomainProfileOrCustomSchema, SeveritySchema } from "./review.js";

export const RubricCriterionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  defaultSeverity: SeveritySchema,
  weight: z.number().positive(),
  promptHints: z.array(z.string().min(1)),
});
export type RubricCriterion = z.infer<typeof RubricCriterionSchema>;

export const DomainRubricPackSchema = z.object({
  id: DomainProfileOrCustomSchema,
  family: z.enum(["academic", "corporate"]),
  name: z.string().min(1),
  description: z.string().min(1),
  personaSystemPrompt: z.string().min(1),
  defaultScoutKind: z.enum(["academic", "corporate"]),
  checklistModeSupported: z.boolean(),
  criteria: z.array(RubricCriterionSchema).min(1),
});
export type DomainRubricPack = z.infer<typeof DomainRubricPackSchema>;
