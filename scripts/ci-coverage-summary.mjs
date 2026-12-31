/**
 * Node test reporter that writes line/branch/function coverage as a Markdown table.
 * CI sends it to the job summary; it never fails a build. See `npm run test:coverage`.
 */
import path from "node:path";

const pct = (n) => `${n.toFixed(1)}%`;
const row = (name, c) =>
  `| ${name} | ${pct(c.coveredLinePercent)} | ${pct(c.coveredBranchPercent)} | ${pct(c.coveredFunctionPercent)} |\n`;

export default async function* coverageSummary(events) {
  for await (const { type, data } of events) {
    if (type !== "test:coverage") continue;
    const { files, totals, workingDirectory } = data.summary;
    yield "### Test coverage\n\n| File | Lines | Branches | Functions |\n| --- | ---: | ---: | ---: |\n";
    yield row("**All files**", totals);
    for (const file of files) yield row(path.relative(workingDirectory, file.path), file);
  }
}
