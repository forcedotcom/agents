/*
 * Copyright 2026, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/** Personas the CLI knows: Core `ConversationPersonas` in 264. */
export type KnownCltPersona = 'DEFAULT' | 'FRUSTRATED' | 'DISTRACTED_DAD' | 'ACCENT';

/** Catalog row describing a single persona. Same shape as `CltScorerEntry`. */
export type CltPersonaEntry = {
  /** Other names a spec can use for this persona, such as the UI's name. Accepted without a warning. */
  aliases?: readonly string[];
  /** Label shown in the Testing Center wizard. */
  uiLabel: string;
};

/**
 * Personas for conversation-level tests (CLT), keyed by the API name the CLI sends, as `CltScorerCatalog`
 * is. A spec uses the API name, so a persona copied from a Connect API payload works as is. `aliases`
 * lists other names a spec can use, such as the UI's `DISTRACTED` for `DISTRACTED_DAD`. Names and aliases
 * are matched case-insensitively.
 */
export const CltPersonaCatalog: Readonly<Record<KnownCltPersona, CltPersonaEntry>> = {
  DEFAULT: { uiLabel: 'Default' },
  FRUSTRATED: { uiLabel: 'Frustrated' },
  DISTRACTED_DAD: { aliases: ['DISTRACTED'], uiLabel: 'Distracted' },
  ACCENT: { uiLabel: 'Accent' },
} as const;

/**
 * The API name for a persona written in a spec: the API name (`DISTRACTED_DAD`) or one of its aliases
 * (`DISTRACTED`, the UI's name), in any case. Returns undefined for a persona the CLI doesn't know.
 */
export const cltPersonaApiName = (persona: string): KnownCltPersona | undefined => {
  const normalized = persona.trim().toUpperCase();
  return (Object.keys(CltPersonaCatalog) as KnownCltPersona[]).find(
    (key) => key === normalized || CltPersonaCatalog[key].aliases?.includes(normalized)
  );
};
