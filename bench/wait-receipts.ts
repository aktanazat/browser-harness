export type WaitAction = "type" | "select_changed" | "select_unchanged";
export type WaitSample = { ms: number; rejected: boolean; ok: boolean; kept?: boolean; states?: number; error?: string };

export function scoreWaitReceipts(action: WaitAction, rows: WaitSample[]) {
  const invalid: { sample: number; reason: string }[] = [];
  let right = 0;
  let rejected = 0;
  for (const [index, row] of rows.entries()) {
    if (row.rejected) rejected++;
    if (row.error !== undefined || !row.ok || !Number.isFinite(row.ms) ||
        (action === "type" ? typeof row.kept !== "boolean" : typeof row.states !== "number" || !Number.isInteger(row.states) || row.states < 0)) {
      invalid.push({ sample: index + 1, reason: row.error ?? "action returned no successful receipt" });
      continue;
    }
    const expected = action === "select_unchanged" ? row.rejected : !row.rejected;
    const observed = action === "type" ? row.kept : (row.states ?? 0) > 0;
    if (observed === expected) right++;
  }
  return { right, wrong: rows.length - right - invalid.length, rejected, invalid };
}

export function invalidWaitComparison(cells: Record<string, { right: number; wrong: number; invalid: { reason: string }[] }>, baseline: string, reps: number): string[] {
  const notes: string[] = [];
  const base = cells[baseline];
  for (const [name, cell] of Object.entries(cells)) {
    if (cell.invalid.length) notes.push(`${name}: ${cell.invalid.length}/${reps} invalid receipts (${cell.invalid[0].reason})`);
    if (name === baseline && cell.wrong) notes.push(`${baseline}: ${cell.wrong}/${reps} incorrect baseline receipts`);
    if (name !== baseline && !cell.invalid.length && !base.invalid.length && cell.right < base.right) {
      notes.push(`${name}: ${cell.right}/${reps} correct; ${baseline}: ${base.right}/${reps}`);
    }
  }
  return notes;
}
