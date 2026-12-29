import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import en from "@/messages/en.json";
import fr from "@/messages/fr.json";
import { clientNamespaces, pickMessages, type ClientMessageArea } from "@/lib/i18n/client-messages";

// Static scan: every route entry (page, layout, error, loading, not-found) is
// followed through its imports; modules at or below a "use client" boundary
// run in the browser and can only read the messages their provider passes.
const ROOT = resolve(".");
const EXTENSIONS = [".tsx", ".ts", ".mjs", ".js"];
const ENTRY = /^(page|layout|error|loading|not-found|template)\.tsx$/;

const posix = (p: string) => relative(ROOT, p).split("\\").join("/");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

function resolveImport(from: string, spec: string): string | undefined {
  let base: string;
  if (spec.startsWith("@/")) base = join(ROOT, spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else return undefined; // package import
  for (const candidate of [base, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => join(base, "index" + e))]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

const sources = new Map<string, string>();
const read = (file: string) => {
  if (!sources.has(file)) sources.set(file, readFileSync(file, "utf8"));
  return sources.get(file)!;
};
const directive = (file: string, name: string) => new RegExp(`^\\s*(?:\\/\\/[^\\n]*\\n\\s*)*["']${name}["']`).test(read(file));
const isClient = (file: string) => directive(file, "use client");
const isServerActions = (file: string) => directive(file, "use server");

function imports(file: string): string[] {
  const code = read(file).replace(/^\s*import\s+type\s[^;]+;/gm, "");
  const specs = [...code.matchAll(/(?:from\s+|import\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm)].map((m) => m[1]);
  return specs.map((s) => resolveImport(file, s)).filter((f): f is string => Boolean(f) && /\.(tsx?|mjs|js)$/.test(f!));
}

const topLevel = new Set(Object.keys(en));

/** Message paths a module reads with next-intl hooks ("<dynamic>"/"<all>" when not statically known). */
function usedNamespaces(file: string): string[] {
  const code = read(file);
  const used: string[] = [];
  for (const m of code.matchAll(/\buse(?:Translations|Extracted)\(\s*([^)]*?)\s*\)/g)) {
    const arg = m[1];
    if (arg === "") {
      // Root translator: keys are full paths such as t("nav.quote"). Dotted keys
      // starting with a real namespace are attributed; the leaf is dropped.
      for (const k of code.matchAll(/\bt\(\s*["']([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)["']/g)) {
        const key = k[1];
        if (topLevel.has(key.split(".")[0])) used.push(key.split(".").slice(0, -1).join("."));
      }
    } else {
      const literal = /^["']([^"']+)["']$/.exec(arg);
      used.push(literal ? literal[1] : "<dynamic>");
    }
  }
  if (/\buseMessages\(/.test(code)) used.push("<all>");
  return used;
}

function areaOf(entry: string): ClientMessageArea {
  const p = posix(entry);
  if (p.startsWith("app/[locale]/(live)/(auth)/")) return "auth";
  if (p.startsWith("app/[locale]/(live)/portal/")) return "portal";
  if (p.startsWith("app/[locale]/(live)/admin/")) return "admin";
  if (p === "app/[locale]/(live)/(site)/quote/page.tsx") return "quote";
  if (p === "app/[locale]/(live)/(site)/quote/view/[token]/page.tsx") return "quoteView";
  return "public";
}

/** Client modules (and what they import) reachable from a route entry. */
function clientModules(entry: string): Set<string> {
  const found = new Set<string>();
  const seen = new Set<string>();
  const visit = (file: string, inClient: boolean) => {
    const key = `${file}|${inClient}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (isServerActions(file)) return; // server actions render nothing in the browser
    const client = inClient || isClient(file);
    if (client) found.add(file);
    for (const dep of imports(file)) visit(dep, client);
  };
  visit(entry, false);
  return found;
}

// Imported but never rendered in that area. document-list.tsx imports admin-forms
// for RestoreDocumentForm, which it renders only for audience "staff" (the portal
// passes "customer"); the portal still passes "documents.deletion" as a safety net.
const NOT_RENDERED = new Set(["portal|components/admin/admin-forms.tsx"]);

const covers = (provided: string[], used: string) => provided.some((p) => used === p || used.startsWith(`${p}.`));

const entries = walk(join(ROOT, "app", "[locale]")).filter((f) => ENTRY.test(f.split(/[\\/]/).pop()!));

describe("client messages", () => {
  it("finds the route entries and client components", () => {
    expect(entries.length).toBeGreaterThan(20);
    const all = new Set(entries.flatMap((e) => [...clientModules(e)]).map(posix));
    expect(all).toContain("components/layout/site-header.tsx");
    expect(all).toContain("components/quote/quote-wizard.tsx");
    // Imported by a client component without its own "use client" directive.
    expect(all).toContain("components/pricing/price-table.tsx");
  });

  it("recognises namespaced, nested and root-level translator calls", () => {
    expect(usedNamespaces(join(ROOT, "components/quote/quote-wizard.tsx"))).toContain("home.services");
    expect(usedNamespaces(join(ROOT, "components/layout/site-header.tsx"))).toContain("nav");
  });

  it("passes every namespace a client component uses to the provider above it", () => {
    const missing: string[] = [];
    for (const entry of entries) {
      const area = areaOf(entry);
      const provided = clientNamespaces(area);
      for (const mod of clientModules(entry)) {
        if (NOT_RENDERED.has(`${area}|${posix(mod)}`)) continue;
        for (const ns of usedNamespaces(mod)) {
          if (!covers(provided, ns)) missing.push(`${posix(entry)} (${area}) -> ${posix(mod)} uses "${ns}"`);
        }
      }
    }
    expect([...new Set(missing)]).toEqual([]);
  });

  it("only lists message paths that exist in both locales", () => {
    const areas: ClientMessageArea[] = ["public", "auth", "portal", "admin", "quote", "quoteView"];
    for (const area of areas) {
      for (const path of clientNamespaces(area)) {
        for (const catalogue of [en, fr] as Record<string, unknown>[]) {
          expect(Object.keys(pickMessages(catalogue, [path])), `${area}: ${path}`).toHaveLength(1);
        }
      }
    }
  });

  it("keeps the public payload small", () => {
    const size = JSON.stringify(pickMessages(en as Record<string, unknown>, clientNamespaces("public"))).length;
    expect(size).toBeLessThan(JSON.stringify(en).length / 10);
  });
});

describe("pickMessages", () => {
  const catalogue = { a: { x: "1", y: { z: "2" } }, b: "3", c: { d: "4" } };

  it("copies whole namespaces and dotted sub-objects only", () => {
    expect(pickMessages(catalogue, ["b", "a.y"])).toEqual({ b: "3", a: { y: { z: "2" } } });
  });

  it("ignores unknown paths", () => {
    expect(pickMessages(catalogue, ["nope", "a.nope"])).toEqual({});
  });

  it("never mutates the catalogue when paths overlap", () => {
    const before = JSON.stringify(catalogue);
    expect(pickMessages(catalogue, ["c", "c.d", "a.x", "a"])).toEqual({ c: { d: "4" }, a: catalogue.a });
    expect(JSON.stringify(catalogue)).toBe(before);
  });
});
