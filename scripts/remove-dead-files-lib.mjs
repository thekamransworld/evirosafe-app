// Which files import a given file: the safety check of scripts/remove-dead-files.mjs. Pure: it works on file texts.
import { posix } from 'node:path';

/** Files nothing imports any more (checked again, import by import, before each one is deleted). */
export const DEAD = [
  'src/hooks/useFirestore.ts',          // a generic listener hook, never used; its snapshot listener had no error handler
  'src/services/firestoreService.ts',   // the same, as a service
  'src/hooks/useHseKpis.ts',            // an old score that started at 100; the KPI screens use src/lib/kpi
  'src/services/ptwAiService.ts',       // a mock-fallback AI helper for permits; AI is paused
  'src/services/checklistAIService.ts', // returned a random 85 to 94 "compliance score"
  'src/services/supabaseService.ts',    // a leftover from an earlier backend
];

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
const EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];

/** The paths of the files (other than the target itself) that import `target`. A mention inside a comment counts too: that errs on the safe side. */
export function importersOf(files, target) {
  const out = [];
  for (const f of files) {
    if (f.path === target) continue;
    const dir = posix.dirname(f.path);
    for (const m of f.text.matchAll(SPEC)) {
      const spec = m[1];
      if (!spec.startsWith('.')) continue; // a package, not a file of ours
      const base = posix.normalize(posix.join(dir, spec));
      if (EXTS.some(e => base + e === target)) { out.push(f.path); break; }
    }
  }
  return out;
}
