import { DomainRubricPackSchema, type DomainRubricPack } from "../schemas/rubric.js";
import type { DomainProfile } from "../schemas/review.js";

import academicMlRaw from "./academic-ml.json" with { type: "json" };
import academicTheoryRaw from "./academic-theory.json" with { type: "json" };
import academicEmpiricalRaw from "./academic-empirical.json" with { type: "json" };
import corporateLegalRaw from "./corporate-legal.json" with { type: "json" };
import corporateFinanceRaw from "./corporate-finance.json" with { type: "json" };
import corporateRfcRaw from "./corporate-rfc.json" with { type: "json" };
import corporateDeckRaw from "./corporate-deck.json" with { type: "json" };

function parseBuiltIn(raw: unknown): DomainRubricPack {
  return DomainRubricPackSchema.parse(raw);
}

export const BUILT_IN_RUBRICS: readonly DomainRubricPack[] = Object.freeze([
  parseBuiltIn(academicMlRaw),
  parseBuiltIn(academicTheoryRaw),
  parseBuiltIn(academicEmpiricalRaw),
  parseBuiltIn(corporateLegalRaw),
  parseBuiltIn(corporateFinanceRaw),
  parseBuiltIn(corporateRfcRaw),
  parseBuiltIn(corporateDeckRaw),
]);

const RUBRIC_MAP = new Map<string, DomainRubricPack>(
  BUILT_IN_RUBRICS.map((pack) => [pack.id, pack]),
);

export function getRubricPack(
  id: DomainProfile | string,
  customPacks?: readonly DomainRubricPack[],
): DomainRubricPack | undefined {
  const customMatch = customPacks?.find((pack) => pack.id === id);
  if (customMatch) {
    return customMatch;
  }
  return RUBRIC_MAP.get(id);
}

export function loadCustomRubric(json: string | unknown): DomainRubricPack {
  const raw = typeof json === "string" ? (JSON.parse(json) as unknown) : json;
  return DomainRubricPackSchema.parse(raw);
}
