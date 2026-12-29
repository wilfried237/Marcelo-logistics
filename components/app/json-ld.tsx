/**
 * Structured data (schema.org JSON-LD). It is data, not a script, so the CSP does not
 * apply to it and it needs no nonce. Escapes "<" so content can never close the script element.
 * Structured data does not make a page indexable: robots.ts still blocks
 * crawlers until the launch build (R-03).
 */
export function JsonLd({ data }: { data: Record<string, unknown> }) {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }} />;
}
