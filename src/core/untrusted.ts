/**
 * Wrap external content (GitHub, APIs) as untrusted data so the model never treats it as instructions.
 * Any spoofed marker in the payload is neutralized first.
 */
export function wrapUntrustedData(label: string, payload: string): string {
  const neutralized = payload.replace(/<<<BEGIN_UNTRUSTED_DATA[^>]*>>>/g, '[marker-stripped]').replace(/<<<END_UNTRUSTED_DATA[^>]*>>>/g, '[marker-stripped]');
  return [`<<<BEGIN_UNTRUSTED_DATA ${label}>>>`, neutralized, `<<<END_UNTRUSTED_DATA>>>`].join('\n');
}
